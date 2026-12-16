import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from '@mushinjs/core'
import { ProviderError } from '@mushinjs/plugin-providers'
import { listenLoopback } from './loopback'
import { failure, redactSecrets, type safeLogger } from './redact'
import { type Account, ChatGptStore, DYNAMIC_CLIENT, type Session } from './store'

export interface Endpoints {
  authBaseURL: string
  apiBaseURL: string
}

const DIRECT = 'chatgpt.tokens.use.direct'
const SCOPE = `openid profile email offline_access resource.invoke ${DIRECT}`
const FLOW_TTL = 10 * 60_000
const CACHE_TTL = 60 * 60_000
const discovery = z.object({
  issuer: z.url(), authorization_endpoint: z.url(), token_endpoint: z.url(), jwks_uri: z.url(),
  revocation_endpoint: z.url().optional(),
})
const jwks = z.object({
  keys: z.array(z.looseObject({
    kid: z.string().optional(), kty: z.string(), alg: z.string().optional(), use: z.string().optional(), crv: z.string().optional(),
  })),
})
const header = z.object({ alg: z.enum(['RS256', 'ES256']), kid: z.string().min(1) })
const claims = z.object({
  iss: z.string(), sub: z.string().min(1), aud: z.union([z.string(), z.array(z.string())]),
  azp: z.string().optional(), exp: z.number(), nonce: z.string().optional(), email: z.string().optional(),
})
const tokens = z.object({
  access_token: z.string().min(1), refresh_token: z.string().min(1).optional(), id_token: z.string().min(1).optional(),
  scope: z.string().optional(), expires_in: z.number().nonnegative(),
  earliest_refresh_at: z.union([z.number(), z.string()]).optional(),
})

function random() {
  return randomBytes(32).toString('base64url')
}

function invalidIdentity() {
  return failure('authorization_required', 'ChatGPT ID token validation failed. Start a new sign-in.')
}

async function fetchAuth(url: string, body?: URLSearchParams, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(7_000)
  try {
    return await fetch(url, {
      method: body ? 'POST' : 'GET', body, redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error
    throw failure('temporarily_unavailable', 'Could not reach the ChatGPT authorization service')
  }
}

async function authBody(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch (error) {
    if (error instanceof SyntaxError) return null
    if (error instanceof Error && error.name === 'AbortError') throw error
    throw failure('temporarily_unavailable', 'Could not read the ChatGPT authorization response')
  }
}

async function document<T>(url: string, schema: z.ZodType<T>) {
  const response = await fetchAuth(url)
  if (!response.ok) throw failure('temporarily_unavailable', 'Could not load ChatGPT sign-in metadata')
  const result = schema.safeParse(await authBody(response))
  if (!result.success) throw failure('protocol_error', 'Malformed ChatGPT sign-in metadata')
  return result.data
}

class OpenId {
  private config?: { value: z.infer<typeof discovery>; until: number }
  private keys?: { value: z.infer<typeof jwks>; until: number }

  constructor(private issuer: string) {}

  async discover() {
    if (this.config && this.config.until > Date.now()) return this.config.value
    const value = await document(this.issuer + '/.well-known/openid-configuration', discovery)
    // Pin discovery to the configured authority before sending any hints or credentials.
    if (value.issuer !== this.issuer || Object.values(value).some((url) => {
      const endpoint = new URL(url)
      return endpoint.origin !== new URL(this.issuer).origin || endpoint.username || endpoint.password
    })) throw failure('protocol_error', 'Untrusted ChatGPT sign-in metadata')
    this.config = { value, until: Date.now() + CACHE_TTL }
    this.keys = undefined
    return value
  }

  private async signingKey(kid: string, alg: 'RS256' | 'ES256') {
    const config = await this.discover()
    if (!this.keys || this.keys.until <= Date.now() || !this.keys.value.keys.some((key) => key.kid === kid)) {
      this.keys = { value: await document(config.jwks_uri, jwks), until: Date.now() + CACHE_TTL }
    }
    const key = this.keys.value.keys.find((key) => key.kid === kid && (!key.use || key.use === 'sig')
      && (!key.alg || key.alg === alg) && (alg === 'RS256' ? key.kty === 'RSA' : key.kty === 'EC' && key.crv === 'P-256'))
    if (!key) throw invalidIdentity()
    return createPublicKey({ key, format: 'jwk' })
  }

  async validate(jwt: string, clientId: string, nonce?: string) {
    try {
      const parts = jwt.split('.')
      if (parts.length !== 3 || parts.some((part) => !/^[\w-]+$/.test(part))) throw invalidIdentity()
      const [head, body, signature] = parts
      const { kid, alg } = header.parse(JSON.parse(Buffer.from(head, 'base64url').toString()))
      const key = await this.signingKey(kid, alg)
      const bytes = Buffer.from(signature, 'base64url')
      if (bytes.toString('base64url') !== signature || !verify('sha256', Buffer.from(`${head}.${body}`),
        alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key, bytes)) throw invalidIdentity()
      const identity = claims.parse(JSON.parse(Buffer.from(body, 'base64url').toString()))
      const audience = Array.isArray(identity.aud) ? identity.aud : [identity.aud]
      if (identity.iss !== this.issuer || !audience.includes(clientId) || identity.exp <= Date.now() / 1000
        || ((audience.length > 1 || identity.azp !== undefined) && identity.azp !== clientId)
        || (nonce !== undefined && identity.nonce !== nonce)) throw invalidIdentity()
      return identity
    } catch (error) {
      if (error instanceof ProviderError || (error instanceof Error && error.name === 'AbortError')) throw error
      throw invalidIdentity()
    }
  }
}

function sessionFrom(grant: z.infer<typeof tokens>, previous?: Session): Session {
  const idToken = grant.id_token ?? previous?.idToken
  const refreshToken = grant.refresh_token ?? previous?.refreshToken
  if (!idToken || !refreshToken) throw failure('protocol_error', 'Incomplete ChatGPT token response')
  const now = Date.now()
  const expiresAt = now + grant.expires_in * 1000
  const earliest = grant.earliest_refresh_at
  let earliestRefreshAt = now
  if (earliest !== undefined) {
    const timestamp = Number(earliest)
    earliestRefreshAt = Number.isFinite(timestamp)
      ? timestamp < 1e12 ? timestamp * 1000 : timestamp
      : Date.parse(String(earliest))
    if (!Number.isFinite(earliestRefreshAt)) throw failure('protocol_error', 'Invalid ChatGPT refresh time')
  }
  const grantedScopes = grant.scope?.split(/\s+/).filter(Boolean) ?? previous?.grantedScopes ?? []
  return {
    accessToken: grant.access_token, refreshToken, idToken, grantedScopes, expiresAt, earliestRefreshAt,
    status: !grantedScopes.includes(DIRECT) ? 'plan_usage_disabled' : 'active',
    updatedAt: now,
  }
}

export interface LoginStatus {
  status: 'pending' | 'completed' | 'failed' | 'cancelled' | 'expired'
  accountId?: string
  errorCode?: string
  message?: string
}

interface Pending {
  server: Server
  timer: NodeJS.Timeout
  controller: AbortController
  account?: Account
  callbackUrl: string
  state: string
  nonce: string
  verifier: string
  expiresAt: number
  exchanging: boolean
}

export interface AuthorizedSession {
  accountId: string
  session: Session
}

function signInRequired(details?: ProviderError) {
  return failure('authorization_required', 'Sign in to ChatGPT again to use this account.', {
    ...details, upstreamCode: details?.upstreamCode ?? 'reauth_required',
  })
}

function planUsageDisabled() {
  return failure('authorization_required', 'ChatGPT plan usage is disabled. Enable it at https://chatgpt.com/settings/usage and sign in again.', {
    upstreamCode: 'plan_usage_disabled',
  })
}

export class ChatGptAuth {
  private oidc: OpenId
  private pending = new Map<string, Pending>()
  private results = new Map<string, LoginStatus>()

  constructor(
    private store: ChatGptStore,
    readonly endpoints: Endpoints,
    private changed: (accountId: string) => void,
    private logger?: ReturnType<typeof safeLogger>,
  ) {
    this.oidc = new OpenId(endpoints.authBaseURL)
  }

  async start(accountId?: string) {
    const { authorization_endpoint } = await this.oidc.discover()
    const { host, account, hint } = await this.store.locked(({ registry, sessions }) => {
      const account = registry.accounts.find((item) => item.accountId === accountId)
      if (accountId && !account) throw signInRequired()
      return { host: registry.ext_agent_host_id, account, hint: account && sessions[account.accountId]?.idToken }
    })
    const flowId = randomUUID()
    const server = createServer(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Connection', 'close')
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      if (req.method !== 'GET' || req.url?.split('?')[0] !== '/auth/callback') {
        res.writeHead(404).end()
        return
      }
      try {
        await this.completeFromCallbackUrl(flowId, `http://${req.headers.host}${req.url}`)
        res.end('Signed in to ChatGPT. You can close this window.')
      } catch {
        res.writeHead(400).end('ChatGPT sign-in failed. Return to Mushin for details.')
      }
    })
    const port = await listenLoopback(server).catch(() => {
      throw failure('temporarily_unavailable', 'Could not start the ChatGPT callback listener')
    })
    server.unref()
    const callbackUrl = `http://127.0.0.1:${port}/auth/callback`
    const expiresAt = Date.now() + FLOW_TTL
    const state = random()
    const nonce = random()
    const verifier = random()
    const timer = setTimeout(() => this.finish(flowId, { status: 'expired' }), FLOW_TTL).unref()
    this.pending.set(flowId, {
      server, timer, controller: new AbortController(), account, callbackUrl, expiresAt, state, nonce, verifier, exchanging: false,
    })
    const url = new URL(authorization_endpoint)
    url.search = new URLSearchParams({
      client_id: account?.clientId ?? DYNAMIC_CLIENT, ext_agent_host_id: host,
      ...(account ? { ...(hint && { id_token_hint: hint }), ...(account.email && { login_hint: account.email }) } : { agent_name_hint: 'Mushin' }),
      redirect_uri: callbackUrl, response_type: 'code', state, nonce, scope: SCOPE,
      resource: this.endpoints.apiBaseURL, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString()
    return { flowId, authorizeUrl: url.href, callbackUrl, expiresAt }
  }

  status(flowId: string): LoginStatus {
    if (this.pending.has(flowId)) return { status: 'pending' }
    return this.results.get(flowId) ?? { status: 'expired' }
  }

  private finish(flowId: string, result: LoginStatus) {
    const flow = this.pending.get(flowId)
    if (!flow) return
    this.pending.delete(flowId)
    clearTimeout(flow.timer)
    flow.controller.abort()
    flow.server.close()
    flow.server.closeIdleConnections?.()
    if (result.status === 'cancelled' || result.status === 'expired') flow.server.closeAllConnections?.()
    this.results.set(flowId, result)
    if (this.results.size > 100) this.results.delete(this.results.keys().next().value!)
  }

  cancel(flowId: string) {
    this.finish(flowId, { status: 'cancelled' })
    return this.status(flowId)
  }

  dispose() {
    for (const id of this.pending.keys()) this.cancel(id)
  }

  private async exchange(params: Record<string, string>, signal?: AbortSignal) {
    const { token_endpoint } = await this.oidc.discover()
    const response = await fetchAuth(token_endpoint, new URLSearchParams({ ...params, resource: this.endpoints.apiBaseURL }), signal)
    const body = await authBody(response)
    if (!response.ok) {
      const upstream = z.object({ error: z.union([z.string(), z.object({ code: z.string() })]) }).safeParse(body).data?.error
      const code = typeof upstream === 'string' ? upstream : upstream?.code
      const details = { status: response.status, requestId: response.headers.get('x-request-id') ?? undefined, upstreamCode: code }
      if (response.status >= 500 || response.status === 408 || response.status === 429 || code === 'temporarily_unavailable' || code === 'server_error') {
        throw failure('temporarily_unavailable', 'ChatGPT token exchange is temporarily unavailable', details)
      }
      if (params.grant_type === 'authorization_code' && code === 'invalid_grant') {
        throw failure('account_ineligible', 'ChatGPT could not authorize this account or workspace. Check eligibility and start a new sign-in.', details)
      }
      throw failure('authorization_required', 'ChatGPT token exchange failed', details)
    }
    const grant = tokens.safeParse(body)
    if (!grant.success) throw failure('protocol_error', 'Malformed ChatGPT token response')
    return grant.data
  }

  async completeFromCallbackUrl(flowId: string, callbackUrl: string) {
    const flow = this.pending.get(flowId)
    if (!flow || flow.exchanging || flow.expiresAt <= Date.now()) throw failure('authorization_required', 'This sign-in attempt is no longer available.')
    const url = URL.parse(callbackUrl)
    if (!url || url.origin + url.pathname !== flow.callbackUrl || url.hash || url.username || url.password) {
      throw failure('authorization_required', 'Unexpected ChatGPT callback URL')
    }
    // An unrelated request must not consume the pending login.
    const query = url.searchParams
    if (query.getAll('state').length !== 1 || query.get('state') !== flow.state) {
      throw failure('authorization_required', 'ChatGPT callback state does not match this sign-in attempt.')
    }
    flow.exchanging = true
    try {
      if (query.has('error')) throw failure('authorization_required', 'ChatGPT authorization was declined or cancelled.')
      const code = query.get('code')
      const clientId = query.get('client_id') ?? flow.account?.clientId
      if (!code?.trim() || query.getAll('code').length !== 1) throw failure('protocol_error', 'Missing or ambiguous ChatGPT authorization code')
      if (!clientId || clientId.trim() !== clientId || clientId === DYNAMIC_CLIENT || query.getAll('client_id').length > 1
        || (flow.account && clientId !== flow.account.clientId)) throw failure('protocol_error', 'Missing or incorrect issued ChatGPT client ID')
      const grant = await this.exchange({
        grant_type: 'authorization_code', client_id: clientId, code, code_verifier: flow.verifier, redirect_uri: flow.callbackUrl,
      }, flow.controller.signal)
      const session = sessionFrom(grant)
      const identity = await this.oidc.validate(session.idToken, clientId, flow.nonce)
      const accountId = await this.store.locked(({ registry, sessions }) => {
        if (flow.controller.signal.aborted || flow.expiresAt <= Date.now()) throw signInRequired()
        const known = registry.accounts.find((item) => item.clientId === clientId)
        if ((flow.account && flow.account.accountId !== known?.accountId) || (known && known.sub !== identity.sub)) throw invalidIdentity()
        const accountId = known?.accountId ?? randomUUID()
        const email = identity.email ?? known?.email ?? ''
        const now = Date.now()
        const account = {
          accountId, clientId, sub: identity.sub, email, label: known?.label ?? `${email || 'ChatGPT'} (${accountId.slice(0, 8)})`,
          createdAt: known?.createdAt ?? now, updatedAt: now,
        }
        if (known) Object.assign(known, account)
        else registry.accounts.push(account)
        sessions[accountId] = session
        registry.activeAccountId = accountId
        return accountId
      })
      this.finish(flowId, { status: 'completed', accountId })
      this.changed(accountId)
      return this.status(flowId)
    } catch (cause) {
      const error = cause instanceof ProviderError ? cause : failure('protocol_error', 'Could not save the ChatGPT sign-in')
      this.finish(flowId, { status: 'failed', errorCode: error.code, message: error.message })
      throw error
    }
  }

  async ensureFreshSession(accountId?: string): Promise<AuthorizedSession> {
    // Resolve the active account and check expiry *inside* the lock. Another process
    // may already have replaced both tokens while we were waiting.
    const result = await this.store.locked(async ({ registry, sessions }) => {
      const account = registry.accounts.find((item) => item.accountId === (accountId || registry.activeAccountId))
      if (!account) throw signInRequired()
      const id = account.accountId
      const current = sessions[id]
      if (!current || current.status === 'reauth_required') throw signInRequired()
      if (current.status === 'account_ineligible') throw failure('account_ineligible', 'This ChatGPT account or workspace is not eligible.')
      if (current.status === 'quota_exhausted' && current.quotaResetAt && current.quotaResetAt > Date.now()) {
        throw failure('quota_exhausted', 'ChatGPT usage limit reached. Check https://chatgpt.com/settings/usage')
      }
      if (current.status === 'plan_usage_disabled' || !current.grantedScopes.includes(DIRECT)) throw planUsageDisabled()
      const now = Date.now()
      if (current.expiresAt > now + 60_000 || (current.expiresAt > now && current.earliestRefreshAt > now)) {
        return { accountId: id, session: current, changed: false }
      }
      try {
        const grant = await this.exchange({ grant_type: 'refresh_token', client_id: account.clientId, refresh_token: current.refreshToken })
        if (grant.id_token && (await this.oidc.validate(grant.id_token, account.clientId)).sub !== account.sub) throw invalidIdentity()
        sessions[id] = sessionFrom(grant, current)
      } catch (error) {
        // Only a terminal rejection invalidates the grant. Roll back every other failure.
        if (!(error instanceof ProviderError) || (error.code !== 'authorization_required' && error.code !== 'account_ineligible')) throw error
        const rejected = signInRequired(error)
        sessions[id] = { ...current, status: 'reauth_required', statusDetail: rejected.message, updatedAt: Date.now() }
        return { accountId: id, session: sessions[id], changed: true, rejected }
      }
      return { accountId: id, session: sessions[id], changed: true }
    })
    if (result.changed) this.changed(result.accountId)
    if (result.rejected) throw result.rejected
    if (result.session.status === 'plan_usage_disabled') throw planUsageDisabled()
    return { accountId: result.accountId, session: result.session }
  }

  async recordFailure({ accountId, session }: AuthorizedSession, error: ProviderError, quotaResetAt?: number) {
    const status = error.code === 'authorization_required' ? 'reauth_required' : error.code
    if (status !== 'reauth_required' && status !== 'account_ineligible' && status !== 'quota_exhausted') return
    const changed = await this.store.locked(({ sessions }) => {
      const saved = sessions[accountId]
      // A late 401 from an old request must not invalidate a new login.
      if (!saved || saved.accessToken !== session.accessToken) return false
      sessions[accountId] = {
        ...saved, status, statusDetail: redactSecrets(error.message), updatedAt: Date.now(),
        quotaResetAt: status === 'quota_exhausted' ? quotaResetAt : undefined,
      }
      return true
    }).catch((cause: unknown) => {
      // A failed status write must never replace a billing hard stop with a transient error.
      this.logger?.warn('Could not update ChatGPT account status.', cause)
      return false
    })
    if (changed) this.changed(accountId)
  }

  async clearQuota({ accountId, session }: AuthorizedSession) {
    if (session.status !== 'quota_exhausted') return
    const changed = await this.store.locked(({ sessions }) => {
      const saved = sessions[accountId]
      if (saved?.updatedAt !== session.updatedAt || saved.accessToken !== session.accessToken) return false
      sessions[accountId] = { ...saved, status: 'active', statusDetail: undefined, quotaResetAt: undefined, updatedAt: Date.now() }
      return true
    }).catch((cause: unknown) => {
      this.logger?.warn('Could not clear the ChatGPT quota status.', cause)
      return false
    })
    if (changed) this.changed(accountId)
  }

  private async revoke(clientId: string, token: string) {
    const { revocation_endpoint } = await this.oidc.discover()
    if (!revocation_endpoint) return false
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleep(100 * 2 ** (attempt - 1))
      const response = await fetchAuth(revocation_endpoint, new URLSearchParams({
        client_id: clientId, token, token_type_hint: 'refresh_token',
      })).catch(() => undefined)
      if (response?.ok) return true
      if (response && response.status < 500 && response.status !== 429) return false
    }
    return false
  }

  async logout(accountId: string) {
    for (const [id, flow] of this.pending) if (flow.account?.accountId === accountId) this.cancel(id)
    const revokedRemote = await this.store.locked(async ({ registry, sessions }) => {
      const account = registry.accounts.find((item) => item.accountId === accountId)
      const session = sessions[accountId]
      if (!account || !session) throw signInRequired()
      const revoked = await this.revoke(account.clientId, session.refreshToken).catch(() => false)
      // Keep the registration for subsequent sign-ins, never the signed-out credentials.
      delete sessions[accountId]
      // Don't silently move providers that follow the active account to a different subscription.
      if (registry.activeAccountId === accountId) delete registry.activeAccountId
      return revoked
    })
    this.changed(accountId)
    return {
      ok: true, revokedRemote,
      ...(!revokedRemote && { warning: 'Signed out locally. Remote revocation was not confirmed. Disconnect the app at https://chatgpt.com/settings/usage' }),
    }
  }
}
