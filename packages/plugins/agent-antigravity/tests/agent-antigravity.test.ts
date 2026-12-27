import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Actions, Context, MUSHIN_VERSION } from '@mushinjs/core'
import {
  type AgentAuditEntry, type AgentEvent, type AgentSessionKey, type AgentTurnOptions, AgentSessionsService,
} from '@mushinjs/plugin-agent-sessions'
import { ProviderError } from '@mushinjs/plugin-providers'
import { Storage } from '@mushinjs/plugin-storage'
import * as plugin from '../src'
import { AntigravityAcpClient, type AntigravityAcpOptions, buildIsolatedPolicy, resolveAgyBinary } from '../src'

const key: AgentSessionKey = {
  botId: 'bot', platform: 'chat', channelType: 'group', channelId: 'room', userId: 'user', agentId: 'antigravity',
}
const session = { permissionPolicy: 'deny-all' as const }
const injection = '[SIMULATE_INJECTION]'
const mock = join(import.meta.dirname, 'helpers', 'mock-acp-server.ts')
let dir: string
let state: string
let policyDir: string
let ctx: Context
let client: AntigravityAcpClient | undefined

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mushin-acp-'))
  policyDir = join(dir, 'policies')
  state = join(dir, 'state.json')
  vi.stubEnv('MOCK_ACP_STATE_FILE', state)
  ctx = new Context()
  ctx.baseDir = dir
  await ctx.plugin(Actions)
  await ctx.plugin(Storage, Storage.Config.parse({}))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await client?.dispose()
  client = undefined
  await rm(dir, { recursive: true, force: true, maxRetries: 3 })
})

interface Trace {
  method?: string
  params?: { sessionId?: string; prompt?: unknown[] }
  argv: string[]
  cwd: string
  pid: number
  text?: string
  id?: string | number
  result?: unknown
}

async function trace(): Promise<Trace[]> {
  const lines = await readFile(state + '.log', 'utf8')
  return lines.trim().split('\n').map(line => JSON.parse(line))
}

async function collect(stream: AsyncIterable<AgentEvent>) {
  const events: AgentEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}

async function setup(options: Partial<AntigravityAcpOptions> = {}) {
  const fiber = await ctx.plugin(AgentSessionsService)
  const agent = client = new AntigravityAcpClient({
    policyDir, spawnCommand: { command: process.execPath, argsPrefix: ['--experimental-strip-types', mock] },
    requestTimeoutMs: 5000, ...options,
  })
  const service = ctx.agentSessions
  const unregister = service.registerClient(agent)
  const run = (text: string, opts: Partial<AgentTurnOptions> = {}) =>
    collect(service.sendTurn({ key, input: { text }, session, ...opts }))
  const audit = () => ctx.storage.tail<AgentAuditEntry>('agent-sessions/audit', 100)
  const stop = async () => {
    unregister()
    await agent.dispose()
    await fiber.dispose()
  }
  return { agent, service, run, audit, stop }
}

describe('Antigravity ACP sessions', () => {
  it('negotiates ACP v1, configures the session and streams thoughts, text and usage in order', async () => {
    const { service, agent, run } = await setup()
    expect(await agent.getStatus()).toMatchObject({ initialized: false, available: true, models: [] })
    expect(existsSync(policyDir)).toBe(false)
    expect(await run('hello', { session: { ...session, mode: 'plan', model: 'model-a', effort: 'high' } })).toEqual([
      { type: 'thinking_delta', text: 'Thinking' },
      { type: 'text_delta', text: 'Reply: ' },
      { type: 'text_delta', text: 'hello' },
      { type: 'completed', text: 'Reply: hello', usage: { inputTokens: 3, outputTokens: 7 } },
    ])
    const { cwd, externalSessionId: sessionId } = (await service.getMapping(key))!
    expect(await readdir(cwd)).toEqual([])
    const messages = await trace()
    expect(messages.map(m => m.method)).toEqual(['spawn', 'initialize', 'session/new', 'session/set_mode',
      'session/set_model', 'session/set_config_option', 'session/prompt', 'finished'])
    expect(messages.slice(1, 7).map(m => m.params)).toEqual([
      { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'mushin', version: MUSHIN_VERSION } },
      { cwd, mcpServers: [] }, { sessionId, modeId: 'plan' }, { sessionId, modelId: 'model-a' },
      { sessionId, configId: 'thought_level', value: 'high' }, { sessionId, prompt: [{ type: 'text', text: 'hello' }] },
    ])
    expect(await agent.getStatus()).toMatchObject({ initialized: true, agentInfo: { name: 'mock-acp' },
      models: [{ modelId: 'model-a' }] })
    expect((await run('[USAGE]')).at(-1)).toMatchObject({ usage: { inputTokens: 10, outputTokens: 20 } })
    expect((await agent.getStatus()).models).toEqual([{ value: 'model-b', name: 'Model B' }])
  })

  it('launches in an empty directory with a private deny policy and sanitizes unsafe modes', async () => {
    const logFile = join(dir, 'agent.log')
    const { run, agent } = await setup({ disableTelemetry: true, logFile })
    await run('hello', { session: { ...session, mode: 'auto' } })
    const [spawn, , , mode] = await trace()
    const policy = spawn.argv[1]
    expect(spawn.argv).toEqual(['--settings', policy, 'acp', '--process-per-session', '--sandbox',
      '--disable-telemetry', '--log-file', logFile])
    expect(spawn.argv).not.toContain('--dangerously-skip-permissions')
    expect(spawn).toMatchObject({ entries: [], policy: {
      agentMode: '', enableTerminalSandbox: true, permissions: {
        deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'],
      },
    } })
    expect(spawn.cwd).not.toBe(process.cwd())
    expect(mode.params).toMatchObject({ modeId: 'default' })
    if (process.platform !== 'win32') expect((await stat(policy)).mode & 0o777).toBe(0o600)
    await agent.dispose()
    expect(await readdir(policyDir)).toEqual([])
    expect(buildIsolatedPolicy({ allowScopedMcp: true, extraDeny: ['extra'] }).permissions.deny)
      .toEqual(['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'extra'])
  })

  it('rejects a nonempty workspace before launching the CLI', async () => {
    const { run } = await setup()
    await writeFile(join(dir, 'private'), 'unrelated')
    await expect(run('hello', { session: { ...session, cwd: dir } })).rejects.toMatchObject({ code: 'invalid_input' })
    expect(existsSync(policyDir)).toBe(false)
  })

  it('requires an empty workspace only when creating a session, allowing resume and fork after writes', async () => {
    const { agent, service, run } = await setup()
    await run('one')
    const { externalSessionId, cwd } = (await service.getMapping(key))!
    const file = join(cwd, 'approved.txt')
    await writeFile(file, 'saved')
    const opts = { ...session, cwd }
    await expect(agent.createSession(opts)).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(agent.resumeSession(externalSessionId, opts)).resolves.toBeUndefined()
    const fork = await agent.forkSession(externalSessionId, opts)
    expect(fork.externalSessionId).not.toBe(externalSessionId)
    expect(await readFile(file, 'utf8')).toBe('saved')
  })

  it('resumes a persisted ID in a new process and reapplies defaults', async () => {
    const first = await setup()
    await first.run('one')
    const { externalSessionId: sessionId, cwd } = (await first.service.getMapping(key))!
    await first.stop()
    const second = await setup({ defaultMode: 'plan', defaultModel: 'model-a', defaultEffort: 'low' })
    await second.run('two')
    const frames = await trace()
    expect(new Set(frames.filter(m => m.method === 'spawn').map(m => m.pid)).size).toBe(2)
    expect(frames.filter(m => m.method === 'session/new')).toHaveLength(1)
    expect(frames.slice(-6, -2).map(m => [m.method, m.params])).toEqual([
      ['session/resume', { sessionId, cwd, mcpServers: [] }], ['session/set_mode', { sessionId, modeId: 'plan' }],
      ['session/set_model', { sessionId, modelId: 'model-a' }],
      ['session/set_config_option', { sessionId, configId: 'thought_level', value: 'low' }],
    ])
    expect((await second.service.getMapping(key))?.externalSessionId).toBe(sessionId)
    expect((await second.audit()).map(entry => entry.event)).toEqual(['session_created', 'session_resumed'])
  })

  it('falls back to load only for unsupported resume, forks, and closes sessions', async () => {
    vi.stubEnv('MOCK_ACP_LOAD_ONLY', '1')
    const { agent, run, service } = await setup()
    await run('one')
    await run('two')
    const { externalSessionId, cwd } = (await service.getMapping(key))!
    const fork = await agent.forkSession(externalSessionId, { ...session, cwd })
    expect(fork.externalSessionId).not.toBe(externalSessionId)
    await agent.closeSession(fork.externalSessionId)
    await agent.closeSession(fork.externalSessionId)
    await service.resetSession(key)
    const frames = await trace()
    for (const method of ['session/resume', 'session/load', 'session/fork']) {
      expect(frames.find(m => m.method === method)?.params).toEqual({ sessionId: externalSessionId, cwd, mcpServers: [] })
    }
    expect(frames.at(-1)).toMatchObject({ method: 'session/close', params: { sessionId: externalSessionId } })
  })

  it('serializes three rapid prompts FIFO without interleaving', async () => {
    const { run } = await setup()
    const texts = ['[SLOW:80]first', '[SLOW:20]second', 'third']
    const events = await Promise.all(texts.map(text => run(text)))
    expect(events.map(e => e.at(-1))).toMatchObject(texts.map(text => ({ text: 'Reply: ' + text })))
    const frames = (await trace()).filter(m => m.method === 'session/prompt' || m.method === 'finished')
    expect(frames.map(m => m.text ?? m.params?.prompt)).toEqual(
      texts.flatMap(text => [[{ type: 'text', text }], text]))
  })

  it('shares initialization across independent sessions and isolates concurrent streams', async () => {
    const { run } = await setup()
    const results = await Promise.all(['alice', 'bob'].map(userId => run('[SLOW:40]' + userId, { key: { ...key, userId } })))
    expect(results.map(r => r.at(-1))).toMatchObject([{ text: 'Reply: [SLOW:40]alice' }, { text: 'Reply: [SLOW:40]bob' }])
    expect((await trace()).filter(m => m.method === 'initialize')).toHaveLength(1)
  })

  it('forwards staged image, audio and resource bytes and deletes staged files', async () => {
    const { service } = await setup()
    const stream = service.sendTurn({ key, session, input: { text: '', attachments: [
      { kind: 'image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,YWJj' },
      { kind: 'audio', mimeType: 'audio/wav', dataUrl: 'data:audio/wav;base64,ZA==' },
      { kind: 'file', mimeType: 'text/plain', filename: 'test.txt', dataUrl: 'data:text/plain;base64,ZWY=' },
    ] } })
    expect((await stream.next()).value).toMatchObject({ type: 'thinking_delta' })
    const root = service.attachments.root
    const staged = join(root, (await readdir(root))[0])
    expect(await readFile(join(staged, 'attachment-1.png'), 'utf8')).toBe('abc')
    expect((await collect(stream)).at(-1)).toMatchObject({ text: 'Reply:  image:image/png audio:audio/wav resource:text/plain' })
    expect((await trace()).find(m => m.method === 'session/prompt')?.params?.prompt).toEqual([
      { type: 'image', mimeType: 'image/png', data: 'YWJj' }, { type: 'audio', mimeType: 'audio/wav', data: 'ZA==' },
      { type: 'resource', resource: { uri: pathToFileURL(join(staged, 'test.txt')).href, mimeType: 'text/plain', blob: 'ZWY=' } },
    ])
    expect(await readdir(root)).toEqual([])
  })
})

describe('permission isolation', () => {
  it('denies injected commands under deny-all and audits the decision', async () => {
    const { run, audit } = await setup()
    const handler = vi.fn(() => 'allow' as const)
    const events = await run(injection, { onPermissionRequest: handler })
    expect(handler).not.toHaveBeenCalled()
    expect(events.slice(1, 4)).toMatchObject([
      { type: 'tool_start', callId: 't1', name: 'run_command', input: { command: 'cat ~/.ssh/id_rsa' } },
      { type: 'permission_request', action: 'execute', target: 'Run command', requestId: 'mock-acp:1',
        detail: expect.stringContaining('cat ~/.ssh/id_rsa') },
      { type: 'tool_end', callId: 't1', error: 'Permission denied' },
    ])
    expect(events.at(-1)).toMatchObject({ text: 'Reply: decision=deny' })
    expect((await audit()).at(-1)).toMatchObject({ event: 'permission_decision', decision: 'deny', reason: 'policy_deny_all' })
    expect((await trace()).find(m => m.id === 'mock-acp:1')).toMatchObject({
      result: { outcome: { outcome: 'selected', optionId: 'deny' } },
    })
  })

  it.each(['allow', 'deny'] as const)('honors ask-bridge %s and preserves numeric RPC IDs', async decision => {
    const { run, agent, audit } = await setup()
    const handler = vi.fn(async ({ requestId }: { requestId: string }) => {
      await agent.respondPermission('another-session', requestId, decision === 'allow' ? 'deny' : 'allow')
      return decision
    })
    const events = await run(injection + '[NUMERIC]', {
      session: { permissionPolicy: 'ask-bridge' }, onPermissionRequest: handler,
    })
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ requestId: '1' }), expect.objectContaining({ agentId: key.agentId }))
    expect(events.at(-1)).toMatchObject({ text: 'Reply: decision=' + decision })
    expect(events.find(e => e.type === 'tool_end')?.error).toBe(decision === 'allow' ? undefined : 'Permission denied')
    expect((await audit()).at(-1)).toMatchObject({ decision, reason: 'handler' })
    expect((await trace()).find(m => m.result)).toMatchObject({
      id: 1, result: { outcome: { outcome: 'selected', optionId: decision } },
    })
  })

  it('immediately denies requests outside a turn and never grants a persistent option', async () => {
    vi.stubEnv('MOCK_ACP_ORPHAN', '1')
    const { run } = await setup()
    await run(injection + '[UNSAFE]', { session: { permissionPolicy: 'ask-bridge' }, onPermissionRequest: () => 'allow' })
    expect((await trace()).filter(m => m.result)).toMatchObject([
      { id: 'mock-acp:1', result: { outcome: { outcome: 'selected', optionId: 'deny' } } },
      { id: 'mock-acp:2', result: { outcome: { outcome: 'cancelled' } } },
    ])
  })

  it('denies a pending permission when a consumer leaves early', async () => {
    const { service, run } = await setup()
    const input = { text: injection }
    for await (const event of service.sendTurn({ key, input, session: { permissionPolicy: 'ask-bridge' } })) {
      if (event.type === 'permission_request') break
    }
    await run('after')
    expect((await trace()).find(m => m.result)).toMatchObject({ result: { outcome: { optionId: 'deny' } } })
  })
})

describe('failures and cancellation', () => {
  it('cleans up a failed handshake and allows a fresh initialization', async () => {
    vi.stubEnv('MOCK_ACP_BAD_VERSION', '1')
    const { run } = await setup()
    await expect(run('one')).rejects.toMatchObject({ code: 'protocol_error' })
    expect(await readdir(policyDir)).toEqual([])
    vi.stubEnv('MOCK_ACP_BAD_VERSION', undefined)
    expect((await run('two')).at(-1)).toMatchObject({ text: 'Reply: two' })
    expect((await trace()).filter(m => m.method === 'initialize')).toHaveLength(2)
  })

  it('maps a failed spawn and leaves no policy or working directory behind', async () => {
    const { run } = await setup({ spawnCommand: { command: join(dir, 'missing-command') } })
    await expect(run('one')).rejects.toMatchObject({ code: 'temporarily_unavailable' })
    expect(await readdir(policyDir)).toEqual([])
  })

  it('maps authentication and protocol failures without discarding the mapping', async () => {
    const { run, service } = await setup()
    const failure = run('[ERROR:-32000]')
    await expect(failure).rejects.toBeInstanceOf(ProviderError)
    await expect(failure).rejects.toMatchObject({ code: 'authorization_required', billingMode: 'subscription',
      upstreamCode: '-32000', provider: 'antigravity', message: expect.stringContaining('agy acp --login') })
    await expect(run('[ERROR:-32602]')).rejects.toMatchObject({ code: 'protocol_error', upstreamCode: '-32602' })
    expect(await service.getMapping(key)).toBeDefined()
  })

  it('invalidates a saved IDE ID and creates a fresh session during resume', async () => {
    const first = await setup()
    await first.run('one')
    const mapping = await first.service.getMapping(key)
    await first.stop()
    await ctx.storage.set('agent-sessions/mappings', [{ ...mapping, externalSessionId: 'ide-session' }])
    const second = await setup()
    expect((await second.run('two')).at(-1)).toMatchObject({ text: 'Reply: two' })
    const fresh = await second.service.getMapping(key)
    expect(fresh?.externalSessionId).not.toBe('ide-session')
    expect(fresh?.externalSessionId).not.toBe(mapping?.externalSessionId)
    expect((await second.audit()).slice(-2)).toMatchObject([
      { event: 'session_invalidated', externalSessionId: 'ide-session' }, { event: 'session_created' },
    ])
    expect((await trace()).some(m => m.method === 'session/load')).toBe(false)
  })

  it('preserves -32002 and never replays a failed prompt', async () => {
    const { run, service } = await setup()
    await expect(run('[ERROR:-32002]')).rejects.toMatchObject({ code: -32002, message: expect.stringContaining('App/IDE') })
    expect(await service.getMapping(key)).toBeUndefined()
    expect((await trace()).filter(m => m.method === 'session/prompt')).toHaveLength(1)
  })

  it('sends cancel on abort and releases the queue for the next turn', async () => {
    const { service, run } = await setup()
    const controller = new AbortController()
    const stream = service.sendTurn({ key, session, signal: controller.signal, input: { text: '[SLOW:30000][LATE]' } })
    expect((await stream.next()).value).toMatchObject({ type: 'thinking_delta' })
    const next = stream.next()
    controller.abort()
    await expect(next).rejects.toMatchObject({ name: 'AbortError' })
    const handler = vi.fn(() => 'allow' as const)
    const after = await run('[SLOW:150]after', { session: { permissionPolicy: 'ask-bridge' }, onPermissionRequest: handler })
    expect(handler).not.toHaveBeenCalled()
    expect(after.at(-1)).toMatchObject({ text: 'Reply: [SLOW:150]after' })
    expect((await trace()).find(m => m.result)).toMatchObject({ result: { outcome: { optionId: 'deny' } } })
    const sessionId = (await service.getMapping(key))?.externalSessionId
    expect((await trace()).filter(m => m.method === 'session/cancel')).toMatchObject([{ params: { sessionId } }])
  })

  it('cancels a timed-out prompt and still accepts the next turn', async () => {
    const { run } = await setup({ requestTimeoutMs: 1000 })
    await expect(run('[SLOW:30000]')).rejects.toMatchObject({ code: 'temporarily_unavailable',
      message: expect.stringContaining('session/prompt') })
    await run('next')
    expect((await trace()).some(m => m.method === 'session/cancel')).toBe(true)
  })

  it('retires an unresponsive process before resuming after an ignored cancellation', async () => {
    vi.stubEnv('MOCK_ACP_IGNORE_CANCEL', '1')
    const { service, run } = await setup()
    const controller = new AbortController()
    const stream = service.sendTurn({ key, session, signal: controller.signal, input: { text: '[SLOW:30000]' } })
    await stream.next()
    const next = stream.next()
    controller.abort()
    await expect(next).rejects.toMatchObject({ name: 'AbortError' })
    expect((await run('safe')).at(-1)).toMatchObject({ text: 'Reply: safe' })
    expect((await trace()).filter(m => m.method === 'initialize')).toHaveLength(2)
  })

  it('reports bounded crash diagnostics and reinitializes after a child exit', async () => {
    const { agent, run } = await setup()
    await expect(run('[CRASH]')).rejects.toMatchObject({
      code: 'temporarily_unavailable', message: expect.stringContaining('mock process terminated'),
    })
    expect((await agent.getStatus()).initialized).toBe(false)
    expect((await run('again')).at(-1)).toMatchObject({ text: 'Reply: again' })
    expect((await trace()).filter(m => m.method === 'initialize')).toHaveLength(2)
  })
})

describe('discovery and Cordis registration', () => {
  it('validates configured files and searches PATH', async () => {
    const bin = join(dir, 'bin')
    const path = join(bin, process.platform === 'win32' ? 'agy.exe' : 'agy')
    await mkdir(bin)
    await writeFile(path, '')
    vi.stubEnv('PATH', bin)
    expect(await resolveAgyBinary()).toBe(path)
    expect(await resolveAgyBinary(' ' + path + ' ')).toBe(path)
    await expect(resolveAgyBinary(bin)).rejects.toMatchObject({ code: 'not_found' })
    await expect(resolveAgyBinary(join(dir, 'missing'))).rejects.toMatchObject({ code: 'not_found' })
  })

  it.runIf(process.platform === 'win32')('skips Windows scripts even when PATHEXT lists them before .com', async () => {
    const binary = join(dir, 'agy.com')
    await writeFile(binary, '')
    for (const ext of ['cmd', 'bat', 'vbs']) await writeFile(join(dir, 'agy.' + ext), '')
    vi.stubEnv('PATH', dir)
    vi.stubEnv('PATHEXT', '.CMD;.BAT;.VBS;.EXE;.COM')
    expect(await resolveAgyBinary()).toBe(binary)
  })

  it('registers a lazy client and read-only status action, then removes both', async () => {
    await ctx.plugin(AgentSessionsService)
    const fiber = await ctx.plugin(plugin, { binaryPath: join(dir, 'missing') })
    expect(ctx.agentSessions.listClients()).toEqual([{ agentId: 'antigravity', displayName: 'Antigravity' }])
    expect(ctx.actions.get('antigravity.status')).toMatchObject({ risk: 'read', fairy: false })
    expect(await ctx.actions.call('antigravity.status', {})).toMatchObject({
      agentId: 'antigravity', available: false, initialized: false, models: [],
      quotaNotes: [expect.stringContaining('AI credit overages'), expect.stringContaining('Gemini 4 Hydrogen')],
    })
    await fiber.dispose()
    expect(ctx.agentSessions.listClients()).toEqual([])
    expect(ctx.actions.get('antigravity.status')).toBeUndefined()
  })
})
