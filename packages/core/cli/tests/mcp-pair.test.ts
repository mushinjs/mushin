import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runBridge } from '../src/mcp'
import { start } from '../src/start'
import { startInstance, waitFor } from './helpers/instance'

const pair = 'http://127.0.0.1:5160'
const client = 'public-profile-12345'
const ticket = 'private-device-request'
const refreshToken = 'mcp_rt_private-device-key'
const accessToken = 'mcp_at_private-access-token'
const code = 'ABC0-1234'
const link = pair + '/settings/agents#pair=' + code
let dir: string
let credentialDir: string
const closing: (() => Promise<void>)[] = []

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mushin-mcp-pair-'))
  credentialDir = join(dir, 'profiles')
  await writeFile(join(dir, '.env'), 'MUSHIN_ADMIN_TOKEN=do-not-read\nMUSHIN_TEST_MCP_FILE=unexpected')
  vi.stubEnv('MUSHIN_TEST_MCP_FILE', undefined)
  vi.stubEnv('MUSHIN_ADMIN_TOKEN', 'do-not-send')
})

afterEach(async () => {
  await Promise.all(closing.splice(0).map(stop => stop()))
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

function server() {
  const state = {
    status: 'pending', revoked: false, unauthorized: false, failed: false, wrongLink: false,
    starts: 0, refreshes: 0, calls: 0, checks: 0, httpStatus: 0,
  }
  const requests: { url: string; init: RequestInit; body: any }[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(init.body as string) : undefined
    requests.push({ url, init, body })
    if (state.httpStatus && url.startsWith(pair + '/mcp')) return new Response('private-error', { status: state.httpStatus })
    const tokens = { accessToken, refreshToken, expiresAt: Date.now() + 30_000 }
    switch (url) {
      case pair + '/mcp/pair/start':
        state.starts++
        return Response.json({ ticket, code, link: state.wrongLink ? 'https://example.invalid' : link, expiresAt: Date.now() + 60_000, intervalMs: 500 })
      case pair + '/mcp/pair/poll':
        if (body.ticket !== ticket) throw new Error()
        return Response.json({ status: state.status, ...(state.status === 'approved' && tokens) })
      case pair + '/mcp/pair/refresh':
        state.refreshes++
        if (body.refreshToken !== refreshToken || state.revoked) return new Response('Unauthorized', { status: 401 })
        return Response.json(tokens)
      case pair + '/mcp':
        if (body.method === 'tools/call') state.calls++
        if (state.failed) throw new Error('network failure with ' + accessToken)
        if (state.unauthorized || state.revoked) {
          state.unauthorized = false
          return new Response('Unauthorized', { status: 401 })
        }
        return Response.json({ result: body.method === 'tools/list'
          ? { tools: [{ name: 'bots__list' }] }
          : { content: [{ type: 'text', text: 'ok ' + accessToken }] } })
      case pair + '/api/health':
        state.checks++
        return new Response(null, { status: state.failed ? 503 : 200 })
      default: throw new Error('unexpected request')
    }
  })
  return { state, requests }
}

async function bridge(profile = client, origin = pair) {
  const input = new PassThrough()
  const output: any[] = []
  const done = runBridge({ baseDir: dir, input, pair: origin, client: profile, credentialDir, pollInterval: 10,
    write: line => output.push(JSON.parse(line)) })
  const stop = () => { input.end(); return done }
  closing.push(stop)
  let seq = 0
  const rpc = async (method: string, params: unknown = {}) => {
    const id = ++seq
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    return vi.waitFor(() => {
      const message = output.find(item => item.id === id)
      if (!message) throw new Error('no response')
      return message.result
    }, { interval: 5 })
  }
  const tool = (name: string, args: unknown = {}) => rpc('tools/call', { name, arguments: args })
  const list = async () => (await rpc('tools/list')).tools.map((tool: any) => tool.name)
  const changed = () => output.filter(msg => msg.method === 'notifications/tools/list_changed').length
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'Codex' } })
  expect(init.capabilities.tools.listChanged).toBe(true)
  return { output, tool, list, changed, stop }
}

describe('mushin mcp --pair', () => {
  it('reuses one binding after both a same-port server restart and a new stdio process', async () => {
    const app = await startInstance({ baseDir: join(dir, 'instance') })
    let restarted: Awaited<ReturnType<typeof start>> | undefined
    const children: ReturnType<typeof spawn>[] = []
    try {
      const guide = '# Local development\n\nFollow the project rules.\n'
      const path = join(app.baseDir, 'skills', 'local-guide')
      await mkdir(path, { recursive: true })
      await writeFile(join(path, 'SKILL.md'), guide)
      const bot = await app.call('bots.create', {
        name: 'Local device', enabled: false, adapter: { type: 'onebot', config: { mode: 'forward', url: 'ws://127.0.0.1:1' } },
      })
      const { command, args, base } = await app.call('pairing.list')
      const profile = randomUUID()
      const launch = async () => {
        const child = spawn(command, [...args, 'mcp', '--pair', base, '--client', profile], {
          cwd: dir, windowsHide: true, env: { ...process.env, USERPROFILE: dir, HOME: dir },
        })
        children.push(child)
        const answers: any[] = []
        createInterface({ input: child.stdout }).on('line', line => answers.push(JSON.parse(line)))
        const rpc = (id: number, method: string, params: unknown = {}) => {
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
          return waitFor(() => answers.find(msg => msg.id === id)?.result)
        }
        await rpc(1, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'Integration test', version: '1' } })
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
        return { rpc, answers, close: () => child.stdin.end() }
      }
      const first = await launch()
      expect((await first.rpc(2, 'tools/list')).tools.map((item: any) => item.name)).toEqual(['mushin_connect'])
      const result = await first.rpc(3, 'tools/call', { name: 'mushin_connect', arguments: {} })
      const info = JSON.parse(result.content[0].text)
      expect(info.link).toBe(app.base + '/settings/agents#pair=' + info.code)
      const request = await app.call('pairing.review', { code: info.code })
      expect(request.client).toBe('Integration test')
      await app.call('pairing.decide', { id: request.id, approve: true, botIds: [bot.id], skillNames: ['local-guide'] })
      await waitFor(() => first.answers.some(msg => msg.method === 'notifications/tools/list_changed'))
      expect((await first.rpc(4, 'tools/list')).tools.map((item: any) => item.name)).toContain('bots__list')
      await app.stop({ keep: true })
      const query = { name: 'bots__list', arguments: {} }
      expect((await first.rpc(5, 'tools/call', query)).isError).toBe(true)
      restarted = await start({ baseDir: app.baseDir, port: app.port, quiet: true })
      await restarted.started
      const restored = await first.rpc(6, 'tools/call', { name: 'skills__get', arguments: { name: 'local-guide' } })
      expect(restored.content[0].text).toBe(guide)
      expect(first.answers.filter(msg => msg.method === 'notifications/tools/list_changed')).toHaveLength(2)
      first.close()
      const next = await launch()
      const bots = await next.rpc(2, 'tools/call', query)
      expect(JSON.parse(bots.content[0].text)).toMatchObject([{ id: bot.id, name: 'Local device' }])
      expect((await app.call('pairing.list')).devices.map((item: any) => item.id)).toEqual([request.id])
      await app.call('pairing.revoke', { id: request.id })
      expect((await next.rpc(3, 'tools/list')).tools.map((item: any) => item.name)).toEqual(['mushin_connect'])
      expect(JSON.stringify([first.answers, next.answers])).not.toMatch(/mcp_(?:pair|at|rt)_|test-admin-token/)
      next.close()
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill()
      await (restarted ?? app).stop()
    }
  })

  it('rejects incomplete, unsafe, remote or ambiguous configuration instead of starting in admin mode', async () => {
    for (const flags of [
      { pair }, { client }, { pair, client: '../foo' }, { pair, client, port: 80 },
      { pair: 'http://127.0.0.1@remote.invalid', client }, { pair: 'http://example.invalid', client },
      { pair: pair + '/mcp', client }, { pair: pair + '#anything', client },
    ]) {
      await expect(runBridge({ baseDir: dir, input: new PassThrough(), ...flags })).rejects.toThrow(/--pair/)
    }
  })

  it('only exposes connect before approval, refreshes the tool list and restores the correct device on restart', async () => {
    vi.stubEnv('MUSHIN_ADMIN_TOKEN', undefined)
    const { state, requests } = server()
    const first = await bridge()
    expect(await first.list()).toEqual(['mushin_connect'])
    expect((await first.tool('bots__list')).isError).toBe(true)
    expect(requests).toHaveLength(0)
    const [a, b] = await Promise.all([first.tool('mushin_connect'), first.tool('mushin_connect')])
    expect(a).toEqual(b)
    expect(JSON.parse(a.content[0].text)).toMatchObject({ status: 'pending', code, link })
    expect(requests[0].body).toEqual({ client: 'Codex', device: expect.any(String) })
    expect(state.starts).toBe(1)
    state.status = 'approved'
    await vi.waitFor(() => expect(first.changed()).toBe(1))
    expect(await first.list()).toContain('bots__list')
    expect((await first.tool('bots__list')).content[0].text).toContain('ok')
    const files = await readdir(credentialDir)
    expect(files).toHaveLength(1)
    const file = join(credentialDir, files[0])
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ refreshToken })
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
    await first.stop()
    const second = await bridge()
    expect(await second.list()).toContain('bots__list')
    expect(state.refreshes).toBe(1)
    expect(state.starts).toBe(1)
    expect(await (await bridge(client + 'B')).list()).toEqual(['mushin_connect'])
    expect(await (await bridge(client, 'http://127.0.0.1:5170')).list()).toEqual(['mushin_connect'])
    for (const { url, init } of requests) {
      expect(init.redirect).toBe('error')
      const bearer = new Headers(init.headers).get('authorization')
      expect(bearer).toBe(url === pair + '/mcp' ? 'Bearer ' + accessToken : null)
    }
    expect(process.env.MUSHIN_TEST_MCP_FILE).toBeUndefined()
    expect(JSON.stringify([...first.output, ...second.output])).not.toMatch(/private-|mcp_at_|mcp_rt_|do-not-/)
  })

  it.each(['denied', 'expired'])('requires an explicit new request when the previous one was %s', async (status) => {
    const { state } = server()
    state.status = status
    const app = await bridge()
    await app.tool('mushin_connect')
    await vi.waitFor(() => expect(app.changed()).toBe(1))
    expect((await app.tool('mushin_connect')).isError).toBe(true)
    expect(await app.list()).toEqual(['mushin_connect'])
    expect(state.starts).toBe(1)
    expect((await app.tool('mushin_connect')).isError).toBe(false)
    expect(state.starts).toBe(2)
  })

  it('picks up the same profile approved by another workspace without another code', async () => {
    const { state } = server()
    const idle = await bridge()
    expect(await idle.list()).toEqual(['mushin_connect'])
    const active = await bridge()
    state.status = 'approved'
    await active.tool('mushin_connect')
    await vi.waitFor(() => expect(active.changed()).toBe(1))
    expect(await idle.list()).toContain('bots__list')
    expect(state.starts).toBe(1)
    expect(state.refreshes).toBe(1)
  })

  it('does not publish links outside of the local dashboard', async () => {
    server().state.wrongLink = true
    const app = await bridge()
    expect((await app.tool('mushin_connect')).isError).toBe(true)
    expect(JSON.stringify(app.output)).not.toMatch(/example.invalid|private-/)
  })

  it('reports rate limits without retrying a pairing request or exposing the server response', async () => {
    const { state, requests } = server()
    state.httpStatus = 429
    const app = await bridge()
    const reply = await app.tool('mushin_connect')
    expect(reply.isError).toBe(true)
    expect(reply.content[0].text).toMatch(/Too many requests/)
    await sleep(50)
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(app.output)).not.toContain('private-error')
  })

  it('keeps the device while MCP is disabled and does not repeatedly ask clients to list unavailable tools', async () => {
    const { state } = server()
    state.status = 'approved'
    const app = await bridge()
    await app.tool('mushin_connect')
    await vi.waitFor(() => expect(app.changed()).toBe(1))
    state.httpStatus = 404
    expect(await app.list()).toEqual(['mushin_connect'])
    expect((await app.tool('mushin_connect')).content[0].text).toMatch(/disabled/)
    await app.stop()
    const restarted = await bridge()
    expect(await restarted.list()).toEqual(['mushin_connect'])
    await sleep(60)
    expect(restarted.changed()).toBe(0)
    expect(state.checks).toBe(0)
    expect(await readdir(credentialDir)).toHaveLength(1)
    state.httpStatus = 0
    expect((await restarted.tool('mushin_connect')).isError).toBe(false)
    expect(restarted.changed()).toBe(1)
    expect(await restarted.list()).toContain('bots__list')
    expect(state.starts).toBe(1)
  })

  it('stays idle while disconnected and lets the next tools/list recover without an extra notification', async () => {
    const { state, requests } = server()
    state.status = 'approved'
    const app = await bridge()
    await app.tool('mushin_connect')
    await vi.waitFor(() => expect(app.changed()).toBe(1))
    state.httpStatus = 503
    expect(await app.list()).toEqual(['mushin_connect'])
    const count = requests.length
    state.httpStatus = 0
    await sleep(60)
    expect(requests).toHaveLength(count)
    expect(await app.list()).toContain('bots__list')
    expect(app.changed()).toBe(1)
    expect(requests).toHaveLength(count + 1)
    expect(state.starts).toBe(1)
  })

  it('forwards each client request once without adding searches, write verification or idle probes', async () => {
    const { state, requests } = server()
    state.status = 'approved'
    const app = await bridge()
    await app.tool('mushin_connect')
    await vi.waitFor(() => expect(app.changed()).toBe(1))
    const offset = requests.length
    const calls = ['skills__list', 'skills__list', 'bots__stop', 'bots__get']
    for (const name of calls) await app.tool(name, name.startsWith('bots') ? { id: 'example' } : {})
    await sleep(60)
    expect(requests.slice(offset).map(({ body }) => body.params?.name)).toEqual(calls)
  })

  it('renews direct and wrapped skill reads once, without replaying a nested write', async () => {
    const { state } = server()
    state.status = 'approved'
    const app = await bridge()
    await app.tool('mushin_connect')
    await vi.waitFor(() => expect(app.changed()).toBe(1))
    state.unauthorized = true
    expect((await app.tool('skills__list')).isError).toBeFalsy()
    state.unauthorized = true
    expect((await app.tool('call_tool', { name: 'skills.get', input: { name: 'mushin-flows' } })).isError).toBeFalsy()
    state.unauthorized = true
    expect((await app.tool('call_tool', { name: 'call_tool', input: { name: 'bots__stop' } })).isError).toBe(true)
    expect(state.refreshes).toBe(3)
    expect(state.calls).toBe(5)
  })

  it('recovers after a network error, renews on 401 and never retries a write or falls back to the admin token', async () => {
    const { state, requests } = server()
    state.status = 'approved'
    const app = await bridge()
    await app.tool('mushin_connect')
    await vi.waitFor(() => expect(app.changed()).toBe(1))
    state.failed = true
    expect((await app.tool('bots__stop')).isError).toBe(true)
    state.failed = false
    await sleep(60)
    expect(app.changed()).toBe(1)
    expect(state.checks).toBe(0)
    expect(state.calls).toBe(1)
    expect((await app.tool('mushin_connect')).content[0].text).toContain('bots__list')
    expect(app.changed()).toBe(2)
    state.unauthorized = true
    expect((await app.tool('bots__stop')).isError).toBe(true)
    expect(state.calls).toBe(2)
    expect(state.refreshes).toBe(1)
    state.unauthorized = true
    expect(await app.list()).toContain('bots__list')
    expect(state.refreshes).toBe(2)
    state.unauthorized = true
    expect((await app.tool('bots__list')).content[0].text).toContain('ok')
    expect(state.refreshes).toBe(3)
    expect(state.calls).toBe(4)
    state.revoked = true
    expect(await app.list()).toEqual(['mushin_connect'])
    expect((await app.tool('bots__list')).isError).toBe(true)
    expect(state.calls).toBe(4)
    expect(await readdir(credentialDir)).toEqual([])
    expect(JSON.stringify(requests)).not.toContain('do-not-send')
    expect(JSON.stringify(app.output)).not.toMatch(/private-|do-not-/)
  })
})
