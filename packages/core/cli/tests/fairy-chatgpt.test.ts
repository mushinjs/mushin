import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { seg, toToolName, z } from '@mushinjs/core'
import type { FairyEvent } from '@mushinjs/plugin-fairy'
import { builtinNodes, compile, type FlowDocument, runFlow, scratchVars } from '@mushinjs/plugin-flows'
import { type LoginStatus, packTools } from '@mushinjs/plugin-provider-chatgpt'
import type { ProviderAccessScope } from '@mushinjs/plugin-providers'
import { type MockEvent, startMockSiwc } from '../../../providers/chatgpt/tests/helpers/mock-siwc'
import { startInstance, type TestInstance, waitFor } from './helpers/instance'
import { createMockOpenAI } from './helpers/mock-openai'

let app: TestInstance
let dashboard: Awaited<ReturnType<TestInstance['connect']>>
let siwc: Awaited<ReturnType<typeof startMockSiwc>>
let paid: Awaited<ReturnType<typeof createMockOpenAI>>
let api: string
const model = 'chatgpt-first'
const quota = { status: 429, code: 'subscription_sharing_usage_limit_exceeded' }

beforeAll(async () => {
  siwc = await startMockSiwc()
  paid = await createMockOpenAI()
  vi.stubEnv('CHATGPT_SIWC_AUTH_BASE_URL', siwc.authBaseURL)
  vi.stubEnv('CHATGPT_SIWC_API_BASE_URL', siwc.apiBaseURL)
  app = await startInstance()
  const record = await app.ctx.llm.create({
    name: 'Paid OpenAI', type: 'openai', models: ['mock-model'],
    config: { baseURL: paid.baseURL, apiKey: 'sk-test-1234567890', api: 'chat' },
  })
  api = record.id
  expect(record.billingMode).toBe('api')
})

beforeEach(async () => {
  siwc.calls.responses.length = 0
  siwc.calls.authorization.length = 0
  siwc.calls.models.length = 0
  siwc.scenario.direct = true
  siwc.scenario.responseHandler = undefined
  paid.requests.length = 0
  dashboard = await app.connect()
})

afterEach(() => {
  dashboard.close()
  expect(app.ctx.llm.defaultProvider()?.id).toBe(api)
  expect(paid.requests).toHaveLength(0)
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await app?.stop()
  await siwc?.close()
  await paid?.close()
})

async function subscription(name: string, accessScope?: Partial<ProviderAccessScope>) {
  siwc.scenario.subject = name
  siwc.scenario.email = name + '@example.test'
  const flow = await app.call<{ flowId: string; authorizeUrl: string }>('chatgpt.auth.start')
  const callback = await siwc.callback(flow.authorizeUrl)
  const login = await app.call<LoginStatus>('chatgpt.auth.complete', { flowId: flow.flowId, callbackUrl: callback.href })
  expect(login).toMatchObject({ status: 'completed', accountId: expect.any(String) })
  const record = await app.ctx.llm.create({
    name, type: 'chatgpt', config: { accountId: login.accountId }, models: [model], accessScope,
  })
  const profile = await app.ctx.llm.createProfile({
    name: name + ' with paid fallback', models: [{ provider: record.id, model }, { provider: api, model: 'mock-model' }],
  })
  return { id: record.id, profile: profile.id }
}

function call(id: string, name: string, input: Record<string, unknown>) {
  return { type: 'function_call', id: 'fc_' + id, call_id: id, namespace: 'mushin', name, arguments: JSON.stringify(input) }
}

function turn(reasoning: string, text: string, calls: ReturnType<typeof call>[] = []) {
  const output = [
    { type: 'reasoning', encrypted_content: 'opaque', summary: [] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
    ...calls,
  ]
  const events: MockEvent[] = [
    { type: 'response.reasoning_summary_text.delta', delta: reasoning },
    { type: 'response.output_text.delta', delta: text },
  ]
  for (const [i, item] of calls.entries()) {
    events.push(
      { type: 'response.output_item.added', output_index: i + 2, item: { ...item, arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: item.id, delta: item.arguments },
      { type: 'response.output_item.done', output_index: i + 2, item },
    )
  }
  events.push({ type: 'response.completed', response: { output } })
  return { output, events }
}

describe('Fairy over ChatGPT subscription', () => {
  it('waits for approval, invokes the original long MCP action and returns both outputs to SIWC', async ({ onTestFinished }) => {
    const { id } = await subscription('approval')
    const bot = await app.call<{ id: string }>('bots.create', {
      name: 'Temporary', adapter: { type: 'onebot', config: { mode: 'reverse', token: 'x' } },
    })
    const action = 'mcp.veryLongServerNameForKnowledgeSearch.veryLongToolActionNameForDocumentLookup'
    const lookup = vi.fn(({ query }: { query: string }) => ({ found: query }))
    const dispose = app.ctx.actions.define({
      name: action, description: 'Look up a document', risk: 'read', input: z.object({ query: z.string() }), handler: lookup,
    })
    onTestFinished(() => { dispose() })
    const wire = packTools().toWireName(toToolName(action))
    const first = turn('Check approval', 'Deleting.', [
      call('delete', 'bots__delete', { id: bot.id }), call('lookup', wire, { query: 'guide' }),
    ])
    const second = turn('Verify results', 'Deleted and found the guide.')
    siwc.scenario.responseHandler = (_, index) => index === 0 ? first.events : second.events
    const sending = dashboard.call<{ session: string }>('fairy.send', { text: 'Delete Temporary and find the guide', provider: id })
    const confirm = await waitFor(() => dashboard.fairyEvents().find((event) => event.type === 'confirm'))
    expect(confirm).toMatchObject({ action: 'bots.delete', input: { id: bot.id }, id: 'delete' })
    expect(await app.call('bots.list')).toContainEqual(expect.objectContaining({ id: bot.id }))
    expect(lookup).not.toHaveBeenCalled()
    expect(siwc.calls.responses).toHaveLength(1)
    await dashboard.call('fairy.confirm', { session: confirm.session, id: confirm.id, approved: true })
    const { session } = await sending
    expect(dashboard.fairyEvents(session)).toMatchObject([
      { type: 'start' }, { type: 'reasoning', text: 'Check approval' }, { type: 'delta', text: 'Deleting.' },
      { type: 'tool-call', action: 'bots.delete' }, { type: 'confirm' }, { type: 'confirmed', id: 'delete' },
      { type: 'tool-result', id: 'delete', ok: true, result: { deleted: bot.id } },
      { type: 'tool-call', action }, { type: 'tool-result', id: 'lookup', ok: true, result: { found: 'guide' } },
      { type: 'reasoning', text: 'Verify results' }, { type: 'delta', text: 'Deleted and found the guide.' },
      { type: 'done', text: 'Deleted and found the guide.' },
    ])
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(await app.call('bots.list')).not.toContainEqual(expect.objectContaining({ id: bot.id }))
    expect(siwc.calls.responses).toHaveLength(2)
    const [start, followUp] = siwc.calls.responses
    expect(start.tools).toMatchObject([{
      type: 'namespace', name: 'mushin', tools: expect.arrayContaining([
        expect.objectContaining({ name: 'bots__delete', strict: false }), expect.objectContaining({ name: wire, strict: false }),
      ]),
    }])
    expect(followUp.input).toEqual([
      { role: 'user', content: expect.any(String) }, ...first.output,
      { type: 'function_call_output', call_id: 'delete', output: JSON.stringify({ deleted: bot.id }) },
      { type: 'function_call_output', call_id: 'lookup', output: '{"found":"guide"}' },
    ])
  })

  it.each([
    { name: 'quota', error: quota, providerCode: 'quota_exhausted' },
    { name: 'invalid', error: { status: 401, code: 'invalid_user' }, providerCode: 'authorization_required' },
    { name: 'unsupported', error: { status: 400, code: 'subscription_sharing_unsupported_capability', param: 'tools.web_search' }, providerCode: 'unsupported_capability' },
  ])('reports $name from a mixed profile without paid fallback', async ({ name, error, providerCode }) => {
    const { id, profile } = await subscription(name)
    siwc.scenario.responseHandler = () => error
    const { session } = await dashboard.call<{ session: string }>('fairy.send', { text: 'Hello', provider: profile })
    const { code, ...details } = error
    expect(dashboard.fairyEvents(session)).toMatchObject([
      { type: 'start' },
      { type: 'error', error: expect.any(String), detail: {
        providerCode, billingMode: 'subscription', provider: id, upstreamCode: code, ...details,
        requestId: 'mock-request-id', retryable: false,
      } },
    ])
    expect(siwc.calls.responses).toHaveLength(1)
  })

  it.each([
    { name: 'disabled', scope: {}, detail: { upstreamCode: 'plan_usage_disabled' } },
    { name: 'fairy', scope: { allowFairy: false }, detail: { upstreamCode: 'access_scope_denied', param: 'accessScope.allowFairy' } },
    { name: 'user', scope: { allowedUserIds: ['owner'] }, detail: { upstreamCode: 'access_scope_denied', param: 'accessScope.allowedUserIds' } },
  ])('reports the $name restriction before sending any inference request', async ({ name, scope, detail }) => {
    siwc.scenario.direct = name !== 'disabled'
    const { id, profile } = await subscription(name, scope)
    const { session } = await dashboard.call<{ session: string }>('fairy.send', { text: 'Hello', provider: profile })
    expect(dashboard.fairyEvents(session)).toMatchObject([
      { type: 'start' },
      { type: 'error', detail: { provider: id, providerCode: 'authorization_required', billingMode: 'subscription', ...detail } },
    ])
    expect(siwc.calls.responses).toHaveLength(0)
  })

  it('never switches providers after reasoning even when cross-billing fallback is enabled', async () => {
    const { profile } = await subscription('partial', { allowCrossBillingFallback: true })
    siwc.scenario.responseHandler = () => [
      { type: 'response.reasoning_text.delta', delta: 'Thinking' },
      { type: 'error', code: 'subscription_sharing_usage_unavailable', status: 503 },
    ]
    const { session } = await dashboard.call<{ session: string }>('fairy.send', { text: 'Hello', provider: profile })
    expect(dashboard.fairyEvents(session)).toMatchObject([
      { type: 'start' }, { type: 'reasoning', text: 'Thinking' },
      { type: 'error', detail: { providerCode: 'temporarily_unavailable', retryable: true } },
    ])
    expect(siwc.calls.responses).toHaveLength(1)
  })

  it('propagates a helper quota hard stop after cleanup without requesting a second parent turn', async () => {
    const { id, profile } = await subscription('delegate')
    const first = turn('Investigate', 'Checking logs.', [call('task', 'fairy__delegate', { role: 'debug', task: 'Read logs' })])
    siwc.scenario.responseHandler = (_, index) => index === 0 ? first.events : quota
    const { session } = await dashboard.call<{ session: string }>('fairy.send', { text: 'Diagnose the issue', provider: profile })
    const events: FairyEvent[] = dashboard.fairyEvents()
    const child = events.find((event) => event.parent === session && event.type === 'start')!
    const detail = { providerCode: 'quota_exhausted', billingMode: 'subscription', provider: id, status: 429, upstreamCode: quota.code }
    expect(events.slice(-3)).toMatchObject([
      { session: child.session, parent: session, call: 'task', type: 'error', detail },
      { session, type: 'tool-result', id: 'task', ok: false },
      { session, type: 'error', detail },
    ])
    expect(await app.call('fairy.session', { id: child.session })).toMatchObject({ running: false })
    expect(await app.call('fairy.session', { id: session })).toMatchObject({ running: false })
    expect(siwc.calls.responses).toHaveLength(2)
  })
})

describe('Subscription isolation for bots', () => {
  it('pins each bot to its account even after the active account changes and denies both cross-bot calls', async () => {
    const a = await subscription('acctA', { allowedBotIds: ['botA'] })
    await app.ctx.llm.models({ type: 'chatgpt', config: {} })
    const b = await subscription('acctB', { allowedBotIds: ['botB'] })
    await app.ctx.llm.models({ type: 'chatgpt', config: {} })
    const ask = (provider: string, botId: string) => app.ctx.llm.chat({
      provider, caller: { source: 'bot', botId }, messages: [{ role: 'user', content: 'Hi' }],
    })
    for (const [account, botId] of [[a, 'botB'], [b, 'botA']] as const) {
      await expect(ask(account.profile, botId)).rejects.toMatchObject({
        code: 'authorization_required', upstreamCode: 'access_scope_denied', param: 'accessScope.allowedBotIds',
        provider: account.id, billingMode: 'subscription',
      })
    }
    expect(siwc.calls.responses).toHaveLength(0)
    await expect(ask(a.profile, 'botA')).resolves.toMatchObject({ provider: a.id, text: 'Hello 世界' })
    await expect(ask(b.profile, 'botB')).resolves.toMatchObject({ provider: b.id, text: 'Hello 世界' })
    expect(siwc.calls.responses).toHaveLength(2)
    expect(new Set(siwc.calls.models).size).toBe(2)
    expect(siwc.calls.authorization).toEqual(siwc.calls.models)
  })

  it('admits three of eight rapid messages from five users in the same five-hour group window', async () => {
    const { id } = await subscription('group', { allowedBotIds: ['bot'] })
    const flow: FlowDocument = {
      id: 'burst', name: 'Group chat', bots: ['bot'], createdAt: 0, updatedAt: 0,
      nodes: [
        { id: 'on', type: 'trigger.message', position: { x: 0, y: 0 }, config: {} },
        { id: 'limit', type: 'logic.rateLimit', position: { x: 1, y: 0 }, config: { limit: 3, seconds: 18000, per: 'chat' } },
        { id: 'ask', type: 'ai.chat', position: { x: 2, y: 0 }, config: { provider: id } },
      ],
      edges: [
        { id: 'check', source: 'on', sourceHandle: 'exec:next', target: 'limit', targetHandle: 'exec' },
        { id: 'allowed', source: 'limit', sourceHandle: 'exec:ok', target: 'ask', targetHandle: 'exec' },
      ],
    }
    const compiled = compile(flow, new Map(builtinNodes.map((node) => [node.type, node])))
    const vars = scratchVars([])
    const runs = await Promise.all(Array.from({ length: 8 }, (_, i) => {
      const text = 'Group message ' + i
      const user = 'user' + (i % 5)
      return runFlow(compiled, {
        session: {
          text, segments: [seg.text(text)], user: { id: user, name: user }, channel: { type: 'group', id: '500' },
          isDirect: false, mentioned: false, send: async () => {}, reply: async () => {},
        },
        bot: { id: 'bot', platform: 'onebot', call: async () => {}, send: async () => {} },
        logger: app.ctx.logger('flows'), llm: app.ctx.llm, vars,
      })
    }))
    const steps = runs.flatMap((run) => run.trace.steps)
    const limited = steps.filter((step) => step.nodeId === 'limit' && step.exec === 'limited')
    expect(limited).toHaveLength(5)
    expect(limited.filter((step) => step.outputs?.first)).toHaveLength(1)
    expect(steps.filter((step) => step.nodeId === 'ask')).toMatchObject(
      Array.from({ length: 3 }, () => ({ exec: 'next', outputs: { reply: 'Hello 世界' } })),
    )
    expect(siwc.calls.responses).toHaveLength(3)
  })
})
