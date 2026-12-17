import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Context, MushinError, Service, z } from '@mushinjs/core'
import type {} from '@mushinjs/plugin-storage'
import { AttachmentStore } from './attachments'
import { agentChatNode, agentResetNode } from './nodes'
import { SessionQueue } from './queue'
import {
  type AgentAuditEntry, type AgentEvent, type AgentMessageInput, type AgentPermissionDecision,
  type AgentPermissionRequest, type AgentSessionClient, type AgentSessionKey, type AgentSessionOptions,
  type AgentSessionRecord, type AgentTurnOptions, isSessionNotFoundError,
} from './types'
import { assertSafeWorkspacePath, resolveIsolatedWorkspace } from './workspace'

export * from './attachments'
export * from './queue'
export * from './types'
export * from './workspace'

declare module '@mushinjs/core' {
  interface Context {
    agentSessions: AgentSessionsService
  }
}

const mappingsKey = 'agent-sessions/mappings'
const timeout = z.number().int().min(0).max(2_147_483_647)
export const Config = z.object({
  defaultMaxConcurrentTurns: z.number().int().nonnegative().default(4),
  idleTimeoutMs: timeout.default(900_000),
  defaultMaxQueue: z.number().int().nonnegative().default(5),
  defaultQueueTimeoutMs: timeout.default(120_000),
  defaultPermissionTimeoutMs: timeout.default(60_000),
  attachmentTtlMs: z.number().int().nonnegative().default(1_800_000),
}).prefault({})

const keySchema = z.object({
  botId: z.string(), platform: z.string(), channelType: z.string(),
  channelId: z.string(), userId: z.string(), agentId: z.string().min(1),
})

export function buildSessionKeyId(key: AgentSessionKey): string {
  const parts = [key.botId, key.platform, key.channelType, key.channelId, key.userId, key.agentId]
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

const mappingSchema = z.object({
  keyId: z.string(), key: keySchema, agentId: z.string(), externalSessionId: z.string().min(1),
  cwd: z.string().min(1), model: z.string().optional(), effort: z.string().optional(),
  mode: z.enum(['default', 'plan', 'accept-edits', 'auto']).optional(),
  status: z.literal('active'), createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
}).refine(record => record.agentId === record.key.agentId && record.keyId === buildSessionKeyId(record.key))

function forbiddenRoots(ctx: Context) {
  const roots = new Set([process.cwd(), ctx.baseDir ?? process.cwd()])
  for (const start of [...roots, import.meta.dirname]) {
    for (let dir = resolve(start); dirname(dir) !== dir; dir = dirname(dir)) {
      if (existsSync(join(dir, 'pnpm-workspace.yaml'))) roots.add(dir)
    }
  }
  return [...roots]
}

type Decision = { decision: AgentPermissionDecision; reason: string }

async function decide(request: AgentPermissionRequest, record: AgentSessionRecord, turn: AgentTurnOptions,
  signal: AbortSignal, timeoutMs: number): Promise<Decision> {
  const deny = (reason: string): Decision => ({ decision: 'deny', reason })
  if (signal.aborted) return deny('aborted')
  const policy = turn.session.permissionPolicy
  if (policy !== 'ask-bridge' && policy !== 'allow-scoped-mcp') return deny('policy_deny_all')
  const handler = turn.onPermissionRequest
  if (!handler) return deny('no_interactive_handler')

  const { keyId, agentId, externalSessionId } = record
  return new Promise<Decision>((resolve) => {
    const finish = (result: Decision) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      resolve(result)
    }
    const abort = () => finish(deny('aborted'))
    const timer = setTimeout(() => finish(deny('timeout')), timeoutMs)
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve().then(() => handler({ ...request }, { keyId, agentId, externalSessionId })).then(
      decision => finish({ decision: decision === 'allow' ? 'allow' : 'deny', reason: 'handler' }),
      () => finish(deny('handler_error')),
    )
  })
}

export class AgentSessionsService extends Service {
  static inject = ['storage', 'actions']
  static Config = Config

  readonly attachments: AttachmentStore
  private readonly config: z.output<typeof Config>
  private readonly forbidden: string[]
  private readonly clients = new Map<string, AgentSessionClient>()
  private readonly queue: SessionQueue
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private disposed = false
  private readonly mappings = new Map<string, AgentSessionRecord>()
  private ready?: Promise<void>
  private writes = Promise.resolve()

  constructor(private readonly home: Context, config: z.input<typeof Config> = {}) {
    super(home, 'agentSessions')
    this.config = Config.parse(config)
    this.queue = new SessionQueue(this.config.defaultMaxConcurrentTurns)
    this.forbidden = forbiddenRoots(home)
    this.attachments = new AttachmentStore(join(home.storage.dirs.cache, 'agent-sessions', 'attachments'))
  }

  async *[Service.init]() {
    await this.start()
    yield () => {
      this.disposed = true
      for (const timer of this.idleTimers.values()) clearTimeout(timer)
      this.idleTimers.clear()
    }
    yield this.home.inject(['flows'], (ctx) => {
      ctx.flows.defineNode(agentChatNode(this))
      ctx.flows.defineNode(agentResetNode(this))
    }).dispose
    const actions = this.home.actions
    yield actions.define({
      name: 'agentSessions.clients.list', description: 'List registered agent clients.',
      fairy: false, risk: 'read', input: z.object({}),
      handler: () => this.listClients(),
    })
    yield actions.define({
      name: 'agentSessions.list', description: 'List saved agent sessions.',
      fairy: false, risk: 'read', input: z.object({ agentId: z.string().optional(), botId: z.string().optional() }),
      handler: filter => this.listMappings(filter),
    })
    yield actions.define({
      name: 'agentSessions.reset', description: 'Close an agent session and clear its saved mapping.',
      fairy: false, risk: 'write', input: z.object({ key: keySchema }),
      handler: ({ key }) => this.resetSession(key),
    })
  }

  start(): Promise<void> {
    return this.ready ??= this.load()
  }

  private async load() {
    const stored = await this.home.storage.get<unknown>(mappingsKey)
    if (stored !== undefined) {
      for (const record of z.array(mappingSchema).parse(stored)) this.mappings.set(record.keyId, record)
    }
    await this.attachments.sweepExpired(this.config.attachmentTtlMs).catch(error => {
      this.home.logger('agent-sessions').warn('Could not clean up expired attachments: %s', error)
    })
  }

  registerClient(client: AgentSessionClient): () => void {
    const { agentId } = client
    if (!agentId.trim()) throw new MushinError('invalid_input', 'An agent ID is required')
    if (this.clients.has(agentId)) throw new MushinError('conflict', 'Agent "' + agentId + '" is already registered')
    return this.ctx.effect(() => {
      this.clients.set(agentId, client)
      return () => { this.clients.delete(agentId) }
    }, 'agentSessions.registerClient(' + agentId + ')')
  }

  getClient(agentId: string) {
    return this.clients.get(agentId)
  }

  listClients() {
    return [...this.clients.values()].map(({ agentId, displayName }) => ({ agentId, displayName: displayName ?? agentId }))
  }

  async getMapping(key: AgentSessionKey) {
    await this.start()
    return structuredClone(this.mappings.get(buildSessionKeyId(key)))
  }

  async listMappings(filter: { agentId?: string; botId?: string } = {}) {
    await this.start()
    return structuredClone([...this.mappings.values()].filter(record =>
      (filter.agentId === undefined || record.agentId === filter.agentId) &&
      (filter.botId === undefined || record.key.botId === filter.botId)))
  }

  // Serialize the whole read/modify/write and publish only after the atomic storage write succeeds.
  private save(keyId: string, record?: AgentSessionRecord) {
    const write = this.writes.then(async () => {
      const next = new Map(this.mappings)
      if (record) next.set(keyId, record)
      else next.delete(keyId)
      await this.home.storage.set(mappingsKey, [...next.values()])
      if (record) this.mappings.set(keyId, record)
      else this.mappings.delete(keyId)
    })
    this.writes = write.catch(() => {})
    return write
  }

  private audit(record: AgentSessionRecord, event: AgentAuditEntry['event'], details: Partial<AgentAuditEntry> = {}) {
    const { agentId, keyId, externalSessionId } = record
    const entry: AgentAuditEntry = { timestamp: new Date().toISOString(), event, agentId, keyId, externalSessionId, ...details }
    return this.home.storage.append('agent-sessions/audit', entry)
  }

  private clearIdle(keyId: string) {
    clearTimeout(this.idleTimers.get(keyId))
    this.idleTimers.delete(keyId)
  }

  private scheduleIdle(keyId: string) {
    const { idleTimeoutMs } = this.config
    if (!idleTimeoutMs || this.disposed || this.queue.isBusy(keyId) || this.idleTimers.has(keyId)) return
    const record = this.mappings.get(keyId)
    if (!record || record.status !== 'active') return
    const timer = setTimeout(() => {
      this.idleTimers.delete(keyId)
      if (this.queue.isBusy(keyId)) return
      // Hold the key until close finishes so a new turn cannot race it with a resume.
      void this.queue.enqueue(keyId, async () => {
        await this.clients.get(record.agentId)?.closeSession(record.externalSessionId)
      }, { sessionOnly: true }).catch(() => {})
    }, idleTimeoutMs)
    timer.unref()
    this.idleTimers.set(keyId, timer)
  }

  resetSession(key: AgentSessionKey): Promise<boolean> {
    const keyId = buildSessionKeyId(key)
    return this.queue.enqueue(keyId, () => this.remove(keyId, 'session_reset'), { sessionOnly: true })
  }

  invalidateSession(key: AgentSessionKey, reason?: string): Promise<boolean> {
    const keyId = buildSessionKeyId(key)
    return this.queue.enqueue(keyId, () => this.remove(keyId, 'session_invalidated', reason), { sessionOnly: true })
  }

  /** Called with the key's slot held, including recovery within an active turn. */
  private async remove(keyId: string, event: 'session_reset' | 'session_invalidated', reason?: string) {
    this.clearIdle(keyId)
    await this.start()
    const record = this.mappings.get(keyId)
    if (!record) return false
    if (event === 'session_reset') {
      try {
        await this.clients.get(record.agentId)?.closeSession(record.externalSessionId)
      } catch {
        // Reset still forgets a session when the external agent is offline.
      }
    }
    await this.save(keyId)
    await this.audit(record, event, { reason })
    return true
  }

  private async sessionOptions(keyId: string, session: AgentTurnOptions['session']): Promise<AgentSessionOptions> {
    const { workspaceScopeId, cwd, ...options } = session
    if (cwd !== undefined) {
      assertSafeWorkspacePath(cwd, this.forbidden)
      return { ...options, cwd: resolve(cwd) }
    }
    const root = this.home.storage.path('agent-sessions/workspaces')
    return { ...options, cwd: await resolveIsolatedWorkspace(root, workspaceScopeId ?? keyId, this.forbidden) }
  }

  private async open(client: AgentSessionClient, key: AgentSessionKey, options: AgentSessionOptions, signal: AbortSignal) {
    const keyId = buildSessionKeyId(key)
    const { cwd, model, effort, mode } = options
    const previous = this.mappings.get(keyId)
    if (previous) {
      try {
        await client.resumeSession(previous.externalSessionId, options)
      } catch (error) {
        if (!isSessionNotFoundError(error)) throw error
        await this.remove(keyId, 'session_invalidated', 'session_not_found')
      }
      if (this.mappings.has(keyId)) {
        await this.audit(previous, 'session_resumed')
        return { ...previous, cwd, model, effort, mode }
      }
    }
    signal.throwIfAborted()
    const { externalSessionId } = await client.createSession(options)
    const now = new Date().toISOString()
    const record = mappingSchema.parse({
      keyId, key, agentId: key.agentId, externalSessionId, cwd, model, effort, mode,
      status: 'active', createdAt: now, updatedAt: now,
    })
    await this.save(keyId, record)
    await this.audit(record, 'session_created')
    return record
  }

  sendTurn(opts: AgentTurnOptions): AsyncGenerator<AgentEvent> {
    // Aborting a signal cannot by itself wake a generator suspended at yield.
    const stream = this.runTurn(opts, () => {
      stream.return(undefined).catch(error => this.home.logger('agent-sessions').warn('Turn cleanup failed: %s', error))
    })
    return stream
  }

  private async *runTurn(opts: AgentTurnOptions, stop: () => void): AsyncGenerator<AgentEvent> {
    const key = keySchema.parse(opts.key)
    const keyId = buildSessionKeyId(key)
    const client = this.getClient(key.agentId)
    if (!client) throw new MushinError('not_found', 'Agent "' + key.agentId + '" is not registered')
    const turn = { ...opts, key, session: { ...opts.session } }
    let release: (() => void) | undefined
    try {
      // Reserve the slot before the first filesystem await so concurrent calls cannot overtake each other.
      release = await this.queue.acquire(keyId, {
        maxQueue: opts.queue?.maxQueue ?? this.config.defaultMaxQueue,
        queueTimeoutMs: opts.queue?.queueTimeoutMs ?? this.config.defaultQueueTimeoutMs,
        signal: opts.signal, onQueued: opts.onQueued,
      })
      this.clearIdle(keyId)
      const controller = new AbortController()
      const signal = opts.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal
      signal.throwIfAborted()
      opts.signal?.addEventListener('abort', stop, { once: true })
      await this.start()
      const options = await this.sessionOptions(keyId, turn.session)
      signal.throwIfAborted()
      const { staged, cleanup } = await this.attachments.stage(randomUUID(), turn.input.attachments)
      try {
        signal.throwIfAborted()
        const record = await this.open(client, key, options, signal)
        const input = turn.input.attachments ? { text: turn.input.text, attachments: staged } : { text: turn.input.text }
        yield* this.stream(client, record, input, turn, signal, controller)
        await this.save(keyId, { ...record, updatedAt: new Date().toISOString() })
      } finally {
        await cleanup()
      }
    } finally {
      opts.signal?.removeEventListener('abort', stop)
      if (release) {
        release()
        this.scheduleIdle(keyId)
      }
    }
  }

  private async respond(client: AgentSessionClient, record: AgentSessionRecord, event: AgentPermissionRequest,
    turn: AgentTurnOptions, signal: AbortSignal) {
    const timeoutMs = turn.queue?.permissionTimeoutMs ?? this.config.defaultPermissionTimeoutMs
    const result = await decide(event, record, turn, signal, timeoutMs)
    const { action, target, detail, requestId } = event
    const log = (decision: Decision) => this.audit(record, 'permission_decision', { action, target, detail, ...decision })
    // Fail closed if logging fails. Cancellation can also arrive while the audit write is in flight.
    let decision: AgentPermissionDecision = 'deny'
    try {
      await log(result)
      if (result.decision === 'allow' && signal.aborted) {
        await log({ decision: 'deny', reason: 'aborted' })
      } else {
        decision = result.decision
      }
    } finally {
      await client.respondPermission(record.externalSessionId, requestId, decision)
    }
  }

  private async *stream(client: AgentSessionClient, record: AgentSessionRecord, input: AgentMessageInput,
    turn: AgentTurnOptions, signal: AbortSignal, controller: AbortController): AsyncGenerator<AgentEvent> {
    const { externalSessionId, keyId } = record
    let cancellation: Promise<void> | undefined
    const cancel = () => {
      cancellation = Promise.resolve().then(() => client.cancel(externalSessionId)).catch(() => {})
    }
    if (signal.aborted) {
      cancel()
      await cancellation
    }
    signal.throwIfAborted()
    signal.addEventListener('abort', cancel, { once: true })
    let iterator: AsyncIterator<AgentEvent> | undefined
    let finished = false
    let emitted = false
    try {
      while (true) {
        signal.throwIfAborted()
        let next: IteratorResult<AgentEvent>
        try {
          iterator ??= client.send(externalSessionId, input, signal)[Symbol.asyncIterator]()
          next = await iterator.next()
        } catch (error) {
          // Never replay a send. Even a silent failure could have caused external side effects.
          if (!emitted && isSessionNotFoundError(error)) {
            await this.remove(keyId, 'session_invalidated', 'session_not_found')
          }
          throw error
        }
        signal.throwIfAborted()
        if (next.done) {
          finished = true
          break
        }
        emitted = true
        const event = next.value
        if (event.type !== 'permission_request') {
          yield event
          continue
        }

        // Even a consumer stopping at the request must leave the agent with a decision.
        let delivered = false
        try {
          yield { ...event }
          delivered = true
        } finally {
          if (!delivered) controller.abort()
          await this.respond(client, record, event, turn, signal)
        }
      }
    } finally {
      // Cancel before iterator.return(): a native client may wait for cancellation during its own cleanup.
      if (!finished) controller.abort()
      signal.removeEventListener('abort', cancel)
      if (!finished) await Promise.all([cancellation, iterator?.return?.()])
    }
  }
}

export default AgentSessionsService
