import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, parse } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Actions, Context } from '@mushinjs/core'
import { Storage } from '@mushinjs/plugin-storage'
import {
  type AgentAttachment, type AgentAuditEntry, type AgentEvent, type AgentPermissionRequest,
  type AgentSessionClient, type AgentSessionKey, type AgentTurnOptions, AgentSessionsService,
  assertSafeWorkspacePath, AttachmentStore, buildSessionKeyId, isSessionNotFoundError,
  resolveIsolatedWorkspace, SessionQueue,
} from '../src'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mushin-agents-'))
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true, maxRetries: 3 })
})

function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { wait, open }
}

const key: AgentSessionKey = {
  botId: 'bot', platform: 'chat', channelType: 'group', channelId: 'room', userId: 'user', agentId: 'agent',
}
const image: AgentAttachment = { kind: 'image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,YWJj' }
const request: AgentPermissionRequest = {
  type: 'permission_request', requestId: 'r1', action: 'read', target: 'readme.md', detail: 'preview',
}
const completed: AgentEvent = { type: 'completed', text: 'ok' }
const turn: AgentTurnOptions = { key, input: { text: 'hello' }, session: { permissionPolicy: 'ask-bridge' } }

function client(...events: AgentEvent[]) {
  let id = 0
  return {
    agentId: key.agentId,
    createSession: vi.fn<AgentSessionClient['createSession']>(async () => ({ externalSessionId: 'ext-' + ++id })),
    resumeSession: vi.fn<AgentSessionClient['resumeSession']>(async () => {}),
    send: vi.fn<AgentSessionClient['send']>(async function* () {
      yield* events.length ? events : [completed]
    }),
    respondPermission: vi.fn<AgentSessionClient['respondPermission']>(async () => {}),
    cancel: vi.fn<AgentSessionClient['cancel']>(async () => {}),
    closeSession: vi.fn<AgentSessionClient['closeSession']>(async () => {}),
  }
}

async function collect(stream: AsyncIterable<AgentEvent>) {
  const result: AgentEvent[] = []
  for await (const event of stream) result.push(event)
  return result
}

async function context() {
  const ctx = new Context()
  ctx.baseDir = dir
  await ctx.plugin(Actions)
  await ctx.plugin(Storage, Storage.Config.parse({}))
  return ctx
}

async function setup(...events: AgentEvent[]) {
  return setupWithConfig({}, ...events)
}

async function setupWithConfig(config: ConstructorParameters<typeof AgentSessionsService>[1], ...events: AgentEvent[]) {
  const ctx = await context()
  const fiber = await ctx.plugin(AgentSessionsService, config)
  const service = ctx.agentSessions
  const agent = client(...events)
  const dispose = service.registerClient(agent)
  const run = (opts: Partial<AgentTurnOptions> = {}) => collect(service.sendTurn({ ...turn, ...opts }))
  const audit = () => ctx.storage.tail<AgentAuditEntry>('agent-sessions/audit', 100)
  const restart = async () => {
    await fiber.dispose()
    await ctx.plugin(AgentSessionsService)
    return ctx.agentSessions
  }
  return { ctx, service, agent, dispose, run, audit, restart }
}

describe('agent identity and recovery', () => {
  it('hashes all six components in a fixed order without separator collisions', () => {
    const id = buildSessionKeyId(key)
    expect(id).toMatch(/^[a-f0-9]{64}$/)
    expect(buildSessionKeyId(Object.fromEntries(Object.entries(key).reverse()) as AgentSessionKey)).toBe(id)
    for (const field of Object.keys(key)) expect(buildSessionKeyId({ ...key, [field]: 'other' })).not.toBe(id)
    expect(buildSessionKeyId({ ...key, botId: 'a:b', platform: 'c' }))
      .not.toBe(buildSessionKeyId({ ...key, botId: 'a', platform: 'b:c' }))
  })

  it('recognizes missing sessions without classifying other failures as stale', () => {
    for (const error of [{ code: -32002 }, { code: 'session_not_found' }, new Error('Session not found'),
      new Error('RPC error -32002'), new Error('session_not_found')]) {
      expect(isSessionNotFoundError(error)).toBe(true)
    }
    for (const error of [null, {}, new Error('File not found'), { code: -320021 }]) {
      expect(isSessionNotFoundError(error)).toBe(false)
    }
  })

  it('registers and disposes clients and exposes only non-Fairy actions', async () => {
    const { ctx, service, agent, dispose, run } = await setup()
    expect(service.getClient(key.agentId)).toBe(agent)
    expect(() => service.registerClient(agent)).toThrow(/already registered/)
    expect(await ctx.actions.call('agentSessions.clients.list', {})).toEqual([{ agentId: 'agent', displayName: 'agent' }])
    for (const name of ['clients.list', 'list', 'reset']) expect(ctx.actions.get('agentSessions.' + name)?.fairy).toBe(false)
    await expect(ctx.actions.call('agentSessions.reset', { key: {} })).rejects.toMatchObject({ code: 'invalid_input' })
    dispose()
    expect(service.listClients()).toEqual([])
    await expect(run()).rejects.toMatchObject({ code: 'not_found' })
    service.registerClient({ ...agent, displayName: 'Test agent' })
    expect(service.listClients()[0].displayName).toBe('Test agent')
  })

  it('reloads the saved mapping from the same storage, without persisting the identity token', async () => {
    const { ctx, service, agent, run, audit, restart } = await setup()
    const session = { ...turn.session, model: 'm', mode: 'plan' as const, effort: 'high', mcpIdentityToken: 'secret-token' }
    await run({ session })
    const record = await service.getMapping(key)
    expect(record).toMatchObject({ key, externalSessionId: 'ext-1', model: 'm', mode: 'plan', effort: 'high', status: 'active' })
    expect((await stat(record!.cwd)).isDirectory()).toBe(true)
    expect(agent.createSession).toHaveBeenCalledWith({ ...session, cwd: record!.cwd })
    expect(JSON.stringify(await ctx.storage.get('agent-sessions/mappings'))).not.toContain('secret-token')
    const restarted = await restart()
    restarted.registerClient(agent)
    expect(await restarted.getMapping(key)).toEqual(record)
    await collect(restarted.sendTurn({ ...turn, session }))
    expect(agent.resumeSession).toHaveBeenCalledWith('ext-1', { ...session, cwd: record!.cwd })
    expect(agent.createSession).toHaveBeenCalledTimes(1)
    expect((await audit()).map(entry => entry.event)).toEqual(['session_created', 'session_resumed'])
  })

  it('preserves concurrent changes across keys and filters saved mappings', async () => {
    const { ctx, service, run, restart } = await setup()
    const keys = Array.from({ length: 6 }, (_, i) => ({ ...key, botId: String(i) }))
    await Promise.all(keys.map(key => run({ key })))
    const saved = await service.listMappings()
    expect(saved).toHaveLength(keys.length)
    expect(new Set(saved.map(record => record.cwd)).size).toBe(keys.length)
    saved[0].key.botId = 'mutated'
    expect(await service.listMappings({ botId: 'mutated' })).toEqual([])
    expect(await ctx.actions.call('agentSessions.list', { botId: '2', agentId: 'agent' }))
      .toEqual([expect.objectContaining({ key: keys[2] })])
    expect(await service.listMappings({ agentId: 'other' })).toEqual([])
    const before = await service.listMappings()
    expect(await (await restart()).listMappings()).toEqual(before)
  })

  it('resets despite close failure, and invalidation forgets without closing', async () => {
    const { ctx, service, agent, run, audit, restart } = await setup()
    await run()
    agent.closeSession.mockRejectedValueOnce(new Error('offline'))
    expect(await ctx.actions.call('agentSessions.reset', { key })).toBe(true)
    expect(agent.closeSession).toHaveBeenCalledWith('ext-1')
    expect(await service.resetSession(key)).toBe(false)
    await run()
    expect(await service.invalidateSession(key, 'expired')).toBe(true)
    expect(await service.invalidateSession(key)).toBe(false)
    expect(agent.closeSession).toHaveBeenCalledTimes(1)
    expect(await (await restart()).listMappings()).toEqual([])
    expect(await audit()).toMatchObject([
      { event: 'session_created' }, { event: 'session_reset', externalSessionId: 'ext-1' },
      { event: 'session_created' }, { event: 'session_invalidated', reason: 'expired' },
    ])
  })

  it('recreates only missing sessions on resume, leaving other failures untouched', async () => {
    const { service, agent, run, audit } = await setup()
    await run()
    agent.resumeSession.mockRejectedValueOnce(new Error('disconnected')).mockRejectedValueOnce({ code: -32002 })
    await expect(run()).rejects.toThrow('disconnected')
    expect((await service.getMapping(key))?.externalSessionId).toBe('ext-1')
    await run()
    expect(agent.createSession).toHaveBeenCalledTimes(2)
    expect((await service.getMapping(key))?.externalSessionId).toBe('ext-2')
    expect((await audit())[1]).toMatchObject({ event: 'session_invalidated', reason: 'session_not_found' })
  })

  it('invalidates a silent missing-session failure without replaying a send, and keeps a partial session', async () => {
    const { service, agent, run } = await setup()
    agent.send.mockImplementationOnce(() => { throw new Error('Session not found') })
    await expect(run()).rejects.toThrow('Session not found')
    expect(agent.send).toHaveBeenCalledTimes(1)
    expect(await service.getMapping(key)).toBeUndefined()
    agent.send.mockImplementationOnce(async function* () {
      yield { type: 'text_delta', text: 'partial' }
      throw new Error('Session not found')
    })
    await expect(run()).rejects.toThrow('Session not found')
    expect((await service.getMapping(key))?.externalSessionId).toBe('ext-2')
  })
})

describe('idle sessions', () => {
  it('does not close a sleeping session again when acquisition is aborted', async () => {
    const { agent, run } = await setupWithConfig({ idleTimeoutMs: 10 })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await run()
    await vi.advanceTimersByTimeAsync(10)
    expect(agent.closeSession).toHaveBeenCalledOnce()
    await expect(run({ signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(10)
    expect(agent.closeSession).toHaveBeenCalledOnce()
  })

  it('disables the global cap and idle timer when configured with zero', async () => {
    const { service, agent } = await setupWithConfig({ defaultMaxConcurrentTurns: 0, idleTimeoutMs: 0 })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const streams = Array.from({ length: 5 }, (_, i) =>
      service.sendTurn({ ...turn, key: { ...key, userId: String(i) } }))
    await Promise.all(streams.map(stream => stream.next()))
    expect(agent.send).toHaveBeenCalledTimes(5)
    await Promise.all(streams.map(stream => stream.next()))
    expect(vi.getTimerCount()).toBe(0)
    expect(agent.closeSession).not.toHaveBeenCalled()
  })

  it('closes an idle session without forgetting it and waits for close before resuming', async () => {
    const { ctx, service, agent, run } = await setupWithConfig({ idleTimeoutMs: 100 })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const closing = gate()
    agent.closeSession.mockImplementationOnce(() => closing.wait)
    await run()
    const record = await service.getMapping(key)
    await vi.advanceTimersByTimeAsync(99)
    expect(agent.closeSession).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(agent.closeSession).toHaveBeenCalledExactlyOnceWith('ext-1')
    expect(await service.getMapping(key)).toEqual(record)
    expect(await ctx.storage.get('agent-sessions/mappings')).toEqual([record])
    const queued = vi.fn()
    const next = run({ onQueued: queued })
    expect(queued).toHaveBeenCalledWith(1)
    expect(agent.resumeSession).not.toHaveBeenCalled()
    closing.open()
    expect(await next).toEqual([completed])
    expect(agent.resumeSession).toHaveBeenCalledExactlyOnceWith('ext-1', expect.objectContaining({ cwd: record!.cwd }))
    expect(agent.createSession).toHaveBeenCalledTimes(1)
  })

  it('does not sleep during a turn or after reset, invalidation or disposal', async () => {
    const { service, agent, run, restart } = await setupWithConfig({ idleTimeoutMs: 10 })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await run()
    const stream = service.sendTurn(turn)
    await stream.next()
    await vi.advanceTimersByTimeAsync(20)
    expect(agent.closeSession).not.toHaveBeenCalled()
    await stream.next()
    await service.resetSession(key)
    await run()
    await service.invalidateSession(key)
    await run()
    await restart()
    expect(vi.getTimerCount()).toBe(0)
    expect(agent.closeSession).toHaveBeenCalledExactlyOnceWith('ext-1')
  })
})

describe('session queue and streaming', () => {
  it('limits turns across four users to two active streams', async () => {
    const { agent, run } = await setupWithConfig({ defaultMaxConcurrentTurns: 2, idleTimeoutMs: 0 })
    const firstPair = gate()
    const hold = gate()
    let running = 0
    let peak = 0
    agent.send.mockImplementation(async function* () {
      peak = Math.max(peak, ++running)
      if (running === 2) firstPair.open()
      yield { type: 'text_delta', text: 'ok' }
      await hold.wait
      running--
      yield completed
    })
    const queued = vi.fn()
    const turns = ['1', '2', '3', '4'].map(userId => run({ key: { ...key, userId }, onQueued: queued }))
    await firstPair.wait
    expect(queued.mock.calls).toEqual([[1], [2]])
    hold.open()
    for (const events of await Promise.all(turns)) expect(events.at(-1)).toEqual(completed)
    expect(peak).toBe(2)
    expect(running).toBe(0)
    expect(agent.send).toHaveBeenCalledTimes(4)
  })

  it('rejects an expired turn before it joins the global queue', async () => {
    const queue = new SessionQueue(1)
    const release = await queue.acquire('a')
    const onQueued = vi.fn()
    const expired = queue.acquire('b', { queueTimeoutMs: 0, onQueued })
    release()
    await expect(expired).rejects.toMatchObject({
      code: 'queue_timeout', message: 'Timed out waiting for an available turn slot',
    })
    expect(onQueued).not.toHaveBeenCalled()
    expect(queue.isBusy('b')).toBe(false)
  })

  it('shares the timeout across both queues and removes cancelled global waiters in FIFO order', async () => {
    vi.useFakeTimers()
    const queue = new SessionQueue(1)
    const release = await queue.acquire('a')
    const order: string[] = []
    const task = (name: string) => async () => order.push(name)
    const hold = gate()
    const first = queue.enqueue('b', () => hold.wait)
    const timeout = queue.enqueue('a', task('expired'), { queueTimeoutMs: 10 })
    const abort = new AbortController()
    const cancelled = queue.enqueue('c', task('cancelled'), { signal: abort.signal })
    const second = queue.enqueue('d', task('d'))
    abort.abort()
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(6)
    release()
    const timedOut = expect(timeout).rejects.toMatchObject({
      code: 'queue_timeout', message: 'Timed out waiting for an available turn slot',
    })
    await vi.advanceTimersByTimeAsync(4)
    await timedOut
    const third = queue.enqueue('c', task('c'))
    const fourth = queue.enqueue('a', task('a'))
    hold.open()
    await Promise.all([first, second, third, fourth])
    expect(order).toEqual(['d', 'c', 'a'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('limits waiters, removes aborted and timed out turns, and frees their positions', async () => {
    vi.useFakeTimers()
    const queue = new SessionQueue()
    const hold = gate()
    const abort = new AbortController()
    const skipped = vi.fn(async () => {})
    const onQueued = vi.fn()
    const active = queue.enqueue('a', () => hold.wait)
    const first = queue.enqueue('a', skipped, { signal: abort.signal, onQueued })
    const second = queue.enqueue('a', skipped, { queueTimeoutMs: 10, onQueued })
    await expect(queue.enqueue('a', skipped, { maxQueue: 2 })).rejects.toMatchObject({ code: 'queue_full' })
    abort.abort('stopped')
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    const timedOut = expect(second).rejects.toMatchObject({
      code: 'queue_timeout', message: 'Timed out waiting for this session',
    })
    await vi.advanceTimersByTimeAsync(10)
    await timedOut
    const third = queue.enqueue('a', async () => 3, { maxQueue: 1, onQueued })
    expect(onQueued.mock.calls).toEqual([[1], [2], [1]])
    expect(await queue.enqueue('b', async () => 'independent')).toBe('independent')
    hold.open()
    await active
    expect(await third).toBe(3)
    await expect(queue.enqueue('a', skipped, { signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(skipped).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('forwards an active abort and recovers after failed tasks and callbacks', async () => {
    const queue = new SessionQueue()
    const abort = new AbortController()
    const started = gate()
    const active = queue.enqueue('a', async signal => {
      started.open()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      signal.throwIfAborted()
    }, { signal: abort.signal })
    await started.wait
    await expect(queue.enqueue('a', async () => {}, { onQueued() { throw new Error('callback failed') } }))
      .rejects.toThrow('callback failed')
    const following = queue.enqueue('a', async () => 42, { maxQueue: 1 })
    abort.abort()
    await expect(active).rejects.toMatchObject({ name: 'AbortError' })
    expect(await following).toBe(42)
    expect(await queue.enqueue('a', async () => 'free', { maxQueue: 0 })).toBe('free')
  })

  it('runs three concurrent turns in arrival order and holds the slot across yields', async () => {
    const { agent, run } = await setup()
    const log: string[] = []
    const onQueued = vi.fn()
    agent.send.mockImplementation(async function* (_, { text }) {
      log.push(text + ' start')
      yield { type: 'text_delta', text }
      yield completed
      log.push(text + ' end')
    })
    await Promise.all(['1', '2', '3'].map(text => run({ input: { text }, onQueued })))
    expect(log).toEqual(['1 start', '1 end', '2 start', '2 end', '3 start', '3 end'])
    expect(onQueued.mock.calls).toEqual([[1], [2]])
    expect(agent.createSession).toHaveBeenCalledTimes(1)
    expect(agent.resumeSession).toHaveBeenCalledTimes(2)
  })

  it('cancels on early break, removes the staged file, and lets the next turn run', async () => {
    const { service, agent, run } = await setup({ type: 'thinking_delta', text: 'hmm' }, completed)
    agent.cancel.mockImplementationOnce(() => { throw new Error('client disconnected') })
    let path = ''
    let following: Promise<AgentEvent[]> | undefined
    for await (const event of service.sendTurn({ ...turn, input: { text: 'test', attachments: [image] } })) {
      expect(event.type).toBe('thinking_delta')
      path = agent.send.mock.calls[0][1].attachments![0].path!
      expect(await readFile(path, 'utf8')).toBe('abc')
      following = run()
      await expect(run({ queue: { maxQueue: 1 } })).rejects.toMatchObject({ code: 'queue_full' })
      expect(agent.send).toHaveBeenCalledTimes(1)
      break
    }
    expect(existsSync(dirname(path))).toBe(false)
    expect(agent.cancel).toHaveBeenCalledExactlyOnceWith('ext-1')
    expect(agent.send.mock.calls[0][2]?.aborted).toBe(true)
    expect(await following).toHaveLength(2)
  })

  it('releases a paused iterator on abort even when the consumer never requests another event', async () => {
    const { agent, service, run } = await setup(request, completed)
    const abort = new AbortController()
    const stream = service.sendTurn({ ...turn, signal: abort.signal, input: { text: '', attachments: [image] } })
    expect((await stream.next()).value).toEqual(request)
    const next = run({ queue: { queueTimeoutMs: 500 } })
    abort.abort()
    expect(await next).toEqual([request, completed])
    expect(agent.cancel).toHaveBeenCalledExactlyOnceWith('ext-1')
    expect(agent.respondPermission.mock.calls[0]).toEqual(['ext-1', 'r1', 'deny'])
    expect(await readdir(service.attachments.root)).toEqual([])
  })

  it('cancels only the active send and skips queued work when both callers abort', async () => {
    const { agent, run } = await setup()
    const active = new AbortController()
    const waiting = new AbortController()
    const started = gate()
    agent.send.mockImplementationOnce(async function* (_, __, signal) {
      started.open()
      await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }))
      yield completed
    })
    const first = run({ signal: active.signal })
    await started.wait
    const second = run({ signal: waiting.signal })
    waiting.abort()
    await expect(second).rejects.toMatchObject({ name: 'AbortError' })
    expect(agent.cancel).not.toHaveBeenCalled()
    active.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    expect(agent.cancel).toHaveBeenCalledExactlyOnceWith('ext-1')
    expect(agent.send).toHaveBeenCalledTimes(1)
    expect(await run()).toEqual([completed])
  })
})

describe('permission bridge', () => {
  it('streams every event in order, shows requests before asking and logs the handler decision', async () => {
    const events: AgentEvent[] = [
      { type: 'thinking_delta', text: 'hmm' }, { type: 'tool_start', name: 'read', callId: '1' }, request,
      { type: 'tool_end', callId: '1', output: 'ok' }, { type: 'text_delta', text: 'ok' },
      { type: 'error', code: 'warning', message: 'warning' }, completed,
    ]
    const { service, agent, audit } = await setup(...events)
    const handler = vi.fn(() => 'allow' as const)
    const result = []
    for await (const event of service.sendTurn({ ...turn, onPermissionRequest: handler })) {
      if (event.type === 'permission_request') expect(handler).not.toHaveBeenCalled()
      result.push(event)
    }
    expect(result).toEqual(events)
    expect(handler).toHaveBeenCalledWith(request, { keyId: buildSessionKeyId(key), agentId: 'agent', externalSessionId: 'ext-1' })
    expect(agent.respondPermission).toHaveBeenCalledExactlyOnceWith('ext-1', 'r1', 'allow')
    expect((await audit()).at(-1)).toMatchObject({
      event: 'permission_decision', decision: 'allow', action: 'read', target: 'readme.md', detail: 'preview',
    })
  })

  it('denies without interaction, on policy denial, and when handlers throw or reject', async () => {
    const { agent, run, audit } = await setup(request, completed)
    const handler = vi.fn(() => 'allow' as const)
    await run({ session: { permissionPolicy: 'deny-all' }, onPermissionRequest: handler })
    expect(handler).not.toHaveBeenCalled()
    await run()
    await run({ onPermissionRequest() { throw new Error('failed') } })
    await run({ onPermissionRequest: async () => { throw new Error('failed') } })
    await run({ session: { permissionPolicy: 'allow-scoped-mcp' }, onPermissionRequest: handler })
    expect(agent.respondPermission.mock.calls.map(call => call[2])).toEqual(['deny', 'deny', 'deny', 'deny', 'allow'])
    expect((await audit()).filter(entry => entry.event === 'permission_decision').map(entry => entry.reason))
      .toEqual(['policy_deny_all', 'no_interactive_handler', 'handler_error', 'handler_error', 'handler'])
  })

  it('denies a timed out request and ignores a late approval', async () => {
    const { agent, run, audit } = await setup(request, completed)
    const started = gate()
    const answer = gate()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const result = run({
      queue: { permissionTimeoutMs: 100 },
      onPermissionRequest: async () => { started.open(); await answer.wait; return 'allow' as const },
    })
    await started.wait
    await vi.advanceTimersByTimeAsync(100)
    answer.open()
    expect(await result).toEqual([request, completed])
    expect(agent.respondPermission).toHaveBeenCalledExactlyOnceWith('ext-1', 'r1', 'deny')
    expect((await audit()).at(-1)).toMatchObject({ decision: 'deny', reason: 'timeout' })
  })

  it('never sends an approval if audit logging fails or the turn aborts during logging', async () => {
    const { agent, service } = await setup(request, completed)
    const abort = new AbortController()
    const open = () => service.sendTurn({ ...turn, signal: abort.signal, onPermissionRequest: () => 'allow' })
    const first = open()
    expect((await first.next()).value).toEqual(request)
    const append = vi.spyOn(Storage.prototype, 'append')
    try {
      append.mockRejectedValueOnce(new Error('audit unavailable'))
      await expect(first.next()).rejects.toThrow('audit unavailable')
      const second = open()
      expect((await second.next()).value).toEqual(request)
      append.mockImplementationOnce(async () => { abort.abort() })
      await expect(second.next()).rejects.toMatchObject({ name: 'AbortError' })
      expect(agent.respondPermission.mock.calls).toEqual([['ext-1', 'r1', 'deny'], ['ext-1', 'r1', 'deny']])
    } finally {
      append.mockRestore()
    }
  })

  it('denies a pending request on abort or iterator return', async () => {
    const { service, agent, run, audit } = await setup(request, completed)
    const abort = new AbortController()
    const started = gate()
    const result = run({
      signal: abort.signal,
      onPermissionRequest: () => { started.open(); return new Promise(() => {}) },
    })
    await started.wait
    abort.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    const stream = service.sendTurn(turn)
    expect((await stream.next()).value).toEqual(request)
    await stream.return(undefined)
    expect(agent.respondPermission.mock.calls).toEqual([['ext-1', 'r1', 'deny'], ['ext-1', 'r1', 'deny']])
    expect((await audit()).at(-1)).toMatchObject({ decision: 'deny', reason: 'aborted' })
  })
})

describe('isolated workspaces', () => {
  it('reuses scopes, avoids collisions, and rejects traversal and redirects', async () => {
    const root = join(dir, 'workspaces')
    const first = await resolveIsolatedWorkspace(root, 'chat/room #1')
    expect(dirname(first)).toBe(root)
    expect(basename(first)).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(await resolveIsolatedWorkspace(root, 'chat/room #1')).toBe(first)
    expect(await resolveIsolatedWorkspace(root, 'chat_room__1')).not.toBe(first)
    for (const scope of ['', ' ', '..', '../escape', 'foo\\..\\other', dir]) {
      await expect(resolveIsolatedWorkspace(root, scope)).rejects.toMatchObject({ code: 'invalid_input' })
    }
    const other = join(dir, 'outside')
    await mkdir(other)
    await rm(first, { recursive: true })
    await symlink(other, first, 'junction')
    await expect(resolveIsolatedWorkspace(root, 'chat/room #1')).rejects.toMatchObject({ code: 'invalid_input' })
    expect(() => assertSafeWorkspacePath(first, [other])).toThrow()
  })

  it('blocks forbidden directories and their parents before creation or resume', async () => {
    const { run, agent } = await setup()
    const custom = (cwd: string) => run({ session: { ...turn.session, cwd } })
    const forbidden = join(dir, 'private', 'repo')
    expect(() => assertSafeWorkspacePath(dirname(forbidden), [forbidden])).toThrow()
    for (const path of ['', '  ', process.cwd(), dir, homedir(), dirname(homedir()), parse(dir).root, '../escape']) {
      await expect(custom(path)).rejects.toMatchObject({ code: 'invalid_input' })
    }
    expect(agent.createSession).not.toHaveBeenCalled()
    const safe = join(dir, 'safe')
    await mkdir(safe)
    await custom(safe)
    expect(agent.createSession).toHaveBeenCalledWith(expect.objectContaining({ cwd: safe }))
    await expect(custom(process.cwd())).rejects.toMatchObject({ code: 'invalid_input' })
    expect(agent.resumeSession).not.toHaveBeenCalled()
  })

  it('honors a shared workspace scope without merging session identities', async () => {
    const { run, service } = await setup()
    const session = { ...turn.session, workspaceScopeId: 'project' }
    await run({ session })
    await run({ session, key: { ...key, userId: 'other' } })
    const [one, two] = await service.listMappings()
    expect(one.cwd).toBe(two.cwd)
    expect(one.keyId).not.toBe(two.keyId)
  })
})

describe('attachment lifecycle', () => {
  it('stages safe and distinct paths and never removes a caller-owned file', async () => {
    const store = new AttachmentStore(join(dir, 'attachments'))
    const path = join(dir, 'owned.txt')
    await writeFile(path, 'mine')
    const named = { ...image, filename: '../../folder\\a.png' }
    const local: AgentAttachment = { kind: 'file', mimeType: 'text/plain', path }
    const { staged, cleanup } = await store.stage('turn', [image, named, named, local])
    expect(staged[0].path).toMatch(/\.png$/)
    expect(staged[3]).toEqual(local)
    expect(staged[3]).not.toBe(local)
    expect(new Set(staged.map(item => item.path)).size).toBe(4)
    for (const item of staged.slice(0, 3)) {
      expect(dirname(item.path!)).toBe(join(store.root, 'turn'))
      expect(item.filename).not.toMatch(/\.\.|[/\\]/)
      expect(await readFile(item.path!, 'utf8')).toBe('abc')
      expect(item.dataUrl).toBeUndefined()
    }
    expect(image.path).toBeUndefined()
    await cleanup()
    await cleanup()
    expect(await readdir(store.root)).toEqual([])
    expect(await readFile(path, 'utf8')).toBe('mine')
  })

  it('cleans partial writes on invalid inputs and does not take ownership of existing directories', async () => {
    const store = new AttachmentStore(join(dir, 'attachments'))
    for (const bad of [
      { dataUrl: undefined }, { dataUrl: 'data:image/png;base64,???' }, { dataUrl: 'data:image/png;base64,A' },
      { dataUrl: 'data:text/plain;base64,YQ==' }, { path: dir }, { path: join(dir, 'missing') },
    ]) {
      await expect(store.stage('bad', [image, { ...image, ...bad }])).rejects.toMatchObject({ code: 'invalid_input' })
      expect(await readdir(store.root)).toEqual([])
    }
    await expect(store.stage('../outside', [image])).rejects.toMatchObject({ code: 'invalid_input' })
    const existing = join(store.root, 'reserved')
    await mkdir(existing)
    await expect(store.stage('reserved', [image])).rejects.toMatchObject({ code: 'EEXIST' })
    expect(existsSync(existing)).toBe(true)
  })

  it('sweeps only expired orphan directories and also sweeps at startup', async () => {
    const ctx = await context()
    const store = new AttachmentStore(join(ctx.storage.dirs.cache, 'agent-sessions', 'attachments'))
    expect(await store.sweepExpired()).toBe(0)
    const { cleanup } = await store.stage('active', [image])
    const old = join(store.root, 'old')
    await mkdir(old)
    await mkdir(join(store.root, 'recent'))
    await writeFile(join(store.root, 'note'), 'keep')
    await utimes(old, 1, 1)
    await utimes(join(store.root, 'active'), 1, 1)
    expect(await store.sweepExpired()).toBe(1)
    expect(existsSync(old)).toBe(false)
    expect(existsSync(join(store.root, 'active'))).toBe(true)
    await cleanup()
    await mkdir(old)
    await utimes(old, 1, 1)
    await ctx.plugin(AgentSessionsService)
    expect((await readdir(store.root)).sort()).toEqual(['note', 'recent'])
  })

  it('removes staged files after normal completion and after create, resume or send failures', async () => {
    const { run, agent, service } = await setup()
    const send = () => run({ input: { text: 'hello', attachments: [image] } })
    agent.createSession.mockRejectedValueOnce(new Error('create failed'))
    await expect(send()).rejects.toThrow('create failed')
    await send()
    agent.resumeSession.mockRejectedValueOnce(new Error('resume failed'))
    await expect(send()).rejects.toThrow('resume failed')
    agent.send.mockImplementationOnce(() => { throw new Error('send failed') })
    await expect(send()).rejects.toThrow('send failed')
    expect(await readdir(service.attachments.root)).toEqual([])
  })
})
