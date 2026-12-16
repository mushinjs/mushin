// pnpm --filter @mushinjs/dashboard build
// pnpm tsx packages/providers/chatgpt/tests/helpers/ui-mock-server.ts
import { once } from 'node:events'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { type Context, z } from '@mushinjs/core'
import { defaultConfig, start } from '../../../../core/cli/src/start'
import { createMockOpenAI } from '../../../../core/cli/tests/helpers/mock-openai'
import { listenLoopback, usablePort } from '../../src/loopback'
import { ChatGptStore, type Session } from '../../src/store'
import { type MockEvent, startMockSiwc } from './mock-siwc'

const scenario = z.enum([
  'unauthenticated', 'two_active', 'all_states', 'revoke_fail', 'revoke_ok', 'create_chatgpt_provider',
  'fairy_tool_approval', 'fairy_quota_429', 'fairy_auth_reauth', 'fairy_plan_usage_disabled', 'fairy_unsupported_capability',
])
const states: Session['status'][] = [
  'active', 'expiring_soon', 'plan_usage_disabled', 'reauth_required', 'quota_exhausted', 'account_ineligible',
]
type Issuer = Awaited<ReturnType<typeof startMockSiwc>>

const bot = z.object({ id: z.string(), name: z.string() })
const createBot = async (ctx: Context, name: string) => bot.parse(await ctx.actions.call('bots.create', {
  name, enabled: false, adapter: { type: 'onebot', config: { mode: 'reverse' } },
}))

function approvalFrames(body: Record<string, unknown>, betaId: string): MockEvent[] {
  const callId = 'call_delete_beta'
  const input = z.array(z.record(z.string(), z.unknown())).parse(body.input)
  // A previous user turn in the same conversation can contain the same fixture call ID.
  const result = input.slice(input.findLastIndex((item) => item.role === 'user') + 1)
    .find((item) => item.type === 'function_call_output' && item.call_id === callId)
  const failed = typeof result?.output === 'string' && result.output.startsWith('Error:')
  const reasoning = !result ? ['Beta Bot found. ', 'Deletion requires approval.']
    : failed ? ['Beta Bot deletion ', 'was not confirmed.'] : ['Beta Bot deletion ', 'confirmed.']
  const text = !result ? ['Please approve ', 'the deletion of Beta Bot.']
    : failed ? ['Beta Bot was ', 'not deleted.'] : ['Beta Bot has been ', 'deleted successfully.']
  const frames: MockEvent[] = [
    ...reasoning.map((delta) => ({ type: 'response.reasoning_summary_text.delta', delta })),
    ...text.map((delta) => ({ type: 'response.output_text.delta', delta })),
  ]
  const output: MockEvent[] = [
    { type: 'reasoning', summary: [{ type: 'summary_text', text: reasoning.join('') }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: text.join('') }] },
  ]
  if (!result) {
    const call = { type: 'function_call', id: 'fc_delete_beta', call_id: callId, namespace: 'mushin', name: 'bots__delete' }
    const args = JSON.stringify({ id: betaId })
    const item = { ...call, arguments: args, status: 'completed' }
    output.push(item)
    frames.push(
      { type: 'response.output_item.added', output_index: 2, item: { ...call, arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: call.id, delta: args.slice(0, 6) },
      { type: 'response.function_call_arguments.delta', item_id: call.id, delta: args.slice(6) },
      { type: 'response.function_call_arguments.done', item_id: call.id, arguments: args },
      { type: 'response.output_item.done', output_index: 2, item },
    )
  }
  frames.push({ type: 'response.completed', response: { status: 'completed', output, usage: { input_tokens: 30, output_tokens: 12 } } })
  return frames
}

/** The issuer writes scripted frames synchronously. Pace the UI fixture so the browser can paint each delta. */
async function* pacedFrames(response: Response, signal?: AbortSignal | null) {
  for (const frame of (await response.text()).split('\r\n\r\n')) {
    if (!frame) continue
    yield Buffer.from(frame + '\r\n\r\n')
    if (frame.startsWith('event: response.reasoning_summary_text.delta')) await sleep(450, undefined, { signal: signal ?? undefined })
    if (frame.startsWith('event: response.output_text.delta')) await sleep(150, undefined, { signal: signal ?? undefined })
  }
}

function controls(ctx: Context, mock: Issuer, api: Awaited<ReturnType<typeof createMockOpenAI>>) {
  const store = new ChatGptStore(ctx.storage)
  let openAiBaseline = api.requests.length
  let siwcBaseline = mock.calls.responses.length

  async function ensureChatGptProvider() {
    if (ctx.llm.list().some((provider) => provider.type === 'chatgpt')) return
    await ctx.llm.create({
      name: 'Mock ChatGPT', type: 'chatgpt', config: { accountId: '' }, models: ['chatgpt-first', 'codex-second'],
    })
  }

  async function ensureBetaBot() {
    const bots = bot.array().parse(await ctx.actions.call('bots.list', {}))
    return (bots.find((item) => item.name === 'Beta Bot') ?? await createBot(ctx, 'Beta Bot')).id
  }

  async function seedAccounts(statuses: Session['status'][], revoke = false) {
    await store.locked(({ registry, sessions }) => {
      // Revocation switches keep existing browser logins. They can also run standalone.
      if (revoke && Object.keys(sessions).length) return
      registry.accounts = []
      delete registry.activeAccountId
      for (const id of Object.keys(sessions)) delete sessions[id]
      const now = Date.now()
      for (const [index, status] of statuses.entries()) {
        const number = index + 1
        const accountId = `0000000${number}-0000-4000-8000-000000000000`
        const clientId = `oaiapp_fixture_${number}`
        const sub = `fixture-${number}`
        const email = `account${number}@example.test`
        const grant = mock.register(clientId, sub, email)
        registry.accounts.push({ accountId, clientId, sub, email, label: `Account ${number}`, createdAt: now, updatedAt: now })
        registry.activeAccountId ??= accountId
        sessions[accountId] = {
          status, updatedAt: now, earliestRefreshAt: now,
          expiresAt: now + (status === 'expiring_soon' ? 240_000 : 3_600_000),
          grantedScopes: status === 'plan_usage_disabled' ? ['openid'] : ['openid', 'chatgpt.tokens.use.direct'],
          accessToken: grant.access_token, refreshToken: grant.refresh_token, idToken: grant.id_token!,
          quotaResetAt: status === 'quota_exhausted' ? now + 3_600_000 : undefined,
          statusDetail: status === 'account_ineligible' ? 'This workspace does not allow subscription sharing.' : undefined,
        }
      }
    })
    ctx.emit('providers/changed')
  }

  const seedSingleAccount = (status: 'active' | 'plan_usage_disabled') => seedAccounts([status])

  async function change(name: z.infer<typeof scenario>) {
    mock.scenario.responseHandler = undefined
    mock.scenario.responseError = undefined
    mock.scenario.stream = 'completed'
    if (name === 'create_chatgpt_provider') return ensureChatGptProvider()
    mock.scenario.revokeStatus = name === 'revoke_fail' ? 503 : 200
    if (!name.startsWith('fairy_')) {
      const revoke = name === 'revoke_fail' || name === 'revoke_ok'
      return seedAccounts(name === 'all_states' ? states : name === 'two_active' ? ['active', 'active'] : revoke ? ['active'] : [], revoke)
    }

    openAiBaseline = api.requests.length
    siwcBaseline = mock.calls.responses.length
    await seedSingleAccount(name === 'fairy_plan_usage_disabled' ? 'plan_usage_disabled' : 'active')
    await ensureChatGptProvider()
    switch (name) {
      case 'fairy_tool_approval': {
        const betaId = await ensureBetaBot()
        mock.scenario.responseHandler = (body) => approvalFrames(body, betaId)
        break
      }
      case 'fairy_quota_429':
        mock.scenario.responseError = {
          status: 429, code: 'subscription_sharing_usage_limit_exceeded', message: 'ChatGPT subscription usage limit reached.',
          reset_at: Math.floor(Date.now() / 1000) + 3600,
        }
        break
      case 'fairy_auth_reauth':
        mock.scenario.responseError = { status: 401, code: 'invalid_user', message: 'ChatGPT session expired. Sign in again.' }
        break
      case 'fairy_unsupported_capability':
        mock.scenario.responseError = {
          status: 400, code: 'subscription_sharing_unsupported_capability',
          message: 'Web search tool is not supported on this subscription.', param: 'tools.web_search',
        }
        break
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.method === 'GET' && req.url === '/__inspect') {
      return res.end(JSON.stringify({
        openAiCalls: api.requests.length - openAiBaseline,
        siwcResponseCalls: mock.calls.responses.length - siwcBaseline,
        lastSiwcRequest: mock.calls.responses.at(-1) ?? null,
      }))
    }
    if (req.method !== 'POST' || !['/__scenario', '/__mint_callback'].includes(req.url ?? '')) {
      return res.writeHead(404).end()
    }
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) {
      body += chunk
      if (body.length > 32_768) return res.writeHead(413).end()
    }
    let input: unknown
    try {
      input = JSON.parse(body)
    } catch {
      return res.writeHead(400).end('{"error":"Invalid JSON"}')
    }
    if (req.url === '/__scenario') {
      const result = z.object({ name: scenario }).safeParse(input)
      if (!result.success) return res.writeHead(400).end('{"error":"Invalid scenario"}')
      await change(result.data.name)
      return res.end('{"ok":true}')
    }
    const result = z.object({ authorizeUrl: z.string() }).safeParse(input)
    const url = result.success && URL.parse(result.data.authorizeUrl)
    // Never fetch arbitrary URLs from the control request. callback() uses redirect: manual.
    if (!url || url.origin !== mock.authBaseURL || url.pathname !== '/authorize' || url.username || url.password) {
      return res.writeHead(400).end('{"error":"Expected a local mock authorization URL"}')
    }
    const callback = await mock.callback(url.href)
    res.end(JSON.stringify({ callbackUrl: callback.href }))
  }

  return createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Connection', 'close')
    handle(req, res).catch(() => res.writeHead(500).end('{"error":"Mock control request failed"}'))
  })
}

await access(new URL('../../../../shared/dashboard/dist/index.html', import.meta.url))
const baseDir = await mkdtemp(join(tmpdir(), 'mushin-chatgpt-ui-'))
const cleanup: (() => Promise<void>)[] = [() => rm(baseDir, { recursive: true, force: true, maxRetries: 5 })]

// The CLI and the existing API helper allocate their own sockets.
async function startLocal<T>(launch: () => Promise<{ service: T; url: string; close: () => Promise<void> }>) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const { service, url, close } = await launch()
    if (url && usablePort(Number(new URL(url).port))) {
      cleanup.push(close)
      return { service, url }
    }
    await close()
    if (!url) throw new Error('Console did not start')
  }
  throw new Error('No browser-compatible port available for the UI mock')
}

async function boot() {
  const mock = await startMockSiwc()
  cleanup.push(mock.close)
  const { service: api } = await startLocal(async () => {
    const api = await createMockOpenAI()
    return { service: api, url: api.baseURL, close: api.close }
  })
  api.setModels([{ id: 'gpt-4o-mini', created: 0 }])

  // Even a provider added by hand must not send real requests during acceptance.
  const localFetch = globalThis.fetch
  const apiOrigin = new URL(api.baseURL).origin
  cleanup.push(async () => { globalThis.fetch = localFetch })
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.origin !== mock.authBaseURL && url.origin !== apiOrigin) {
      throw new Error('External fetch disabled in the UI mock')
    }
    const response = await localFetch(input, { ...init, redirect: init?.redirect === 'manual' ? 'manual' : 'error' })
    if (url.href === mock.apiBaseURL + '/responses' && mock.scenario.responseHandler && response.ok) {
      return new Response(ReadableStream.from(pacedFrames(response, init?.signal)), { headers: response.headers })
    }
    return response
  }
  process.env.MUSHIN_ADMIN_TOKEN = 'mock-ui-token'
  process.env.CHATGPT_SIWC_AUTH_BASE_URL = mock.authBaseURL
  process.env.CHATGPT_SIWC_API_BASE_URL = mock.apiBaseURL
  delete process.env.MUSHIN_DEV_DASHBOARD
  const enabled = ['server', 'storage', 'providers', 'provider-openai', 'provider-chatgpt', 'bots', 'adapter-onebot', 'fairy', 'console']
  // Keep market explicitly disabled so the CLI doesn't auto-add it as an essential plugin.
  const plugins = defaultConfig().plugins.filter(({ id }) => enabled.includes(id) || id === 'market')
    .map((entry) => entry.id === 'market' ? { ...entry, enabled: false } : entry)
  await writeFile(join(baseDir, 'mushin.config.json'), JSON.stringify({ plugins }))
  const { service: ctx, url } = await startLocal(async () => {
    let url = ''
    const app = await start({ baseDir, port: 0, quiet: true, onSignIn: (info) => { url = info.url } })
    await app.started
    return { service: app.ctx, url, close: app.stop }
  })
  for (const id of enabled) {
    const state = ctx.manager.status(id)
    if (state.status !== 'active') throw new Error(`${id}: ${state.error ?? state.status}`)
  }
  const provider = await ctx.llm.create({
    name: 'Mock OpenAI API', type: 'openai', isDefault: true, models: ['gpt-4o-mini'],
    config: { baseURL: api.baseURL, apiKey: 'mock-ui-key', api: 'chat' },
  })
  const test = await ctx.llm.test(provider.id)
  if (!test.ok) throw new Error(test.error)
  for (const name of ['Alpha Bot', 'Beta Bot']) await createBot(ctx, name)

  const server = controls(ctx, mock, api)
  const port = await listenLoopback(server)
  cleanup.push(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  const mockControlUrl = `http://127.0.0.1:${port}`
  console.log(JSON.stringify({
    url, loginUrl: `${url}/login?next=/providers#token=mock-ui-token`,
    fairyLoginUrl: `${url}/login?next=/fairy#token=mock-ui-token`, mockControlUrl,
  }))
}

try {
  const shutdown = new Promise<void>((resolve) => {
    process.once('SIGINT', () => resolve())
    process.once('SIGTERM', () => resolve())
  })
  await boot()
  await shutdown
} finally {
  for (const close of cleanup.reverse()) await close().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}
