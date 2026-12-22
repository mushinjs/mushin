import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { startInstance, type TestInstance, TOKEN } from './helpers/instance'

let app: TestInstance

beforeEach(async () => {
  app = await startInstance()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await app?.stop()
})

async function post(path: string, body: unknown, status = 200, headers: Record<string, string> = {}) {
  const response = await fetch(app.base + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  })
  expect(response.status, path).toBe(status)
  if (path.startsWith('/mcp/pair/')) expect(response.headers.get('cache-control')).toBe('no-store')
  return await response.json() as any
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
const ping = (token: string, status = 200) =>
  post('/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, status, bearer(token))
const poll = (ticket: string) => post('/mcp/pair/poll', { ticket })
const refresh = (refreshToken: string, status = 200) => post('/mcp/pair/refresh', { refreshToken }, status)

async function request(client = 'Local editor') {
  const device = 'Test laptop'
  const { code, ticket, link, expiresAt } = await post('/mcp/pair/start', { client, device })
  expect(link).toBe(`${app.base}/settings/agents#pair=${code}`)
  const review = await app.call('pairing.review', { code: code.toLowerCase().replace('-', ' ') })
  expect(review).toEqual({ id: expect.any(String), client, device, expiresAt, skills: [] })
  return { code, ticket, expiresAt, id: review.id }
}

async function pair(client: string) {
  const { ticket, id } = await request(client)
  await app.call('pairing.decide', { id, approve: true })
  const grant = await poll(ticket)
  expect(grant).toMatchObject({ id, status: 'approved', accessToken: expect.any(String), refreshToken: expect.any(String) })
  return grant
}

describe('MCP device pairing', () => {
  it('throttles new requests and incorrect codes, then permits review after the cooldown', async () => {
    const { code, id } = await request()
    const body = { client: 'Editor', device: 'Test' }
    for (let i = 1; i < 20; i++) await post('/mcp/pair/start', body)
    await post('/mcp/pair/start', body, 429)
    for (let i = 0; i < 10; i++) {
      await expect(app.call('pairing.review', { code: '0000-0000' })).rejects.toMatchObject({ code: 'not_found' })
    }
    await expect(app.call('pairing.review', { code })).rejects.toMatchObject({ code: 'unavailable' })
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
    expect(await app.call('pairing.review', { code })).toMatchObject({ id })
    await post('/mcp/pair/start', body)
  })

  it('requires an administrator to review and decide, and never grants a declined request', async () => {
    const { code, id, ticket } = await request()
    await post('/api/actions/pairing.review', { code }, 401)
    await post('/api/actions/pairing.decide', { id, approve: true }, 401)
    expect(await poll(ticket)).toEqual({ status: 'pending' })
    await app.call('pairing.decide', { id, approve: false })
    await expect(app.call('pairing.decide', { id, approve: true })).rejects.toMatchObject({ code: 'not_found' })
    expect(await poll(ticket)).toEqual({ status: 'denied' })
    expect(await poll(ticket)).toEqual({ status: 'expired' })
    expect((await app.call('pairing.list')).devices).toEqual([])
  })

  it('expires both unanswered codes and approved grants that were never collected', async () => {
    const pending = await request()
    const approved = await request()
    await app.call('pairing.decide', { id: approved.id, approve: true })
    vi.spyOn(Date, 'now').mockReturnValue(approved.expiresAt + 1)
    await expect(app.call('pairing.decide', { id: pending.id, approve: true })).rejects.toMatchObject({ code: 'not_found' })
    await expect(app.call('pairing.review', { code: pending.code })).rejects.toMatchObject({ code: 'not_found' })
    expect(await poll(approved.ticket)).toEqual({ status: 'expired' })
    expect((await app.call('pairing.list')).devices).toEqual([])
  })

  it('grants only the private ticket once, even when two polls arrive together', async () => {
    const { id, ticket, code } = await request()
    await app.call('pairing.decide', { id, approve: true })
    await expect(app.call('pairing.review', { code })).rejects.toMatchObject({ code: 'not_found' })
    expect(await poll(code)).toEqual({ status: 'expired' })
    const results = await Promise.all([poll(ticket), poll(ticket)])
    expect(results.map(result => result.status).sort()).toEqual(['approved', 'expired'])
    const { accessToken, refreshToken } = results.find(result => result.status === 'approved')
    expect((await ping(accessToken)).result).toEqual({})
    const listed = await app.call('pairing.list')
    expect(listed.devices).toEqual([expect.objectContaining({ id, lastUsedAt: expect.any(Number) })])
    expect(listed.devices[0]).not.toHaveProperty('refreshHash')
    const stored = await app.ctx.storage.get('console/mcp-devices')
    expect(stored).toHaveLength(1)
    const output = JSON.stringify({ listed, stored })
    for (const value of [ticket, code, accessToken, refreshToken, TOKEN]) expect(output).not.toContain(value)
  })

  it('refuses browser origins and forwarded requests on every local bridge endpoint', async () => {
    const headers: Record<string, string>[] = [
      { origin: 'https://unrelated.example' }, { origin: app.base }, { forwarded: 'for=192.0.2.1' },
      { 'x-forwarded-for': '127.0.0.1' }, { 'x-forwarded-host': 'localhost' }, { 'x-real-ip': '127.0.0.1' },
    ]
    for (const header of headers) {
      await post('/mcp/pair/start', { client: 'Editor', device: 'Test' }, 403, header)
      await post('/mcp/pair/poll', { ticket: 'ticket' }, 403, header)
      await post('/mcp/pair/refresh', { refreshToken: 'refresh' }, 403, header)
    }
  })

  it('keeps device credentials out of the management API, dashboard login and WebSocket', async () => {
    const { accessToken, refreshToken, id } = await pair('Editor')
    for (const token of [accessToken, refreshToken]) {
      await post('/api/login', { token }, 401)
      await post('/api/actions/pairing.list', {}, 401, bearer(token))
      await post('/api/actions/pairing.revoke', { id }, 401, bearer(token))
    }
    const socket = new WebSocket(`ws://127.0.0.1:${app.port}/api/ws`)
    try {
      const closed = new Promise<number>((resolve, reject) => {
        socket.once('error', reject)
        socket.once('open', () => socket.send(JSON.stringify({ type: 'auth', token: accessToken })))
        socket.once('message', () => reject(new Error('Device received a dashboard message')))
        socket.once('close', resolve)
      })
      expect(await closed).toBe(4401)
    } finally {
      socket.close()
    }
    await ping(refreshToken, 401)
    await refresh(accessToken, 401)
    expect((await ping(accessToken)).result).toEqual({})
  })

  it('renews an expired access token and restores the same grant after an instance restart', async () => {
    const initial = await pair('Editor')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(initial.expiresAt + 1)
    await ping(initial.accessToken, 401)
    const renewed = await refresh(initial.refreshToken)
    expect(renewed.id).toBe(initial.id)
    expect(renewed.accessToken).not.toBe(initial.accessToken)
    expect((await ping(renewed.accessToken)).result).toEqual({})
    clock.mockRestore()

    const { baseDir } = app
    await app.stop({ keep: true })
    app = await startInstance({ baseDir })
    await ping(renewed.accessToken, 401)
    const restored = await refresh(renewed.refreshToken)
    expect(restored.id).toBe(initial.id)
    expect((await ping(restored.accessToken)).result).toEqual({})
    expect((await app.call('pairing.list')).devices).toHaveLength(1)
  })

  it('revokes every token of one client without affecting other clients or the administrator', async () => {
    const [first, second] = await Promise.all([pair('Editor'), pair('Terminal')])
    const renewed = await refresh(first.refreshToken)
    await app.call('pairing.revoke', { id: first.id })
    await ping(first.accessToken, 401)
    await ping(renewed.accessToken, 401)
    await refresh(renewed.refreshToken, 401)
    expect((await ping(second.accessToken)).result).toEqual({})
    expect((await refresh(second.refreshToken)).id).toBe(second.id)
    expect((await ping(TOKEN)).result).toEqual({})
    expect((await app.call('pairing.list')).devices).toEqual([expect.objectContaining({ id: second.id })])
  })
})
