import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { MUSHIN_VERSION, MushinError, z } from '@mushinjs/core'
import {
  type AgentAttachment, type AgentEvent, type AgentMessageInput, type AgentPermissionDecision,
  type AgentSessionClient, type AgentSessionOptions, assertSafeWorkspacePath,
} from '@mushinjs/plugin-agent-sessions'
import { ProviderError } from '@mushinjs/plugin-providers'
import { resolveAgyBinary } from './binary'
import { buildIsolatedPolicy, writePolicyFile } from './policy'
import { AcpStdioTransport, JsonRpcError } from './rpc'

export interface AntigravityAcpOptions {
  binaryPath?: string
  spawnCommand?: { command: string; argsPrefix?: string[] }
  policyDir: string
  defaultModel?: string
  defaultEffort?: string
  defaultMode?: 'default' | 'plan'
  disableTelemetry?: boolean
  logFile?: string
  requestTimeoutMs?: number
  logger?: { warn: (msg: string) => void; debug?: (msg: string) => void }
}

const quotaNotes = [
  'On personal Google AI Pro or Ultra, turn off "AI credit overages" in Google AI settings to prevent extra credit charges.',
  'Unlicensed Google Workspace accounts use Starter Quota limits and default to Gemini 4 Hydrogen.',
]

export function mapAcpError(error: unknown) {
  if (error instanceof ProviderError || error instanceof MushinError) return error
  const rpc = error instanceof JsonRpcError ? error : undefined
  if (rpc?.code === -32002) {
    return new JsonRpcError(-32002,
      'This Antigravity session no longer exists (or belongs to the Antigravity App/IDE). A fresh session will be started.', rpc.data)
  }
  const auth = rpc?.code === -32000
  return new ProviderError({
    code: auth ? 'authorization_required' : rpc ? 'protocol_error' : 'temporarily_unavailable',
    provider: 'antigravity', billingMode: 'subscription', upstreamCode: rpc?.code.toString(), cause: error,
    message: auth
      ? 'Antigravity CLI is not signed in. Run `agy` locally or `agy acp --login` over SSH, then try again.'
      : 'Antigravity: ' + (error instanceof Error ? error.message : String(error)),
  })
}

type Obj = Record<string, unknown>
function isObject(value: unknown): value is Obj {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function resultObject(value: unknown) {
  if (!isObject(value)) throw new JsonRpcError(-32603, 'Expected an ACP result object')
  return value
}

function objects(value: unknown): Obj[] {
  return Array.isArray(value) ? value.filter(isObject) : []
}

function usageOf(value: unknown) {
  if (isObject(value) && Object.values(value).every(Number.isFinite)) return value as Record<string, number>
}

function summary(value: unknown) {
  if (typeof value === 'string') return value.slice(0, 500)
  try {
    return JSON.stringify(value)?.slice(0, 500)
  } catch {
    return 'Tool data too deeply nested to display'
  }
}

function label(value: unknown, fallback = '') {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : fallback
}

async function attachmentBlock(attachment: AgentAttachment) {
  const { path, dataUrl, mimeType, kind, filename } = attachment
  let data: string
  if (path) {
    data = await readFile(path, 'base64')
  } else {
    const match = /^data:([^;,\s]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(dataUrl ?? '')
    if (!match || match[1].toLowerCase() !== mimeType.toLowerCase()) {
      throw new MushinError('invalid_input', 'Expected an attachment path or matching base64 data URL')
    }
    data = Buffer.from(match[2], 'base64').toString('base64')
    if (data !== match[2] && data.replace(/=+$/, '') !== match[2]) {
      throw new MushinError('invalid_input', 'Invalid base64 attachment')
    }
  }
  if (kind !== 'file') return { type: kind, mimeType, data }
  const uri = path ? pathToFileURL(path).href : 'file:///' + encodeURIComponent(filename ?? 'attachment')
  return { type: 'resource', resource: { uri, mimeType, blob: data } }
}

function permissionResult(options: Obj[], decision: AgentPermissionDecision) {
  // Never substitute a persistent grant, guess an option by position or trust its display label.
  const pick = (kinds: string[]) => options.find(option => {
    const kind = option.kind ?? option.optionId
    return typeof option.optionId === 'string' && option.optionId.length > 0
      && typeof kind === 'string' && kinds.includes(kind)
  })?.optionId
  const optionId = (decision === 'allow' && pick(['allow_once', 'allow'])) || pick(['reject_once', 'deny'])
  if (!optionId || options.filter(option => option.optionId === optionId).length !== 1) {
    return { outcome: { outcome: 'cancelled' } }
  }
  return { outcome: { outcome: 'selected', optionId } }
}

class Turn {
  readonly pending = new Map<string, (decision: AgentPermissionDecision) => void>()
  cancelled?: Error
  timer?: NodeJS.Timeout
  private readonly queue: AgentEvent[] = []
  private wake?: () => void
  private error?: Error
  private text = ''
  private usage?: Record<string, number>

  push(event: AgentEvent) {
    this.queue.push(event)
    this.wake?.()
  }

  update(u: Obj) {
    if (this.cancelled) return
    const content = u.content
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
        if (isObject(content) && (content.type === 'text' || u.sessionUpdate === 'agent_thought_chunk')
          && typeof content.text === 'string') {
          const thought = u.sessionUpdate === 'agent_thought_chunk'
          if (!thought) this.text += content.text
          this.push({ type: thought ? 'thinking_delta' : 'text_delta', text: content.text })
        }
        break
      case 'tool_call':
        this.push({ type: 'tool_start', callId: label(u.toolCallId),
          name: label(u.name ?? u.title, 'tool'), input: u.args ?? u.rawInput })
        break
      case 'tool_call_update':
        if (u.status === 'completed' || u.status === 'failed') {
          this.push({ type: 'tool_end', callId: label(u.toolCallId), output: u.rawOutput,
            error: u.status === 'failed' ? summary(u.rawOutput) || 'Tool failed' : undefined })
        }
        break
      case 'usage_update':
        if (isObject(u._meta) && isObject(u._meta.antigravity)) {
          this.usage = usageOf(u._meta.antigravity.turnUsage) ?? this.usage
        }
    }
  }

  complete(result: unknown) {
    const usage = usageOf(resultObject(result).usage) ?? this.usage
    this.push({ type: 'completed', text: this.text, ...(usage ? { usage } : {}) })
  }

  fail(error: Error) {
    this.error = error
    this.wake?.()
  }

  denyPending() {
    for (const respond of this.pending.values()) respond('deny')
    this.pending.clear()
  }

  async *events(): AsyncGenerator<AgentEvent> {
    while (true) {
      const event = this.queue.shift()
      if (event) {
        yield event
        if (event.type === 'completed') return
      } else if (this.error) {
        throw this.error
      } else {
        await new Promise<void>(resolve => { this.wake = resolve })
      }
    }
  }
}

const handshake = z.object({
  protocolVersion: z.literal(1),
  agentInfo: z.looseObject({ name: z.string() }).optional(),
  agentCapabilities: z.looseObject({}).default({}),
  authMethods: z.array(z.looseObject({})).default([]),
})

export class AntigravityAcpClient implements AgentSessionClient {
  readonly agentId = 'antigravity'
  readonly displayName = 'Antigravity'

  private initPromise?: Promise<AcpStdioTransport>
  private transport?: AcpStdioTransport
  private initResult?: z.infer<typeof handshake>
  private models: Obj[] = []
  private configOptions: Obj[] = []
  private readonly turns = new Map<string, Turn>()
  private cleanup = Promise.resolve()
  private disposed = false

  constructor(private readonly options: AntigravityAcpOptions) {}

  private async binary() {
    return this.options.spawnCommand?.command ?? resolveAgyBinary(this.options.binaryPath)
  }

  async getStatus() {
    const binaryPath = await this.binary().catch(() => undefined)
    return {
      agentId: this.agentId, available: !!binaryPath, binaryPath,
      initialized: !!this.initResult && !!this.transport?.alive,
      agentInfo: this.initResult?.agentInfo, models: structuredClone(this.models), quotaNotes: [...quotaNotes],
    }
  }

  private async initialize() {
    if (this.disposed) throw new Error('Antigravity client was disposed')
    const init = this.initPromise ??= this.launch()
    try {
      return await init
    } catch (error) {
      if (this.initPromise === init) this.initPromise = undefined
      throw error
    }
  }

  private async launch() {
    const { spawnCommand, policyDir, disableTelemetry, logFile, requestTimeoutMs, logger } = this.options
    const command = await this.binary()
    const policy = await writePolicyFile(policyDir, buildIsolatedPolicy())
    let cwd: string | undefined
    let rpc: AcpStdioTransport | undefined
    const cleanup = async () => {
      try {
        await policy.cleanup()
      } finally {
        if (cwd) await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
      }
    }
    try {
      cwd = await mkdtemp(join(resolve(policyDir), 'cwd-'))
      const args = [...(spawnCommand?.argsPrefix ?? []), '--settings', policy.path, 'acp', '--process-per-session', '--sandbox']
      if (disableTelemetry) args.push('--disable-telemetry')
      if (logFile) args.push('--log-file', logFile)
      if (this.disposed) throw new Error('Antigravity client was disposed')
      rpc = new AcpStdioTransport(command, args, {
        cwd, requestTimeoutMs, logger,
        onNotification: (method, params) => {
          if (method === 'session/update' && isObject(params) && typeof params.sessionId === 'string' && isObject(params.update)) {
            this.turns.get(params.sessionId)?.update(params.update)
          }
        },
        onRequest: (id, method, params) => this.handleRequest(String(id), method, params),
        onExit: () => {
          this.transport = undefined
          this.initResult = undefined
          this.initPromise = undefined
          for (const turn of this.turns.values()) turn.denyPending()
          this.turns.clear()
          this.cleanup = this.cleanup.then(cleanup).catch(error => logger?.warn('Antigravity cleanup failed: ' + error))
        },
      })
      this.transport = rpc
      const result = await rpc.request('initialize', {
        protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'mushin', version: MUSHIN_VERSION },
      })
      const parsed = handshake.safeParse(result)
      if (!parsed.success) throw new JsonRpcError(-32603, 'Invalid ACP v1 initialize response')
      this.initResult = parsed.data
      return rpc
    } catch (error) {
      if (rpc) {
        await rpc.close()
        await this.cleanup
      } else {
        await cleanup()
      }
      throw error
    }
  }

  private cacheOptions(result: Obj) {
    if (Array.isArray(result.configOptions)) this.configOptions = objects(result.configOptions)
    const models = isObject(result.models) ? objects(result.models.availableModels) : []
    const model = this.configOptions.find(option => option.id === 'model' || option.category === 'model')
    const available = models.length ? models : objects(model?.options)
    if (available.length) this.models = available
  }

  private async open(method: 'new' | 'resume' | 'fork', opts: AgentSessionOptions, previous?: string) {
    try {
      assertSafeWorkspacePath(opts.cwd, [process.cwd()])
      if (method === 'new' && (await readdir(opts.cwd)).length) {
        throw new MushinError('invalid_input', 'Antigravity requires an empty session workspace')
      }
      const rpc = await this.initialize()
      const params = { cwd: opts.cwd, mcpServers: [], sessionId: previous }
      let response: unknown
      try {
        response = await rpc.request('session/' + method, params)
      } catch (error) {
        if (method !== 'resume' || !(error instanceof JsonRpcError) || error.code !== -32601) throw error
        response = await rpc.request('session/load', params)
      }
      const result = resultObject(response)
      const sessionId = method === 'resume' ? previous : result.sessionId
      if (typeof sessionId !== 'string' || !sessionId.trim()) throw new JsonRpcError(-32603, 'Missing ACP session ID')
      this.cacheOptions(result)
      const modeId = (opts.mode ?? this.options.defaultMode) === 'plan' ? 'plan' : 'default'
      await rpc.request('session/set_mode', { sessionId, modeId })
      const modelId = opts.model ?? this.options.defaultModel
      if (modelId) await rpc.request('session/set_model', { sessionId, modelId })
      const effort = opts.effort ?? this.options.defaultEffort
      if (effort) {
        const config = await rpc.request('session/set_config_option', { sessionId, configId: 'thought_level', value: effort })
        if (isObject(config)) this.cacheOptions(config)
      }
      return { externalSessionId: sessionId }
    } catch (error) {
      throw mapAcpError(error)
    }
  }

  createSession(opts: AgentSessionOptions) {
    return this.open('new', opts)
  }

  async resumeSession(externalSessionId: string, opts: AgentSessionOptions) {
    await this.open('resume', opts, externalSessionId)
  }

  forkSession(externalSessionId: string, opts: AgentSessionOptions) {
    return this.open('fork', opts, externalSessionId)
  }

  async closeSession(sessionId: string) {
    const rpc = this.transport
    if (!rpc?.alive) return
    this.turns.get(sessionId)?.denyPending()
    try {
      await rpc.request('session/close', { sessionId })
    } catch (error) {
      if (rpc.alive && !(error instanceof JsonRpcError && error.code === -32002)) throw mapAcpError(error)
    }
  }

  private async handleRequest(requestId: string, method: string, params: unknown) {
    if (method !== 'session/request_permission') throw new JsonRpcError(-32601, 'Unsupported ACP method')
    const request = resultObject(params)
    const turn = typeof request.sessionId === 'string' && this.turns.get(request.sessionId)
    const options = objects(request.options)
    const tool = request.toolCall
    if (!turn || turn.cancelled || turn.pending.has(requestId) || !isObject(tool)) {
      return permissionResult(options, 'deny')
    }
    const decision = await new Promise<AgentPermissionDecision>(resolve => {
      turn.pending.set(requestId, resolve)
      turn.push({
        type: 'permission_request', requestId, action: label(tool.kind ?? tool.name, 'tool'),
        target: label(tool.title ?? tool.name), detail: summary(tool.args ?? tool.rawInput),
      })
    })
    return permissionResult(options, turn.cancelled ? 'deny' : decision)
  }

  async respondPermission(sessionId: string, requestId: string, decision: AgentPermissionDecision) {
    const turn = this.turns.get(sessionId)
    const respond = turn?.pending.get(requestId)
    if (!respond) return
    turn?.pending.delete(requestId)
    respond(decision)
  }

  private cancelPrompt(sessionId: string, reason: Error) {
    const turn = this.turns.get(sessionId)
    const rpc = this.transport
    if (turn?.cancelled || !rpc?.alive) return
    if (turn) {
      turn.cancelled = reason
      turn.denyPending()
      // Updates only carry a session ID. Drain the old prompt before reusing it,
      // or retire a nonresponsive transport so late requests cannot reach a new turn.
      clearTimeout(turn.timer)
      turn.timer = setTimeout(() => { void rpc.close() }, 1500)
    }
    rpc.notify('session/cancel', { sessionId })
  }

  async cancel(sessionId: string) {
    this.cancelPrompt(sessionId, new DOMException('Antigravity turn cancelled', 'AbortError'))
  }

  async *send(sessionId: string, input: AgentMessageInput, signal?: AbortSignal): AsyncGenerator<AgentEvent> {
    signal?.throwIfAborted()
    const blocks = await Promise.all((input.attachments ?? []).map(attachmentBlock))
    const prompt = input.text || !blocks.length ? [{ type: 'text', text: input.text }, ...blocks] : blocks
    const rpc = await this.initialize().catch(error => { throw mapAcpError(error) })
    signal?.throwIfAborted()
    if (this.turns.has(sessionId)) throw new MushinError('conflict', 'Antigravity session already has an active turn')
    const turn = new Turn()
    this.turns.set(sessionId, turn)
    const abort = () => {
      if (this.turns.get(sessionId) === turn) void this.cancel(sessionId)
    }
    signal?.addEventListener('abort', abort, { once: true })
    const run = async () => {
      try {
        turn.timer = setTimeout(() => {
          this.cancelPrompt(sessionId, mapAcpError(new Error('Timed out waiting for session/prompt')))
        }, this.options.requestTimeoutMs ?? 300_000)
        const result = await rpc.request('session/prompt', { sessionId, prompt }, 0)
        if (turn.cancelled) turn.fail(turn.cancelled)
        else turn.complete(result)
      } catch (error) {
        turn.fail(turn.cancelled ?? mapAcpError(error))
      } finally {
        clearTimeout(turn.timer)
        turn.denyPending()
        if (this.turns.get(sessionId) === turn) this.turns.delete(sessionId)
      }
    }
    const task = run()
    try {
      yield* turn.events()
    } finally {
      signal?.removeEventListener('abort', abort)
      if (this.turns.get(sessionId) === turn) await this.cancel(sessionId)
      await task
    }
  }

  async dispose() {
    this.disposed = true
    for (const sessionId of this.turns.keys()) await this.cancel(sessionId)
    await this.transport?.close()
    await this.initPromise?.catch(() => {})
    await this.cleanup
  }
}
