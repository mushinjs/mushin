// pnpm --filter @mushinjs/dashboard build
// pnpm tsx packages/providers/chatgpt/tests/helpers/ui-mock-server.ts
import { once } from 'node:events'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Context, z } from '@mushinjs/core'
import { defaultConfig, start } from '../../../../core/cli/src/start'
import { createMockOpenAI } from '../../../../core/cli/tests/helpers/mock-openai'
import { listenLoopback, usablePort } from '../../src/loopback'
import { ChatGptStore, type Session } from '../../src/store'
import { startMockSiwc } from './mock-siwc'

const scenario = z.enum(['unauthenticated', 'two_active', 'all_states', 'revoke_fail', 'revoke_ok', 'create_chatgpt_provider'])
const states: Session['status'][] = [
  'active', 'expiring_soon', 'plan_usage_disabled', 'reauth_required', 'quota_exhausted', 'account_ineligible',
]
type Issuer = Awaited<ReturnType<typeof startMockSiwc>>

function controls(ctx: Context, mock: Issuer) {
  const store = new ChatGptStore(ctx.storage)

  async function change(name: z.infer<typeof scenario>) {
    if (name === 'create_chatgpt_provider') {
      if (!ctx.llm.list().some((provider) => provider.type === 'chatgpt')) {
        await ctx.llm.create({
          name: 'Mock ChatGPT', type: 'chatgpt', config: { accountId: '' }, models: ['chatgpt-first', 'codex-second'],
        })
      }
      return
    }

    mock.scenario.revokeStatus = name === 'revoke_fail' ? 503 : 200
    await store.locked(({ registry, sessions }) => {
      // Revocation switches keep existing browser logins. They can also run standalone.
      const revoke = name === 'revoke_fail' || name === 'revoke_ok'
      if (revoke && Object.keys(sessions).length) return
      registry.accounts = []
      delete registry.activeAccountId
      for (const id of Object.keys(sessions)) delete sessions[id]
      const statuses: Session['status'][] = name === 'all_states' ? states
        : name === 'two_active' ? ['active', 'active'] : revoke ? ['active'] : []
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

  async function handle(req: IncomingMessage, res: ServerResponse) {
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
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.origin !== mock.authBaseURL && url.origin !== apiOrigin) {
      throw new Error('External fetch disabled in the UI mock')
    }
    return localFetch(input, { ...init, redirect: init?.redirect === 'manual' ? 'manual' : 'error' })
  }
  process.env.MUSHIN_ADMIN_TOKEN = 'mock-ui-token'
  process.env.CHATGPT_SIWC_AUTH_BASE_URL = mock.authBaseURL
  process.env.CHATGPT_SIWC_API_BASE_URL = mock.apiBaseURL
  delete process.env.MUSHIN_DEV_DASHBOARD
  const enabled = ['server', 'storage', 'providers', 'provider-openai', 'provider-chatgpt', 'bots', 'adapter-onebot', 'console']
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
  for (const name of ['Alpha Bot', 'Beta Bot']) {
    await ctx.actions.call('bots.create', { name, enabled: false, adapter: { type: 'onebot', config: { mode: 'reverse' } } })
  }

  const server = controls(ctx, mock)
  const port = await listenLoopback(server)
  cleanup.push(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  const mockControlUrl = `http://127.0.0.1:${port}`
  console.log(JSON.stringify({ url, loginUrl: `${url}/login?next=/providers#token=mock-ui-token`, mockControlUrl }))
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
