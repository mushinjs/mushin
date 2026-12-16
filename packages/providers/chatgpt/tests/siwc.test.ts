import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, open, readFile, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { Server } from 'node:http'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Actions, Context, seg, z } from '@mushinjs/core'
import { builtinNodes, compile, type FlowDocument, type NodeType, runFlow } from '@mushinjs/plugin-flows'
import { type ChatRequest, LlmService, ProviderError } from '@mushinjs/plugin-providers'
import { Storage } from '@mushinjs/plugin-storage'
import * as plugin from '../src'
import { withFileLock } from '../src/lock'
import { safeLogger } from '../src/redact'
import type { Account, Session } from '../src/store'
import { startMockSiwc } from './helpers/mock-siwc'

// Keep real files and handles. Inject sharing violations only at the filesystem boundary.
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, open: vi.fn(fs.open), unlink: vi.fn(fs.unlink) }
})

let mock: Awaited<ReturnType<typeof startMockSiwc>>
let dir: string
let ctx: Context
let dispose: () => Promise<void>
let registryPath: string
let sessionsPath: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mushin-siwc-'))
  mock = await startMockSiwc()
  ctx = new Context()
  ctx.baseDir = dir
  await ctx.plugin(Actions)
  await ctx.plugin(Storage, Storage.Config.parse({}))
  await ctx.plugin(LlmService)
  const fiber = ctx.plugin(plugin, { authBaseURL: mock.authBaseURL, apiBaseURL: mock.apiBaseURL })
  dispose = async () => { await fiber.dispose() }
  await fiber
  registryPath = ctx.storage.path('chatgpt/registry') + '.json'
  sessionsPath = ctx.storage.path('chatgpt/sessions') + '.json'
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.mocked(open).mockReset()
  vi.mocked(unlink).mockReset()
  await dispose()
  await mock.close()
  await rm(dir, { recursive: true, force: true })
})

async function registry(): Promise<{ ext_agent_host_id: string; activeAccountId?: string; accounts: Account[] }> {
  return JSON.parse(await readFile(registryPath, 'utf8'))
}

async function sessions(): Promise<Record<string, Session>> {
  return JSON.parse(await readFile(sessionsPath, 'utf8'))
}

function action<T = unknown>(name: string, input: unknown = {}) {
  return ctx.actions.call('chatgpt.' + name, input) as Promise<T>
}

const list = () => action<plugin.ChatGptAccounts>('accounts.list')
const start = (accountId?: string) => action<Awaited<ReturnType<plugin.ChatGptAuth['start']>>>('auth.start', { accountId })
const status = (flowId: string) => action<plugin.LoginStatus>('auth.status', { flowId })
const complete = (flowId: string, url: URL) => action<plugin.LoginStatus>('auth.complete', { flowId, callbackUrl: url.href })

async function login(accountId?: string) {
  const flow = await start(accountId)
  const result = await complete(flow.flowId, await mock.callback(flow.authorizeUrl))
  expect(result.status).toBe('completed')
  return result.accountId!
}

async function provider(accountId = '') {
  return ctx.llm.create({ name: 'Subscription', type: 'chatgpt', models: ['chatgpt-first', 'standard'], config: { accountId } })
}

const prompt: ChatRequest = { model: 'chatgpt-first', messages: [{ role: 'user', content: 'Hi' }] }

describe('SIWC accounts and authorization', () => {
  it('only exposes dashboard actions with the expected risks', async () => {
    const actions = ctx.actions.list().filter((action) => action.name.startsWith('chatgpt.'))
    expect(actions.every((action) => !action.fairy)).toBe(true)
    expect(Object.fromEntries(actions.map((a) => [a.name, a.risk]))).toEqual({
      'chatgpt.accounts.list': 'read', 'chatgpt.accountChoices': 'read', 'chatgpt.accounts.activate': 'write',
      'chatgpt.auth.start': 'write', 'chatgpt.auth.complete': 'write', 'chatgpt.auth.status': 'read',
      'chatgpt.auth.cancel': 'write', 'chatgpt.auth.logout': 'dangerous',
    })
    expect(await list()).toEqual({ accounts: [] })
  })

  it('registers via actual loopback, checks PKCE and persists only the issued ID with a stable host', async () => {
    const flow = await start()
    const query = new URL(flow.authorizeUrl).searchParams
    expect(flow.callbackUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)
    expect(Object.fromEntries(query)).toMatchObject({
      client_id: 'dynamic_agent_client', agent_name_hint: 'Mushin', response_type: 'code',
      redirect_uri: flow.callbackUrl, resource: mock.apiBaseURL, code_challenge_method: 'S256',
      scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
      state: expect.stringMatching(/^[\w-]{43}$/), nonce: expect.stringMatching(/^[\w-]{43}$/),
      ext_agent_host_id: expect.stringMatching(/^urn:uuid:/),
    })
    expect((await fetch(flow.callbackUrl + '?state=foreign&code=bad')).status).toBe(400)
    expect((await fetch(new URL('/wrong', flow.callbackUrl))).status).toBe(404)
    expect((await fetch(flow.authorizeUrl)).status).toBe(200)
    const { activeAccountId, ext_agent_host_id, accounts } = await registry()
    expect(await status(flow.flowId)).toEqual({ status: 'completed', accountId: activeAccountId })
    expect(accounts[0]).toMatchObject({ accountId: activeAccountId, sub: 'user-1', email: mock.scenario.email, clientId: expect.stringMatching(/^oaiapp_/) })
    expect(ext_agent_host_id).toBe(query.get('ext_agent_host_id'))
    const exchange = mock.calls.exchanges[0]
    expect(exchange.get('client_id')).toBe(accounts[0].clientId)
    expect(exchange.has('client_secret')).toBe(false)
    expect(query.get('code_challenge')).toBe(createHash('sha256').update(exchange.get('code_verifier')!).digest('base64url'))
    const saved = (await sessions())[activeAccountId!]
    expect(saved.status).toBe('active')
    expect(saved.grantedScopes).toContain('chatgpt.tokens.use.direct')
    expect(JSON.stringify([await list(), await registry(), await action('accountChoices')])).not.toContain(saved.idToken)
    for (const file of [registryPath, sessionsPath]) {
      expect(await readFile(file, 'utf8')).not.toContain('dynamic_agent_client')
      if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
    }
    const restarted = new plugin.ChatGptService(ctx, mock)
    const next = await restarted.auth.start()
    restarted.auth.dispose()
    expect(new URL(next.authorizeUrl).searchParams.get('ext_agent_host_id')).toBe(ext_agent_host_id)
    await expect(fetch(flow.callbackUrl)).rejects.toThrow()
  })

  it('rebinds a callback assigned a port blocked by browser and Node fetch', async () => {
    await action('auth.cancel', await start())
    const address = vi.spyOn(Server.prototype, 'address')
      .mockReturnValueOnce({ address: '127.0.0.1', family: 'IPv4', port: 10080 })
    const flow = await start()
    expect(address.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(new URL(flow.callbackUrl).port).not.toBe('10080')
    expect((await fetch(flow.authorizeUrl)).status).toBe(200)
    expect((await status(flow.flowId)).status).toBe('completed')
  })

  it('validates pasted callback origin, state and code before exchanging once', async () => {
    const { flowId, authorizeUrl } = await start()
    const url = await mock.callback(authorizeUrl)
    const invalid = new URL(url)
    invalid.hostname = 'localhost'
    await expect(complete(flowId, invalid)).rejects.toThrow(/callback URL/)
    invalid.hostname = '127.0.0.1'
    invalid.searchParams.set('state', 'wrong')
    await expect(complete(flowId, invalid)).rejects.toThrow(/state/)
    expect(await status(flowId)).toEqual({ status: 'pending' })
    expect(mock.calls.exchanges).toHaveLength(0)
    const result = await complete(flowId, url)
    expect(result).toEqual({ status: 'completed', accountId: (await list()).activeAccountId })
    await expect(complete(flowId, url)).rejects.toThrow()
    await expect(fetch(url)).rejects.toThrow()
    expect(mock.calls.exchanges).toHaveLength(1)
  })

  it.each(['no-code', 'no-client', 'dynamic', 'denied'] as const)('rejects %s callbacks', async (mode) => {
    const { flowId, authorizeUrl } = await start()
    const url = await mock.callback(authorizeUrl)
    if (mode === 'no-code') url.searchParams.delete('code')
    if (mode === 'no-client') url.searchParams.delete('client_id')
    if (mode === 'dynamic') url.searchParams.set('client_id', 'dynamic_agent_client')
    if (mode === 'denied') url.searchParams.set('error', 'access_denied')
    await expect(complete(flowId, url)).rejects.toBeInstanceOf(ProviderError)
    expect((await status(flowId)).status).toBe('failed')
    expect(mock.calls.exchanges).toHaveLength(0)
    expect((await registry()).accounts).toHaveLength(0)
  })

  it('closes listeners on cancellation and expiry', async () => {
    const first = await start()
    await action('auth.cancel', first)
    expect(await status(first.flowId)).toEqual({ status: 'cancelled' })
    await expect(fetch(first.callbackUrl)).rejects.toThrow()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const next = await start()
    expect(next.expiresAt - Date.now()).toBe(600_000)
    vi.advanceTimersByTime(601_000)
    vi.useRealTimers()
    expect(await status(next.flowId)).toEqual({ status: 'expired' })
    await expect(fetch(next.callbackUrl)).rejects.toThrow()
  })

  it.each(['cancel', 'expire', 'dispose'] as const)('unrefs the loopback listener and closes unfinished requests on %s', async (mode) => {
    const service = new plugin.ChatGptService(ctx, mock)
    if (mode === 'expire') {
      // Warm discovery with real undici timers before controlling the listener's TTL.
      service.auth.cancel((await service.auth.start()).flowId)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    }
    const unref = vi.spyOn(Server.prototype, 'unref')
    const closeIdle = vi.spyOn(Server.prototype, 'closeIdleConnections')
    const flow = await service.auth.start()
    const socket = createConnection(Number(new URL(flow.callbackUrl).port), '127.0.0.1')
    try {
      await once(socket, 'connect')
      socket.write('GET /auth/callback HTTP/1.1\r\nHost: 127.0.0.1\r\n')
      const closed = new Promise<void>((resolve, reject) => {
        socket.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'ECONNRESET') reject(error) })
        socket.once('close', () => resolve())
        socket.setTimeout(2000, () => reject(new Error('Callback socket remained open')))
      })
      if (mode === 'expire') vi.advanceTimersByTime(601_000)
      if (mode === 'cancel') service.auth.cancel(flow.flowId)
      if (mode === 'dispose') service.auth.dispose()
      await closed
      expect(unref).toHaveBeenCalled()
      expect(closeIdle).toHaveBeenCalled()
      expect(service.auth.status(flow.flowId).status).toBe(mode === 'expire' ? 'expired' : 'cancelled')
    } finally {
      socket.destroy()
      service.auth.dispose()
      vi.useRealTimers()
    }
  })

  it.each(['none', 'HS256', 'mismatch'] as const)('rejects ID tokens with algorithm %s', async (algorithm) => {
    mock.scenario.algorithm = algorithm
    await expect(login()).rejects.toMatchObject({ code: 'authorization_required', message: expect.stringContaining('ID token') })
    expect((await registry()).accounts).toEqual([])
    await expect(stat(sessionsPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('selects the matching signing key when an unrelated JWK has no kid', async () => {
    mock.scenario.unrelatedJwk = true
    const accountId = await login()
    expect((await list()).activeAccountId).toBe(accountId)
    expect(mock.calls.jwks).toBe(1)
  })

  it.each(['tampered', 'bad_nonce', 'bad_iss', 'bad_aud', 'expired'] as const)('rejects %s tokens before saving', async (mode) => {
    mock.scenario.identity = mode
    await expect(login()).rejects.toMatchObject({ code: 'authorization_required', billingMode: 'subscription' })
    expect(mock.calls.jwks).toBe(1)
    expect((await registry()).accounts).toEqual([])
    await expect(stat(sessionsPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('checks ES256 signatures, reuses the selected registration and rejects a changed subject', async () => {
    mock.scenario.algorithm = 'ES256'
    const id = await login()
    const before = (await sessions())[id]
    const clientId = (await registry()).accounts[0].clientId
    expect(await login(id)).toBe(id)
    const [initial, again] = mock.calls.authorizations
    expect(Object.fromEntries(again)).toMatchObject({
      client_id: clientId, ext_agent_host_id: initial.get('ext_agent_host_id'),
      login_hint: mock.scenario.email, id_token_hint: before.idToken,
    })
    expect(again.has('agent_name_hint')).toBe(false)
    for (const key of ['nonce', 'state', 'code_challenge']) expect(again.get(key)).not.toBe(initial.get(key))
    const saved = (await sessions())[id]
    mock.scenario.subject = 'another-account'
    await expect(login(id)).rejects.toThrow(/ID token/)
    expect((await sessions())[id]).toEqual(saved)
    expect(mock.calls.discovery).toBe(1)
    expect(mock.calls.jwks).toBe(1)
  })

  it('refuses a replacement client ID on an existing registration before sending the code', async () => {
    const id = await login()
    const before = await sessions()
    const flow = await start(id)
    const url = await mock.callback(flow.authorizeUrl)
    url.searchParams.set('client_id', 'oaiapp_wrong')
    await expect(complete(flow.flowId, url)).rejects.toThrow(/client ID/)
    expect(mock.calls.exchanges).toHaveLength(1)
    expect(await sessions()).toEqual(before)
  })

  it('reports invalid_grant as an eligibility problem without guessing a plan', async () => {
    mock.scenario.invalidGrant = true
    const { flowId, authorizeUrl } = await start()
    await expect(complete(flowId, await mock.callback(authorizeUrl))).rejects.toMatchObject({ code: 'account_ineligible' })
    expect(await status(flowId)).toMatchObject({ status: 'failed', errorCode: 'account_ineligible', message: expect.stringMatching(/eligibility/) })
    expect((await list()).accounts).toEqual([])
  })

  it('keeps an identity without direct access and blocks inference', async () => {
    mock.scenario.direct = false
    const id = await login()
    expect((await list()).accounts[0]).toMatchObject({ accountId: id, status: 'plan_usage_disabled' })
    await expect(ctx.llm.chat({ provider: (await provider()).id, ...prompt })).rejects.toMatchObject({ code: 'authorization_required' })
    expect(mock.calls.responses).toHaveLength(0)
  })
})

describe('cross-process lock ownership', () => {
  const fsError = (code: string) => Object.assign(new Error(code), { code })

  it('reads age and owner from the same file even when the path changes between the two reads', async () => {
    const path = join(dir, 'replaced.lock')
    await writeFile(path, JSON.stringify({ pid: process.pid, timestamp: 0 }))
    await utimes(path, new Date(0), new Date(0))
    const original = await open(path, 'r')
    const inspect = vi.spyOn(original, 'stat')
    const read = original.readFile.bind(original)
    const owner = vi.spyOn(original, 'readFile').mockImplementationOnce(async () => {
      // Substitute an empty, freshly created lock just after inspecting the older file.
      await rename(path, path + '.old')
      await writeFile(path, '', { flag: 'wx' })
      return read('utf8')
    })
    vi.mocked(open).mockRejectedValueOnce(fsError('EEXIST')).mockResolvedValueOnce(original)
    try {
      await expect(withFileLock(path, async () => 1, 100)).rejects.toThrow(/Timed out/)
      expect(inspect).toHaveBeenCalledBefore(owner)
      expect(original.fd).toBe(-1)
      expect(open).not.toHaveBeenCalledWith(path + '.reap', 'wx', 0o600)
      expect(await readFile(path, 'utf8')).toBe('')
    } finally {
      await original.close()
    }
  })

  it('syncs and closes the writer before work and preserves the result when the lock disappears', async () => {
    const path = join(dir, 'owner.lock')
    const handle = await open(path, 'wx', 0o600)
    const sync = vi.spyOn(handle, 'sync')
    vi.mocked(open).mockResolvedValueOnce(handle)
    const result = await withFileLock(path, async () => {
      expect(sync).toHaveBeenCalledOnce()
      expect(handle.fd).toBe(-1)
      expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ pid: process.pid, timestamp: expect.any(Number) })
      await unlink(path)
      return 'rotated'
    })
    expect(result).toBe('rotated')
  })

  it.each(['ENOENT', 'EBUSY', 'EIO'])('preserves the original work error when lock cleanup reports %s', async (code) => {
    const path = join(dir, 'cleanup.lock')
    const original = new Error('work failed')
    await expect(withFileLock(path, async () => {
      if (code === 'ENOENT') await unlink(path)
      else vi.mocked(unlink).mockRejectedValueOnce(fsError(code))
      throw original
    })).rejects.toBe(original)
    if (code === 'EBUSY' && process.platform === 'win32') await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.runIf(process.platform === 'win32')('retries Windows sharing violations on creation, inspection and release', async () => {
    const path = join(dir, 'sharing.lock')
    vi.mocked(open)
      .mockRejectedValueOnce(fsError('EACCES'))
      .mockRejectedValueOnce(fsError('EEXIST'))
      .mockRejectedValueOnce(fsError('EPERM'))
    vi.mocked(unlink).mockRejectedValueOnce(fsError('EBUSY'))
    const work = vi.fn(async () => 'ok')
    expect(await withFileLock(path, work)).toBe('ok')
    expect(work).toHaveBeenCalledOnce()
    expect(open).toHaveBeenCalledWith(path, 'r')
    expect(unlink).toHaveBeenCalledTimes(2)
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('durable token rotation and revocation', () => {
  it('serializes real processes and makes exactly one refresh request', async () => {
    mock.scenario.expiresIn = 0
    mock.scenario.refreshDelay = 250
    const id = await login()
    const before = (await sessions())[id]
    // A short-lived access token auto-refreshes transparently; keep status active while refresh token is fresh.
    expect((await list()).accounts[0].status).toBe('active')
    const script = fileURLToPath(new URL('./helpers/refresh-child.ts', import.meta.url))
    const children = [1, 2].map(() => fork(script, [dir, mock.authBaseURL, mock.apiBaseURL], {
      execArgv: ['--import', 'tsx'], windowsHide: true,
    }))
    const exited = children.map((child) => once(child, 'exit'))
    try {
      function nextMessage() {
        return Promise.all(children.map((child, i) => Promise.race([
          once(child, 'message').then(([value]) => value as string),
          exited[i].then(([code]) => { throw new Error(`Refresh process exited early (${code})`) }),
        ])))
      }
      expect(await nextMessage()).toEqual(['ready', 'ready'])
      const results = nextMessage()
      for (const child of children) child.send('start')
      const digests = await results
      expect(await Promise.all(exited)).toEqual([[0, null], [0, null]])
      const after = (await sessions())[id]
      expect(mock.calls.refreshes).toHaveLength(1)
      expect(Object.fromEntries(mock.calls.refreshes[0])).toEqual({
        grant_type: 'refresh_token', client_id: (await registry()).accounts[0].clientId,
        refresh_token: before.refreshToken, resource: mock.apiBaseURL,
      })
      expect(after.refreshToken).not.toBe(before.refreshToken)
      expect(after.accessToken).not.toBe(before.accessToken)
      expect(after.idToken).toBe(before.idToken)
      expect(after.grantedScopes).toEqual(before.grantedScopes)
      const hash = createHash('sha256').update(after.accessToken).digest('hex')
      expect(digests).toEqual([hash, hash])
      expect(after.status).toBe('active')
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill()
      await Promise.all(exited)
    }
  })

  it('reports expiring_soon only when the 30-day refresh token is idle for 25+ days', async () => {
    const id = await login()
    const saved = await sessions()
    saved[id].expiresAt = Date.now() - 60_000
    await writeFile(sessionsPath, JSON.stringify(saved))
    expect((await list()).accounts[0].status).toBe('active')
    saved[id].updatedAt = Date.now() - 25 * 24 * 60 * 60_000
    await writeFile(sessionsPath, JSON.stringify(saved))
    expect((await list()).accounts[0].status).toBe('expiring_soon')
  })

  it('respects the earliest refresh time, then refreshes before using an expired token', async () => {
    mock.scenario.expiresIn = 40
    mock.scenario.earliestRefreshAt = Math.floor(Date.now() / 1000) + 30
    const id = await login()
    const record = await provider()
    await ctx.llm.test(record.id)
    expect(mock.calls.refreshes).toHaveLength(0)
    mock.scenario.expiresIn = 0
    mock.scenario.earliestRefreshAt = undefined
    await login(id)
    expect((await ctx.llm.test(record.id)).ok).toBe(true)
    expect(mock.calls.refreshes).toHaveLength(1)
    expect(mock.calls.authorization.at(-1)).toBe('Bearer ' + (await sessions())[id].accessToken)
  })

  it.each(['unavailable', 'disconnect', 'malformed'] as const)('preserves the grant after a %s refresh response and can refresh later', async (failure) => {
    mock.scenario.expiresIn = 0
    const id = await login()
    const before = (await sessions())[id]
    const service = new plugin.ChatGptService(ctx, mock)
    mock.scenario.refreshFailure = failure
    await expect(service.auth.ensureFreshSession(id)).rejects.toMatchObject({
      code: failure === 'malformed' ? 'protocol_error' : 'temporarily_unavailable',
      ...(failure === 'unavailable' && { status: 503, upstreamCode: 'server_error', requestId: 'mock-request-id' }),
    })
    expect(mock.calls.refreshes).toHaveLength(1)
    expect((await sessions())[id]).toEqual(before)
    mock.scenario.refreshFailure = undefined
    const { session } = await service.auth.ensureFreshSession(id)
    expect(session.status).toBe('active')
    expect(session.refreshToken).not.toBe(before.refreshToken)
    expect(mock.calls.refreshes.map((params) => params.get('refresh_token'))).toEqual([before.refreshToken, before.refreshToken])
  })

  it('propagates a cancelled refresh through the credential store unchanged', async () => {
    mock.scenario.expiresIn = 0
    const id = await login()
    const before = await sessions()
    const service = new plugin.ChatGptService(ctx, mock)
    const aborted = new DOMException('Cancelled', 'AbortError')
    const fetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      if (url === mock.authBaseURL + '/oauth/token') return Promise.reject(aborted)
      return fetch(url, init)
    })
    await expect(service.auth.ensureFreshSession(id)).rejects.toBe(aborted)
    expect(await sessions()).toEqual(before)
  })

  it('saves rotated credentials and explains how to enable plan usage when refresh drops the direct scope', async () => {
    mock.scenario.expiresIn = 0
    const id = await login()
    const before = (await sessions())[id]
    mock.scenario.direct = false
    const client = new plugin.ChatGptService(ctx, mock).client(id)
    for (let i = 0; i < 2; i++) {
      await expect(client.chat(prompt)).rejects.toMatchObject({
        code: 'authorization_required',
        message: expect.stringMatching(/plan usage is disabled.*https:\/\/chatgpt\.com\/settings\/usage/i),
      })
    }
    const saved = (await sessions())[id]
    expect(saved.status).toBe('plan_usage_disabled')
    expect(saved.grantedScopes).not.toContain('chatgpt.tokens.use.direct')
    expect(saved.refreshToken).not.toBe(before.refreshToken)
    expect(mock.calls.refreshes).toHaveLength(1)
    expect(mock.calls.responses).toHaveLength(0)
  })

  it('commits reauth_required on terminal refresh failure and never reuses the rejected token', async () => {
    mock.scenario.expiresIn = 0
    mock.scenario.refreshRejected = true
    const id = await login()
    const record = await provider(id)
    for (let i = 0; i < 2; i++) {
      await expect(ctx.llm.chat({ provider: record.id, ...prompt })).rejects.toMatchObject({
        code: 'authorization_required', ...(i === 0 && { upstreamCode: 'invalid_grant', status: 400 }),
      })
    }
    expect(mock.calls.refreshes).toHaveLength(1)
    expect(mock.calls.responses).toHaveLength(0)
    expect((await sessions())[id].status).toBe('reauth_required')
  })

  it.each([200, 503])('clears local credentials after revocation HTTP %i', async (status) => {
    mock.scenario.revokeStatus = status
    const accountId = await login()
    const clientId = (await registry()).accounts[0].clientId
    const { refreshToken } = (await sessions())[accountId]
    const result = await action('auth.logout', { accountId })
    expect(result).toEqual(status === 200 ? { ok: true, revokedRemote: true } : {
      ok: true, revokedRemote: false, warning: expect.stringContaining('https://chatgpt.com/settings/usage'),
    })
    expect(mock.calls.revocations).toHaveLength(status === 200 ? 1 : 3)
    expect(Object.fromEntries(mock.calls.revocations[0])).toEqual({ token: refreshToken, token_type_hint: 'refresh_token', client_id: clientId })
    expect(await sessions()).toEqual({})
    expect(await list()).toEqual({ accounts: [] })
    const next = await start(accountId)
    const query = new URL(next.authorizeUrl).searchParams
    expect(query.get('client_id')).toBe(clientId)
    expect(query.has('id_token_hint')).toBe(false)
  })

  it('recovers an abandoned partial file and never steals a live lock', async () => {
    const path = join(dir, 'stale.lock')
    for (const file of [path, path + '.reap']) {
      await writeFile(file, '')
      await utimes(file, new Date(0), new Date(0))
    }
    await withFileLock(path, async () => {
      const owner = JSON.parse(await readFile(path, 'utf8'))
      expect(owner).toMatchObject({ pid: process.pid, timestamp: expect.any(Number) })
      if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600)
      await expect(withFileLock(path, async () => 0, 20)).rejects.toThrow(/Timed out/)
    }, 2000)
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not silently redirect unpinned clients to a different subscription after logout', async () => {
    const first = await login()
    const active = await login()
    const record = await provider()
    await action('auth.logout', { accountId: active })
    const remaining = await list()
    expect(remaining.activeAccountId).toBeUndefined()
    expect(remaining.accounts.map((item) => item.accountId)).toEqual([first])
    await expect(ctx.llm.chat({ provider: record.id, ...prompt })).rejects.toMatchObject({ code: 'authorization_required' })
    expect(mock.calls.responses).toHaveLength(0)
  })

  it('fails closed on corrupt session JSON without leaking the parser input or overwriting it', async () => {
    await login()
    const corrupt = '{"private-credential": invalid}'
    await writeFile(sessionsPath, corrupt)
    await expect(list()).rejects.toMatchObject({ code: 'protocol_error', message: expect.not.stringContaining('private-credential') })
    expect(await readFile(sessionsPath, 'utf8')).toBe(corrupt)
  })
})

describe('provider registration and model selection', () => {
  it('accepts nullable catalog metadata and uses the next available reasoning list', async () => {
    const id = await login()
    mock.scenario.models = { models: [
      { slug: 'plain', display_name: null, supported_reasoning_levels: null, reasoning_efforts: null, supported_reasoning_efforts: null },
      { slug: 'reasoner', display_name: 'Reasoner', supported_reasoning_levels: null, reasoning_efforts: ['low', 'ultra'] },
    ] }
    const service = new plugin.ChatGptService(ctx, mock)
    expect(await service.models.list(id)).toEqual([
      { id: 'plain', displayName: 'plain', reasoningEfforts: undefined },
      { id: 'reasoner', displayName: 'Reasoner', reasoningEfforts: ['low'] },
    ])
  })

  it('keeps subscription credentials out of the provider record and cannot become global default', async () => {
    const accountId = await login()
    const tokens = (await sessions())[accountId]
    const input = { type: 'chatgpt', name: 'ChatGPT', models: ['chatgpt-first', 'standard'], config: { accountId, ...tokens } }
    const record = await ctx.llm.create(input)
    expect(record).toMatchObject({ billingMode: 'subscription', isDefault: false, defaultModel: 'chatgpt-first' })
    expect(record.config).toEqual({ accountId })
    expect(ctx.llm.defaultProvider()).toBeUndefined()
    await expect(ctx.llm.setDefault(record.id)).rejects.toThrow(/global default/)
    await expect(ctx.llm.create({ ...input, isDefault: true })).rejects.toThrow(/global default/)
    const saved = await readFile(ctx.storage.path('providers') + '.json', 'utf8')
    for (const secret of [tokens.accessToken, tokens.refreshToken, tokens.idToken]) expect(saved).not.toContain(secret)
    await expect(stat(join(dir, '.env'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(ctx.llm.types().find((item) => item.id === 'chatgpt')).toMatchObject({ billingMode: 'subscription', secrets: [] })
  })

  it('preserves SIWC order in both model queries and refreshes the selected catalog on activation', async () => {
    const first = await login()
    const record = await provider()
    const order = ['chatgpt-first', 'codex-second', 'standard']
    expect(await ctx.llm.models({ provider: record.id })).toEqual(order)
    expect(await ctx.llm.models({ type: 'chatgpt', config: { accountId: first } })).toEqual(order)
    expect(mock.calls.models).toHaveLength(1)
    expect(plugin.parseModels(mock.scenario.models)[0]).toEqual({ id: 'chatgpt-first', displayName: 'First', reasoningEfforts: ['low', 'high'] })
    const second = await login()
    expect(second).not.toBe(first)
    expect((await list()).accounts).toHaveLength(2)
    expect(await action('accountChoices')).toEqual((await list()).accounts.map(({ accountId, label }) => ({ value: accountId, label })))
    mock.scenario.models = { data: [{ id: 'second-account' }] }
    expect(await ctx.llm.models({ provider: record.id })).toEqual(['second-account'])
    mock.scenario.models = { models: [{ slug: 'first-updated' }] }
    await action('accounts.activate', { accountId: first })
    expect(mock.calls.models).toHaveLength(3)
    expect(mock.calls.models[2]).toBe(mock.calls.models[0])
    expect(mock.calls.models[1]).not.toBe(mock.calls.models[0])
    expect((await registry()).activeAccountId).toBe(first)
    expect(await ctx.llm.models({ provider: record.id })).toEqual(['first-updated'])
    expect(await ctx.llm.models({ type: 'chatgpt', config: { accountId: second } })).toEqual(['second-account'])
    expect(mock.calls.models).toHaveLength(3)
  })

  it('retains the existing non-subscription ordering for other provider types', async () => {
    const models = ['codex-second', 'standard']
    ctx.llm.defineType({
      id: 'api', config: z.object({}), displayName: 'API',
      create: () => ({ chat: vi.fn(), listModels: async () => models }),
    })
    const record = await ctx.llm.create({ name: 'API', type: 'api', models, config: {} })
    expect(record.defaultModel).toBe('standard')
    expect(await ctx.llm.models({ provider: record.id })).toEqual(['standard', 'codex-second'])
  })

  it('propagates model endpoint eligibility errors to the correct account', async () => {
    const accountId = await login()
    const second = await login()
    mock.scenario.modelError = { status: 403, code: 'chatpass_v2_not_eligible' }
    await expect(ctx.llm.models({ type: 'chatgpt', config: { accountId } })).rejects.toMatchObject({
      code: 'account_ineligible', status: 403, requestId: 'mock-request-id',
    })
    const saved = await sessions()
    expect(saved[accountId].status).toBe('account_ineligible')
    expect(saved[second].status).toBe('active')
  })
})

const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

describe('Responses over native fetch', () => {
  it('preserves the completed response if clearing quota status fails and redacts the warning', async () => {
    const id = await login()
    const store = new plugin.ChatGptStore(ctx.storage)
    const changed = vi.fn()
    const warn = vi.fn()
    const auth = new plugin.ChatGptAuth(store, mock, changed, safeLogger({ warn }))
    const client = new plugin.ChatGptClient(auth, new plugin.ModelCatalog(auth), id)
    mock.scenario.responseError = { status: 429, code: 'subscription_sharing_usage_limit_exceeded' }
    await expect(client.chat(prompt)).rejects.toMatchObject({ code: 'quota_exhausted' })
    mock.scenario.responseError = undefined
    changed.mockClear()
    const stream = client.stream(prompt)
    expect((await stream.next()).value).toEqual({ type: 'delta', text: 'Hello ' })
    vi.spyOn(store, 'locked').mockRejectedValueOnce(new Error('Disk busy token=private-refresh'))
    const remaining = []
    for await (const event of stream) remaining.push(event)
    expect(remaining.at(-1)).toMatchObject({ type: 'done', response: { text: 'Hello 世界', usage: { outputTokens: 2 } } })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Disk busy token=[REDACTED]'))
    expect(changed).not.toHaveBeenCalled()
    expect((await sessions())[id].status).toBe('quota_exhausted')
  })

  it('honors cancellation before opening a Responses stream', async () => {
    const id = await login()
    const signal = AbortSignal.abort()
    const client = new plugin.ChatGptService(ctx, mock).client(id)
    await expect(client.chat({ ...prompt, signal })).rejects.toBe(signal.reason)
    expect(signal.reason.name).toBe('AbortError')
    expect(mock.calls.responses).toHaveLength(0)
  })

  it.each(['mid-stream', 'clean EOF'])('preserves AbortError on cancellation at %s', async (at) => {
    const id = await login()
    const controller = new AbortController()
    const client = new plugin.ChatGptService(ctx, mock).client(id)
    if (at === 'clean EOF') {
      // A fully buffered body can finish normally even after fetch's signal is aborted.
      const body = 'data: {"type":"response.output_text.delta","delta":"Hello "}\n\n'
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(body))
    }
    const stream = client.stream({ ...prompt, signal: controller.signal })
    expect((await stream.next()).value).toEqual({ type: 'delta', text: 'Hello ' })
    controller.abort()
    await expect(stream.next()).rejects.toBe(controller.signal.reason)
    expect(controller.signal.reason.name).toBe('AbortError')
  })

  it('never persists a credential echoed verbatim in upstream errors or provider test results', async () => {
    const id = await login()
    const record = await provider()
    const { accessToken } = (await sessions())[id]
    mock.scenario.responseError = { status: 401, code: 'subscription_sharing_invalid_user', message: 'Rejected ' + accessToken }
    const result = await ctx.llm.test(record.id)
    expect(result.error).toContain('[REDACTED]')
    expect(JSON.stringify(await list())).not.toContain(accessToken)
    expect(await readFile(ctx.storage.path('providers') + '.json', 'utf8')).not.toContain(accessToken)
  })

  it('uses a fixed allowlist, accepts SSE without Content-Type and replays raw assistant output', async () => {
    await login()
    const record = await provider()
    const client = ctx.llm.client(ctx.llm.get(record.id))
    const request = {
      ...prompt, temperature: 0.7, maxTokens: 123, top_p: 0.9, metadata: { ignored: 1 }, user: 'ignored',
      previous_response_id: 'old', background: true, conversation: 'id', truncation: 'auto',
      moderation: {}, prompt_cache_retention: '24h', max_tool_calls: 2, max_output_tokens: 20,
      effort: 'high', messages: [
        { role: 'system', content: 'First' }, { role: 'system', content: 'Second' },
        { role: 'user', content: [{ type: 'text', text: 'Hi' }, { type: 'image', url: image }] },
      ],
    } satisfies ChatRequest & Record<string, unknown>
    const answer = await client.chat(request)
    expect(answer).toMatchObject({ text: 'Hello 世界', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop', toolCalls: [] })
    expect(mock.calls.responses[0]).toEqual({
      model: prompt.model, instructions: 'First\n\nSecond', store: false, stream: true,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hi' }, { type: 'input_image', image_url: image, detail: 'auto' }] }],
      reasoning: { effort: 'high' }, include: ['reasoning.encrypted_content'],
    })
    mock.scenario.contentType = true
    const events = []
    for await (const event of client.stream!({ ...prompt, messages: [
      { role: 'assistant', content: 'unused', raw: answer.raw }, { role: 'user', content: 'again' },
    ] })) events.push(event)
    expect(events).toEqual([{ type: 'delta', text: 'Hello ' }, { type: 'delta', text: '世界' }, { type: 'done', response: answer }])
    expect(mock.calls.responses[1].input).toEqual([...(answer.raw!.content as unknown[]), { role: 'user', content: 'again' }])
    expect((await ctx.llm.test(record.id)).ok).toBe(true)
    expect(mock.calls.responses[2]).not.toHaveProperty('max_output_tokens')
    await ctx.llm.models({ provider: record.id })
    expect((await client.chat({ ...prompt, effort: 'max' })).effortIgnored).toBe(true)
    expect(mock.calls.responses[3]).not.toHaveProperty('reasoning')
  })

  it.each(['eof', 'disconnect', 'incomplete', 'malformed'] as const)('rejects partial text on %s', async (mode) => {
    mock.scenario.stream = mode
    await login()
    const error = await ctx.llm.chat({ ...prompt, provider: (await provider()).id }).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(ProviderError)
    expect(error).toMatchObject({ code: 'protocol_error', billingMode: 'subscription', requestId: 'mock-request-id' })
    expect(mock.calls.responses).toHaveLength(1)
  })

  it.each([
    [401, 'subscription_sharing_invalid_user', 'authorization_required', 'reauth_required'],
    [403, 'subscription_sharing_user_not_eligible', 'account_ineligible', 'account_ineligible'],
    [403, 'chatpass_v2_scope_not_authorized', 'authorization_required', 'reauth_required'],
    [403, 'chatpass_v2_invalid_authorization_context', 'authorization_required', 'reauth_required'],
    [403, 'subscription_sharing_route_not_supported', 'unsupported_capability', 'active'],
    [400, 'subscription_sharing_unsupported_capability', 'unsupported_capability', 'active'],
    [503, 'subscription_sharing_usage_unavailable', 'temporarily_unavailable', 'active'],
  ] as const)('maps HTTP %i %s with no retry and safe diagnostics', async (status, code, expected, state) => {
    const id = await login()
    const record = await provider()
    const changed = vi.fn()
    ctx.on('providers/changed', changed)
    mock.scenario.responseError = { status, code, param: 'reasoning.effort', message: 'Request rejected. Bearer private-token code=private-code' }
    await expect(ctx.llm.chat({ ...prompt, provider: record.id })).rejects.toMatchObject({
      upstreamCode: code, status, code: expected, param: 'reasoning.effort', requestId: 'mock-request-id',
      billingMode: 'subscription', message: expect.not.stringContaining('private-'),
    })
    expect(mock.calls.responses).toHaveLength(1)
    expect(mock.calls.refreshes).toHaveLength(0)
    expect((await sessions())[id].status).toBe(state)
    if (state !== 'active') expect(changed).toHaveBeenCalled()
    expect(JSON.stringify(await list())).not.toContain('private-')
  })

  it.each(['failed', 'error'] as const)('surfaces late SSE %s after deltas', async (mode) => {
    const id = await login()
    mock.scenario.stream = mode
    mock.scenario.responseError = { status: 429, code: 'subscription_sharing_usage_limit_exceeded', param: 'model' }
    await expect(ctx.llm.chat({ ...prompt, provider: (await provider()).id })).rejects.toMatchObject({
      code: 'quota_exhausted', param: 'model', requestId: 'mock-request-id',
    })
    expect((await sessions())[id].status).toBe('quota_exhausted')
    expect(mock.calls.responses).toHaveLength(1)
  })

  it('hard stops at a subscription 429 even when cross-billing fallback was explicitly enabled', async () => {
    const accountId = await login()
    const chat = vi.fn().mockResolvedValue({ text: 'API', toolCalls: [] })
    ctx.llm.defineType({ id: 'api', displayName: 'API', billingMode: 'api', config: z.object({}), create: () => ({ chat }) })
    const api = await ctx.llm.create({ name: 'API', type: 'api', config: {}, models: ['standard'] })
    const subscription = await ctx.llm.create({
      name: 'ChatGPT', type: 'chatgpt', config: {}, models: ['chatgpt-first'], accessScope: { allowCrossBillingFallback: true },
    })
    expect(ctx.llm.defaultProvider()?.id).toBe(api.id)
    const profile = await ctx.llm.createProfile({
      name: 'Mixed', models: [{ provider: subscription.id, model: 'chatgpt-first' }, { provider: api.id, model: 'standard' }],
    })
    const reset = Math.floor(Date.now() / 1000) + 3600
    mock.scenario.responseError = { status: 429, code: 'subscription_sharing_usage_limit_exceeded', reset_at: reset }
    await expect(ctx.llm.chat({ ...prompt, provider: profile.id })).rejects.toMatchObject({
      status: 429, code: 'quota_exhausted', upstreamCode: 'subscription_sharing_usage_limit_exceeded',
      requestId: 'mock-request-id', billingMode: 'subscription', provider: subscription.id,
    })
    expect((await sessions())[accountId]).toMatchObject({ status: 'quota_exhausted', quotaResetAt: reset * 1000 })
    expect(chat).not.toHaveBeenCalled()
    expect(mock.calls.responses).toHaveLength(1)
  })
})

describe('SIWC reasoning and tool calls', () => {
  it('streams reasoning separately, restores wire names and replays the complete raw turn', async () => {
    const client = new plugin.ChatGptService(ctx, mock).client(await login())
    const name = 'mcp__docs__' + 'search'.repeat(12)
    const tool = { name, description: 'Search', parameters: { type: 'object' } }
    const hosted = { type: 'web_search', ...tool, name: 'hosted' }
    const wire = plugin.packTools([tool]).toWireName(name)
    const item = { type: 'function_call', id: 'fc1', call_id: 'c1', namespace: 'mushin', name: wire }
    const args = '{"query":"docs"}'
    const output = [
      { type: 'reasoning', id: 'r1', summary: [], encrypted_content: 'opaque' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Searching.' }] },
      { ...item, arguments: args, status: 'completed' },
    ]
    mock.scenario.responseHandler = () => [
      { type: 'response.reasoning_summary_text.delta', delta: 'Summary' },
      { type: 'response.reasoning_text.delta', delta: 'Reasoning' },
      { type: 'response.output_text.delta', delta: 'Searching' },
      { type: 'response.output_item.added', output_index: 2, item: { ...item, arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc1', delta: '{"query":' },
      { type: 'response.function_call_arguments.delta', output_index: 2, delta: '"docs"}' },
      { type: 'response.function_call_arguments.done', item_id: 'fc1', arguments: args },
      { type: 'response.output_item.done', output_index: 2, item: output[2] },
      { type: 'response.completed', response: { output } },
    ]
    const events = []
    for await (const event of client.stream({ ...prompt, tools: [tool, hosted], temperature: 0.5, maxTokens: 100 })) events.push(event)
    const answer = {
      text: 'Searching.', finishReason: 'tool_calls', toolCalls: [{ id: 'c1', name, arguments: args }],
      raw: { type: 'openai-responses', content: output },
    }
    expect(events).toEqual([
      { type: 'reasoning', text: 'Summary' }, { type: 'reasoning', text: 'Reasoning' },
      { type: 'delta', text: 'Searching' }, { type: 'done', response: answer },
    ])
    expect(mock.calls.responses[0]).toEqual({
      model: prompt.model, input: prompt.messages, tools: plugin.packTools([tool]).tools,
      include: ['reasoning.encrypted_content'], store: false, stream: true,
    })
    mock.scenario.responseHandler = undefined
    await client.chat({ ...prompt, tools: [hosted], messages: [
      { role: 'assistant', content: answer.text, raw: answer.raw, toolCalls: answer.toolCalls },
      { role: 'tool', toolCallId: 'c1', content: 'found' },
      { role: 'assistant', content: 'Again', toolCalls: [{ id: 'c2', name, arguments: '' }] },
      { role: 'tool', toolCallId: 'c2', content: 'failed', isError: true },
      { role: 'assistant', content: '', raw: { type: 'openai-responses', content: [] }, toolCalls: [{ id: 'c3', name, arguments: args }] },
      { role: 'tool', toolCallId: 'c3', content: 'Error: already reported', isError: true },
    ] })
    expect(mock.calls.responses[1]).not.toHaveProperty('tools')
    expect(mock.calls.responses[1].input).toEqual([
      ...output, { type: 'function_call_output', call_id: 'c1', output: 'found' },
      { role: 'assistant', content: 'Again' },
      { type: 'function_call', namespace: 'mushin', name: wire, call_id: 'c2', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c2', output: 'Error: failed' },
      { type: 'function_call', namespace: 'mushin', name: wire, call_id: 'c3', arguments: args },
      { type: 'function_call_output', call_id: 'c3', output: 'Error: already reported' },
    ])
  })

  it('recovers interleaved calls by item ID or index and respects finalized arguments', async () => {
    const client = new plugin.ChatGptService(ctx, mock).client(await login())
    const first = { type: 'function_call', id: 'item1', call_id: 'c1', name: 'mushin.search_tools' }
    const second = { type: 'function_call', call_id: 'c2', name: 'bots__list', namespace: 'mushin' }
    const third = { type: 'function_call', id: 'item3', call_id: 'c3', name: 'bots__get', namespace: 'mushin' }
    mock.scenario.responseHandler = (_, index) => [
      { type: 'response.output_text.delta', delta: 'Checking' },
      { type: 'response.output_item.added', output_index: 0, item: { ...first, arguments: '{' } },
      { type: 'response.output_item.added', output_index: 1, item: second },
      { type: 'response.output_item.added', item: { type: 'function_call', id: 'item3' } },
      { type: 'response.function_call_arguments.delta', item_id: 'item1', delta: '"query":' },
      { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'item2', delta: '{"partial":' },
      { type: 'response.function_call_arguments.done', item_id: 'item2', arguments: '{"limit":2}' },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '"bots"}' },
      { type: 'response.output_item.done', item: { ...third, arguments: '{"id":"b"}' } },
      { type: 'response.completed', response: { output: index === 0 ? [] : [first, second, third] } },
    ]
    for (const output of [[], [first, second, third]]) {
      const result = await client.chat(prompt)
      expect(result).toMatchObject({
        text: 'Checking', finishReason: 'tool_calls', toolCalls: [
          { id: 'c1', name: 'search_tools', arguments: '{"query":"bots"}' },
          { id: 'c2', name: 'bots__list', arguments: '{"limit":2}' },
          { id: 'c3', name: 'bots__get', arguments: '{"id":"b"}' },
        ],
      })
      if (output.length) expect(result.raw?.content).toEqual(output)
    }
  })

  it('never borrows arguments from a different call occupying the same output position', async () => {
    const client = new plugin.ChatGptService(ctx, mock).client(await login())
    const item = { type: 'function_call', id: 'fc1', call_id: 'c1', name: 'bots__get', arguments: '{"id":"other"}' }
    const output = [{ type: 'function_call', id: 'fc2', call_id: 'c2', name: 'bots__list' }]
    mock.scenario.responseHandler = () => [
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.completed', response: { output } },
    ]
    expect((await client.chat(prompt)).toolCalls).toEqual([{ id: 'c2', name: 'bots__list', arguments: '{}' }])
  })

  it('rejects malformed reasoning and function calls before forwarding a result', async () => {
    const client = new plugin.ChatGptService(ctx, mock).client(await login())
    for (const event of [
      { type: 'response.reasoning_text.delta', delta: 123 },
      { type: 'response.completed', response: { output: [{ type: 'function_call', name: 'bots__list' }] } },
      { type: 'response.completed', response: { output: [{ type: 'function_call', call_id: 'c', name: 'bots__list', arguments: false }] } },
      { type: 'response.completed', response: { output: [{ type: 'function_call', call_id: 'c', name: 'bots__list', namespace: 'other' }] } },
    ]) {
      mock.scenario.responseHandler = () => [event, { type: 'response.completed', response: { output: [] } }]
      await expect(client.chat(prompt)).rejects.toMatchObject({ code: 'protocol_error', requestId: 'mock-request-id' })
    }
  })

  it('keeps unsupported capability diagnostics on HTTP and late SSE failures', async () => {
    const record = await provider(await login())
    const code = 'subscription_sharing_unsupported_capability'
    mock.scenario.responseError = { status: 400, code, param: 'tools.web_search' }
    for (const mode of ['completed', 'failed', 'error'] as const) {
      mock.scenario.stream = mode
      await expect(ctx.llm.chat({ ...prompt, provider: record.id })).rejects.toMatchObject({
        code: 'unsupported_capability', param: 'tools.web_search', status: 400, upstreamCode: code,
        provider: record.id, billingMode: 'subscription', requestId: 'mock-request-id',
      })
    }
    expect(mock.calls.responses).toHaveLength(3)
  })

  it('distinguishes missing credentials from disabled plan usage before inference', async () => {
    const client = new plugin.ChatGptService(ctx, mock).client()
    await expect(client.chat(prompt)).rejects.toMatchObject({ code: 'authorization_required', upstreamCode: 'reauth_required' })
    mock.scenario.direct = false
    await login()
    await expect(client.chat(prompt)).rejects.toMatchObject({ code: 'authorization_required', upstreamCode: 'plan_usage_disabled' })
    expect(mock.calls.responses).toHaveLength(0)
  })
})

async function runChatNode(provider: string) {
  const flow: FlowDocument = {
    id: 'chat', name: 'Chat', bots: [], createdAt: 0, updatedAt: 0,
    nodes: [
      { id: 'on', type: 'trigger.message', position: { x: 0, y: 0 }, config: {} },
      { id: 'ask', type: 'ai.chat', position: { x: 0, y: 0 }, config: { provider } },
    ],
    edges: [{ id: 'edge', source: 'on', sourceHandle: 'exec:next', target: 'ask', targetHandle: 'exec' }],
  }
  const types = new Map<string, NodeType>(builtinNodes.map((node) => [node.type, node]))
  const result = await runFlow(compile(flow, types), {
    session: {
      text: 'Describe[image]', segments: [seg.text('Describe'), { type: 'image', data: { file: image, url: image } }],
      user: { id: '42', name: 'Tester' }, channel: { type: 'private', id: '42' },
      isDirect: true, mentioned: false, send: async () => {}, reply: async () => {},
    },
    logger: ctx.logger('flows'), llm: ctx.llm, vars: { get: () => undefined, set: () => {} },
  })
  return result.trace.steps.find((step) => step.nodeId === 'ask')
}

it('runs ai.chat with text and an image and never retries a quota error without the image', async () => {
  await login()
  const record = await provider()
  expect(await runChatNode(record.id)).toMatchObject({ exec: 'next', outputs: { reply: 'Hello 世界', tokens: 7 } })
  mock.scenario.responseError = { status: 429, code: 'subscription_sharing_usage_limit_exceeded', message: 'Image input usage limit reached' }
  expect(await runChatNode(record.id)).toMatchObject({ exec: 'error', outputs: { error: expect.stringContaining('usage limit') } })
  expect(mock.calls.responses).toHaveLength(2)
  for (const request of mock.calls.responses) {
    expect(request.input).toContainEqual({ role: 'user', content: [
      { type: 'input_text', text: 'Describe[image]' }, { type: 'input_image', image_url: image, detail: 'auto' },
    ] })
  }
})

it('scrubs URL parameters, bearer headers, form values and JSON in errors and logs', () => {
  const input = [
    '{"access_token":"private-access","refresh_token": "private-refresh", "id_token":"private-id"}',
    'https://auth.example.test/authorize?client_id=known&id_token_hint=private-hint&state=private-state',
    'http://127.0.0.1:4321/auth/callback?code=private-code&state=private-state',
    encodeURIComponent('https://example.test?code=private-code&id_token_hint=private-id'),
    'token=private-revocation&token_type_hint=refresh_token',
    'https://auth.example.test/oauth/revoke?client_id=known&token=private-revocation',
    'Authorization: Bearer private-bearer',
    'client_secret=private-secret accessToken=private-access refreshToken: private-refresh',
  ].join('\n')
  const safe = plugin.redactSecrets(input)
  expect(safe).not.toContain('private-')
  expect(safe).toContain('client_id=known')
  const warn = vi.fn()
  safeLogger({ warn }).warn('Error', new Error(input))
  expect(warn).toHaveBeenCalledWith(expect.not.stringContaining('private-'))
})
