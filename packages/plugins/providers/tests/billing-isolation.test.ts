import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { Actions, Context, z } from '@mushinjs/core'
import { Storage } from '@mushinjs/plugin-storage'
import {
  type BillingMode, classifyProviderError, defaultAccessScope, isImageCapabilityError, LlmService,
  normalizeAccessScope, type ProviderAccessScope, type ProviderClient, ProviderError, type ProviderRecord,
} from '../src'

let ctx: Context
let llm: LlmService
let dir: string

async function loadProviders() {
  ctx = new Context()
  ctx.baseDir = dir
  await ctx.plugin(Actions)
  await ctx.plugin(Storage, Storage.Config.parse({}))
  await ctx.plugin(LlmService)
  llm = ctx.llm
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mushin-billing-'))
  await loadProviders()
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const input = (type: string) => ({ name: type, type, models: ['m'], config: {} })

function define(id: string, billingMode: BillingMode, client: Partial<ProviderClient> = {}) {
  const chat = vi.fn<ProviderClient['chat']>().mockResolvedValue({ text: id, toolCalls: [] })
  const create = vi.fn(() => ({ chat, ...client }))
  const dispose = llm.defineType({
    id, billingMode, displayName: id, config: z.object({}), capabilities: ['chat', 'decision'], create,
  })
  return { chat, create, dispose }
}

async function pair(first: BillingMode, second: BillingMode, accessScope?: Partial<ProviderAccessScope>, client?: Partial<ProviderClient>) {
  const a = define('first', first, client)
  const b = define('second', second)
  const primary = await llm.create({ ...input('first'), accessScope })
  const backup = await llm.create(input('second'))
  const profile = await llm.createProfile({ name: 'profile', models: [primary, backup].map(({ id }) => ({ provider: id, model: 'm' })) })
  return { a, b, primary, backup, options: { provider: profile.id, messages: [] } }
}

describe('global defaults and stored billing', () => {
  it('repairs an unloaded subscription default before listing or deleting it', async () => {
    await ctx.storage.set('providers', { providers: [
      { ...input('sub'), id: 'sub', createdAt: 1, billingMode: 'subscription', isDefault: true, accessScope: { allowAsGlobalDefault: true } },
      { ...input('api'), id: 'api', createdAt: 2, billingMode: 'api', isDefault: false },
    ] })
    await loadProviders()
    const sub = llm.get('sub')
    expect(sub.isDefault).toBe(false)
    expect(sub.accessScope).toEqual(defaultAccessScope('subscription'))
    expect(llm.list()[0]).toMatchObject({ typeAvailable: false, isDefault: false, billingMode: 'subscription' })
    expect(llm.defaultProvider()?.id).toBe('api')
    await llm.delete('sub')
    expect(llm.get('api').isDefault).toBe(false)
  })

  it('repairs partial and malformed scopes on type refresh even when the billing mode matches', async () => {
    const { dispose } = define('sub', 'subscription')
    const { id } = await llm.create(input('sub'))
    await dispose()
    const record = llm.get(id)
    Object.assign(record, {
      isDefault: true,
      accessScope: { allowFairy: false, allowCrossBillingFallback: 'false', allowedBotIds: [' b ', null], allowedUserIds: 42 },
    })
    expect(llm.list()[0].isDefault).toBe(false)
    record.isDefault = false
    define('sub', 'subscription')
    const expected = { ...defaultAccessScope('subscription'), allowFairy: false, allowedBotIds: ['b'] }
    expect(record.accessScope).toEqual(expected)
    await vi.waitFor(async () => {
      const stored = await ctx.storage.get<{ providers: ProviderRecord[] }>('providers')
      expect(stored?.providers[0].accessScope).toEqual(expected)
    })
  })

  it('never selects or promotes a subscription, even if it is the only provider', async () => {
    define('sub', 'subscription')
    define('api', 'api')
    const sub = await llm.create(input('sub'))
    expect(sub).toMatchObject({ isDefault: false, billingMode: 'subscription', accessScope: defaultAccessScope('subscription') })
    expect(llm.defaultProvider()).toBeUndefined()
    await expect(llm.embed({ model: 'e', texts: ['x'] })).rejects.toMatchObject({ code: 'unavailable' })
    const api = await llm.create(input('api'))
    await llm.create(input('sub'))
    expect(llm.defaultProvider()?.id).toBe(api.id)
    await llm.delete(api.id)
    expect(llm.defaultProvider()).toBeUndefined()
    expect(llm.list().every((record) => record.isDefault === false)).toBe(true)
  })

  it('rejects explicit defaults without changing the saved provider', async () => {
    define('sub', 'subscription')
    const sub = await llm.create(input('sub'))
    const invalid = { code: 'invalid_input', name: 'MushinError' }
    for (const patch of [{ isDefault: true }, { accessScope: { allowAsGlobalDefault: true } }]) {
      await expect(llm.create({ ...input('sub'), ...patch })).rejects.toMatchObject(invalid)
      await expect(llm.update(sub.id, { ...patch, name: 'changed' })).rejects.toMatchObject(invalid)
    }
    await expect(llm.setDefault(sub.id)).rejects.toMatchObject(invalid)
    expect(llm.list()).toEqual([sub])
  })

  it('normalizes partial action input, preserves restrictions and clears a disallowed default', async () => {
    define('api', 'api')
    expect(normalizeAccessScope('subscription', { allowAsGlobalDefault: true })).toEqual(defaultAccessScope('subscription'))
    await ctx.actions.call('providers.create', { ...input('api'), accessScope: { allowedBotIds: [' b ', '', '  '] } })
    const [api] = llm.list()
    expect(api.isDefault).toBe(true)
    await ctx.actions.call('providers.update', { id: api.id, accessScope: { allowAsGlobalDefault: false, allowedUserIds: [' u '] } })
    expect(llm.accessScope(api.id)).toEqual({ ...defaultAccessScope('api'), allowAsGlobalDefault: false, allowedBotIds: ['b'], allowedUserIds: ['u'] })
    expect(llm.get(api.id).isDefault).toBe(false)
    expect(llm.defaultProvider()).toBeUndefined()
    await expect(llm.setDefault(api.id)).rejects.toMatchObject({ code: 'invalid_input' })
  })

  it('persists dynamic changes and refreshes billing before a type can unload again', async () => {
    const stored = async () => (await ctx.storage.get<{ providers: ProviderRecord[] }>('providers'))!.providers[0]
    const dispose = llm.defineType({
      id: 'dynamic', displayName: 'D', config: z.object({ local: z.boolean().default(false) }),
      billingMode: (config) => config.local ? 'local' : 'api',
      create: () => ({ chat: vi.fn() }),
    })
    expect(llm.types()[0].billingMode).toBe('dynamic')
    expectTypeOf(llm.types()[0].billingMode).toEqualTypeOf<BillingMode | 'dynamic'>()
    const record = await llm.create(input('dynamic'))
    expect((await stored()).billingMode).toBe('api')
    await llm.update(record.id, { config: { local: true } })
    expect((await stored()).billingMode).toBe('local')
    await dispose()
    const sub = define('dynamic', 'subscription')
    await sub.dispose()
    expect(llm.billingMode(record.id)).toBe('subscription')
    expect(llm.defaultProvider()).toBeUndefined()
    expect(llm.isSubscriptionOnly(record.id)).toBe(true)
    await vi.waitFor(async () => expect(await stored()).toMatchObject({ billingMode: 'subscription', isDefault: false }))
  })
})

describe('profile policy', () => {
  it.each([
    [429, 'subscription_sharing_usage_limit_exceeded', 'quota_exhausted'],
    [401, 'invalid_api_key', 'authorization_required'],
    [403, 'subscription_sharing_user_not_eligible', 'account_ineligible'],
  ] as const)('stops chat and stream on %i even with cross-billing enabled', async (status, code, expected) => {
    const error = Object.assign(new Error('upstream'), { status, code })
    const { a, b, options, primary } = await pair('subscription', 'api', { allowCrossBillingFallback: true })
    a.chat.mockRejectedValue(error)
    const failure = { name: 'ProviderError', message: 'upstream', provider: primary.id, billingMode: 'subscription', code: expected, cause: error }
    await expect(llm.chat(options)).rejects.toMatchObject(failure)
    await expect(llm.stream(options).next()).rejects.toMatchObject(failure)
    expect(a.chat).toHaveBeenCalledTimes(2)
    expect(b.create).not.toHaveBeenCalled()
  })

  it('blocks temporary cross-billing fallback by default and allows explicit opt-in', async () => {
    const { a, b, options, primary } = await pair('subscription', 'api')
    expect(llm.resolveBillingMode(options.provider)).toBe('subscription')
    expect(llm.isSubscriptionOnly(options.provider)).toBe(true)
    a.chat.mockRejectedValue({ status: 503 })
    await expect(llm.chat(options)).rejects.toMatchObject({ code: 'temporarily_unavailable' })
    expect(b.chat).not.toHaveBeenCalled()
    await llm.update(primary.id, { accessScope: { allowCrossBillingFallback: true } })
    expect(llm.isSubscriptionOnly(options.provider)).toBe(false)
    expect((await llm.chat(options)).text).toBe('second')
  })

  it('hard-stops a native stream before its first delta even for another subscription', async () => {
    const { b, options } = await pair('subscription', 'subscription', undefined, {
      async *stream() {
        throw Object.assign(new Error('usage limit'), { status: 429 })
      },
    })
    await expect(llm.stream(options).next()).rejects.toMatchObject({ code: 'quota_exhausted', retryable: false })
    expect(b.create).not.toHaveBeenCalled()
  })

  it('keeps the original billing restriction during an in-flight policy change', async () => {
    const { a, b, options, primary } = await pair('subscription', 'api')
    a.chat.mockImplementationOnce(async () => {
      await llm.update(primary.id, { accessScope: { allowCrossBillingFallback: true } })
      throw new Error('fetch failed')
    })
    await expect(llm.chat(options)).rejects.toMatchObject({ code: 'temporarily_unavailable' })
    expect(b.create).not.toHaveBeenCalled()
  })

  it.each(['subscription', 'api'] as const)('permits transient %s failures within one mode', async (mode) => {
    const { a, options } = await pair(mode, mode)
    a.chat.mockRejectedValue({ status: 503 })
    expect((await llm.chat(options)).text).toBe('second')
  })

  it('never switches after a delta or an abort, even within one mode', async () => {
    const { a, b, options } = await pair('api', 'api', undefined, {
      async *stream() {
        yield { type: 'delta', text: 'partial' }
        throw new Error('fetch failed')
      },
    })
    const stream = llm.stream(options)
    expect((await stream.next()).value).toMatchObject({ text: 'partial' })
    await expect(stream.next()).rejects.toMatchObject({ code: 'temporarily_unavailable' })
    a.chat.mockRejectedValue({ status: 500 })
    await expect(llm.chat({ ...options, signal: AbortSignal.abort() })).rejects.toMatchObject({ status: 500 })
    expect(b.create).not.toHaveBeenCalled()
  })

  it('checks caller permissions before client creation on all paths', async () => {
    const { a, b, options, primary } = await pair('subscription', 'api', {
      allowCrossBillingFallback: true, allowFairy: false, allowedBotIds: ['b1'], allowedUserIds: ['u1'],
    })
    const denied = { code: 'authorization_required', provider: primary.id }
    for (const caller of [undefined, { source: 'fairy' as const, userId: 'u1' }, { botId: 'b2', userId: 'u1' }, { botId: 'b1', userId: 'u2' }]) {
      await expect(llm.chat({ ...options, caller })).rejects.toMatchObject(denied)
      await expect(llm.stream({ ...options, caller }).next()).rejects.toMatchObject(denied)
      await expect(llm.embed({ provider: primary.id, model: 'm', texts: ['x'], caller })).rejects.toMatchObject(denied)
      await expect(llm.decide({ provider: primary.id, state: 'x', questions: {}, caller })).rejects.toMatchObject(denied)
    }
    expect(a.create).not.toHaveBeenCalled()
    expect(b.create).not.toHaveBeenCalled()
    await llm.update(primary.id, { accessScope: { allowFairy: true } })
    await expect(llm.chat({ ...options, caller: { source: 'fairy' } })).rejects.toMatchObject(denied)
    expect((await llm.chat({ ...options, caller: { source: 'fairy', userId: 'u1' } })).text).toBe('first')
  })
})

describe('embedding retries', () => {
  it.each([
    ['subscription', { status: 503 }, 1],
    ['subscription', { status: 429, message: 'usage limit' }, 1],
    ['api', { status: 429, code: 'insufficient_quota' }, 1],
    ['api', { status: 401 }, 1],
    ['api', { status: 400 }, 1],
    ['api', { status: 400, message: 'image fetch failed' }, 1],
    ['api', new ProviderError({ message: 'stop', code: 'temporarily_unavailable', retryable: false }), 1],
    ['api', { status: 500 }, 2],
    ['local', new Error('fetch failed'), 2],
  ] as const)('%s with %j makes %i attempt(s)', async (mode, error, count) => {
    const embed = vi.fn().mockRejectedValue(error)
    define('embed', mode, { embed })
    const { id } = await llm.create(input('embed'))
    await expect(llm.embed({ provider: id, model: 'm', texts: ['hello'] })).rejects.toBeDefined()
    expect(embed).toHaveBeenCalledTimes(count)
  })
})

describe('error classification', () => {
  it('skips numeric outer codes when reading nested codes or error types', () => {
    expect(classifyProviderError({ status: 429, code: 429, error: { code: 'insufficient_quota' } })).toMatchObject({
      code: 'quota_exhausted', upstreamCode: 'insufficient_quota', retryable: false,
    })
    expect(classifyProviderError({ code: 400, type: 'invalid_grant' })?.code).toBe('authorization_required')
  })

  it('retains nested upstream metadata and the cause when adding context', () => {
    const cause = { status: 403, request_id: 'req', error: { code: 'chatpass_v2_not_eligible', message: 'not eligible', param: 'account' } }
    const original = classifyProviderError(cause)!
    expect(classifyProviderError(original)).toBe(original)
    expect(classifyProviderError(original, { provider: 'p', billingMode: 'subscription' })).toMatchObject({
      cause, code: 'account_ineligible', status: 403, message: 'not eligible', param: 'account', requestId: 'req',
      upstreamCode: 'chatpass_v2_not_eligible', provider: 'p', billingMode: 'subscription', retryable: false,
    })
  })

  it('distinguishes usage limits from temporary failures and rejects misleading image errors', () => {
    const limit = { status: 429, message: 'usage limit' }
    expect(classifyProviderError(limit, { billingMode: 'subscription' })?.code).toBe('quota_exhausted')
    expect(classifyProviderError(limit, { billingMode: 'api' })?.retryable).toBe(true)
    expect(classifyProviderError({ code: 'ECONNREFUSED' })?.retryable).toBe(true)
    expect(classifyProviderError(new Error('unknown'))).toBeUndefined()
    const error = Object.assign(new Error('image input is not supported'), { status: 422 })
    expect(isImageCapabilityError(classifyProviderError(error))).toBe(true)
    expect(isImageCapabilityError(Object.assign(error, { status: 503 }))).toBe(false)
  })
})
