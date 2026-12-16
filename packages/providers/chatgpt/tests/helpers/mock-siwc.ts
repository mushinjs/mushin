import { createHash, createHmac, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { listenLoopback } from '../../src/loopback'

export interface MockFailure {
  status: number
  code: string
  message?: string
  param?: string
  reset_at?: number
}

export type MockEvent = { type: string } & Record<string, unknown>

export interface MockScenario {
  subject: string
  email: string
  algorithm: 'RS256' | 'ES256' | 'none' | 'HS256' | 'mismatch'
  unrelatedJwk?: boolean
  identity: 'valid' | 'tampered' | 'bad_nonce' | 'bad_aud' | 'bad_iss' | 'expired'
  direct: boolean
  expiresIn: number
  earliestRefreshAt?: number
  invalidGrant: boolean
  refreshRejected: boolean
  refreshFailure?: 'unavailable' | 'disconnect' | 'malformed'
  refreshDelay: number
  revokeStatus: number
  models: unknown
  modelError?: MockFailure
  stream: 'completed' | 'incomplete' | 'eof' | 'disconnect' | 'failed' | 'error' | 'malformed'
  responseError?: MockFailure
  /** Return SSE frames or an HTTP failure for a zero-based request index. Omit to use the default stream. */
  responseHandler?: (request: Record<string, unknown>, index: number) => MockEvent[] | MockFailure | undefined
  contentType: boolean
}

function send(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' })
  res.end(JSON.stringify(value))
}

async function body(req: IncomingMessage) {
  let body = ''
  req.setEncoding('utf8')
  for await (const part of req) body += part
  return body
}

function jwtPart(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

/** A real loopback issuer. Change scenario fields between requests to drive a test or browser harness. */
export async function startMockSiwc(overrides: Partial<MockScenario> = {}) {
  const scenario: MockScenario = {
    subject: 'user-1', email: 'first@example.test', algorithm: 'RS256', identity: 'valid',
    direct: true, expiresIn: 3600, invalidGrant: false, refreshRejected: false, refreshDelay: 0, revokeStatus: 200,
    models: { models: [
      { slug: 'chatgpt-first', display_name: 'First', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'ultra' }, { effort: 'high' }] },
      { slug: 'hidden', visibility: 'hide' },
      { slug: 'codex-second', visibility: 'list' },
      { id: 'standard' },
    ] },
    stream: 'completed', contentType: false, ...overrides,
  }
  const keys = {
    RS256: generateKeyPairSync('rsa', { modulusLength: 2048 }),
    ES256: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }),
  }
  const calls = {
    discovery: 0, jwks: 0, authorizations: [] as URLSearchParams[], exchanges: [] as URLSearchParams[],
    refreshes: [] as URLSearchParams[], revocations: [] as URLSearchParams[],
    models: [] as string[], responses: [] as Record<string, unknown>[], authorization: [] as string[],
  }
  const codes = new Map<string, { client: string; request: URLSearchParams }>()
  const refreshTokens = new Map<string, string>()
  const accessTokens = new Set<string>()
  const fixtures = new Map<string, { subject: string; email: string }>()
  let authBaseURL: string
  let apiBaseURL: string

  function identity(client: string, request: URLSearchParams) {
    const { algorithm: alg, identity: mode } = scenario
    const { subject, email } = fixtures.get(client) ?? scenario
    const claims = {
      iss: mode === 'bad_iss' ? 'https://wrong.invalid' : authBaseURL,
      sub: subject, email, aud: mode === 'bad_aud' ? 'wrong' : client,
      exp: Math.floor(Date.now() / 1000) + (mode === 'expired' ? -60 : 3600),
      nonce: mode === 'bad_nonce' ? 'wrong' : request.get('nonce'),
    }
    const kid = alg === 'ES256' ? 'ES256' : 'RS256'
    const input = `${jwtPart({ alg: alg === 'mismatch' ? 'ES256' : alg, kid })}.${jwtPart(claims)}`
    if (alg === 'none') return input + '.'
    if (alg === 'HS256') return input + '.' + createHmac('sha256', 'mock-only').update(input).digest('base64url')
    const signature = sign('sha256', Buffer.from(input), { key: keys[kid].privateKey, dsaEncoding: 'ieee-p1363' })
    if (mode === 'tampered') signature[0] ^= 1
    return `${input}.${signature.toString('base64url')}`
  }

  function issue(client: string, request?: URLSearchParams) {
    const access_token = 'access-' + randomUUID()
    const refresh_token = 'refresh-' + randomUUID()
    accessTokens.add(access_token)
    refreshTokens.set(refresh_token, client)
    return {
      access_token, refresh_token, token_type: 'Bearer',
      expires_in: request ? scenario.expiresIn : 3600,
      earliest_refresh_at: scenario.earliestRefreshAt ?? Math.floor(Date.now() / 1000),
      ...(request && { id_token: identity(client, request) }),
      scope: scenario.direct ? request?.get('scope') : 'openid profile email offline_access resource.invoke',
    }
  }

  async function respond(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, authBaseURL)
    const query = url.searchParams
    res.setHeader('x-request-id', 'mock-request-id')
    if (url.pathname === '/.well-known/openid-configuration') {
      calls.discovery++
      return send(res, 200, {
        issuer: authBaseURL, authorization_endpoint: authBaseURL + '/authorize', token_endpoint: authBaseURL + '/oauth/token',
        revocation_endpoint: authBaseURL + '/oauth/revoke', jwks_uri: authBaseURL + '/jwks',
      })
    }
    if (url.pathname === '/jwks') {
      calls.jwks++
      const jwks = Object.entries(keys).map(([alg, pair]) => ({
        ...pair.publicKey.export({ format: 'jwk' }), kid: alg, alg, use: 'sig',
      }))
      const unrelated = keys.ES256.publicKey.export({ format: 'jwk' })
      return send(res, 200, { keys: scenario.unrelatedJwk ? [unrelated, ...jwks] : jwks })
    }
    if (url.pathname === '/authorize') {
      calls.authorizations.push(query)
      const redirect = query.get('redirect_uri') ?? ''
      if (!/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/.test(redirect)
        || query.get('resource') !== apiBaseURL || query.get('code_challenge_method') !== 'S256') {
        return send(res, 400, { error: 'invalid_request' })
      }
      const callback = new URL(redirect)
      const code = 'code-' + randomUUID()
      const initial = query.get('client_id') === 'dynamic_agent_client'
      const client = initial ? 'oaiapp_' + randomUUID() : query.get('client_id')!
      codes.set(code, { client, request: query })
      callback.searchParams.set('state', query.get('state')!)
      callback.searchParams.set('code', code)
      if (initial) callback.searchParams.set('client_id', client)
      res.writeHead(302, { Location: callback.href, Connection: 'close' }).end()
      return
    }
    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      const params = new URLSearchParams(await body(req))
      const client = params.get('client_id')!
      if (params.get('resource') !== apiBaseURL || !req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) {
        return send(res, 400, { error: 'invalid_request' })
      }
      if (params.get('grant_type') === 'refresh_token') {
        calls.refreshes.push(params)
        const refresh = params.get('refresh_token')!
        if (scenario.refreshRejected || refreshTokens.get(refresh) !== client) return send(res, 400, { error: 'invalid_grant' })
        if (scenario.refreshFailure === 'unavailable') return send(res, 503, { error: 'server_error' })
        if (scenario.refreshFailure === 'disconnect') return res.destroy()
        if (scenario.refreshFailure === 'malformed') return send(res, 200, { expires_in: 'invalid' })
        refreshTokens.delete(refresh)
        await sleep(scenario.refreshDelay)
        return send(res, 200, issue(client))
      }
      calls.exchanges.push(params)
      const code = params.get('code')!
      const value = codes.get(code)
      codes.delete(code)
      if (scenario.invalidGrant || !value || params.get('grant_type') !== 'authorization_code' || value.client !== client
        || value.request.get('redirect_uri') !== params.get('redirect_uri')
        || value.request.get('code_challenge') !== createHash('sha256').update(params.get('code_verifier') ?? '').digest('base64url')) {
        return send(res, 400, { error: 'invalid_grant' })
      }
      return send(res, 200, issue(client, value.request))
    }
    if (req.method === 'POST' && url.pathname === '/oauth/revoke') {
      const params = new URLSearchParams(await body(req))
      calls.revocations.push(params)
      if (scenario.revokeStatus === 200) refreshTokens.delete(params.get('token')!)
      res.writeHead(scenario.revokeStatus, { Connection: 'close' }).end()
      return
    }

    const authorization = req.headers.authorization ?? ''
    if (!accessTokens.has(authorization.replace(/^Bearer /, ''))) return send(res, 401, { error: { code: 'invalid_user' } })
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      calls.models.push(authorization)
      const error = scenario.modelError
      return error ? send(res, error.status, { error }) : send(res, 200, scenario.models)
    }
    if (req.method !== 'POST' || url.pathname !== '/v1/responses') return send(res, 404, {})
    calls.authorization.push(authorization)
    const request: Record<string, unknown> = JSON.parse(await body(req))
    calls.responses.push(request)
    const scripted = scenario.responseHandler?.(request, calls.responses.length - 1)
    if (scripted && !Array.isArray(scripted)) return send(res, scripted.status, { error: scripted })
    const { stream, responseError: error } = scenario
    if (!scripted && error && stream !== 'failed' && stream !== 'error') return send(res, error.status, { error })
    if (scenario.contentType) res.setHeader('Content-Type', 'text/event-stream')
    res.write(': heartbeat\r\n\r\n')
    const frame = (type: string, event: object) => `event: ${type}\r\ndata: ${JSON.stringify({ type, ...event })}\r\n\r\n`
    if (scripted) {
      for (const { type, ...event } of scripted) res.write(frame(type, event))
      return res.end()
    }
    for (const delta of ['Hello ', '世界']) {
      const bytes = Buffer.from(frame('response.output_text.delta', { delta }))
      res.write(bytes.subarray(0, -7))
      res.write(bytes.subarray(-7))
    }
    if (stream === 'disconnect') {
      await sleep(20)
      res.destroy()
      return
    }
    if (stream === 'eof') return res.end()
    if (stream === 'malformed') return res.end('data: {bad json}\n\n')
    if (stream === 'error') return res.end(frame('error', { ...error }))
    if (stream === 'failed') return res.end(frame('response.failed', { response: { error } }))
    const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello 世界' }] }]
    res.end(frame('response.' + stream, { response: { status: stream, output, usage: { input_tokens: 5, output_tokens: 2 } } }))
  }

  const server = createServer((req, res) => {
    respond(req, res).catch(() => res.destroy())
  })
  authBaseURL = `http://127.0.0.1:${await listenLoopback(server)}`
  apiBaseURL = authBaseURL + '/v1'
  return {
    authBaseURL, apiBaseURL, scenario, calls,
    /** Fixture accounts can fetch models, re-authenticate and revoke against the same issuer. */
    register(client: string, subject: string, email: string) {
      fixtures.set(client, { subject, email })
      return issue(client, new URLSearchParams({ nonce: 'fixture' }))
    },
    async callback(authorizeUrl: string) {
      const response = await fetch(authorizeUrl, { redirect: 'manual' })
      const location = response.headers.get('location')
      if (!location) throw new Error('Mock sign-in did not redirect')
      return new URL(location)
    },
    async close() {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
}
