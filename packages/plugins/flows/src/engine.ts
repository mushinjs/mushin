import { type Logger, randomId, seg } from '@mushinjs/core'
import { type CompiledFlow, type CompiledNode, interceptOf, triggerPriority } from './graph'
import type { ResourceLocks } from './locks'
import { interpolate, interpolateConfig, readPath, REF_PATTERN, refsIn, refSource, SCOPES, splitName, sysValues, toText } from './refs'
import type { ChatContextEntry, DailyCounter, FlowBot, FlowEvent, FlowSession, LlmLike, NodeResult, PersonaLike, PortType, RunState, RunStep, RunTrace, TriggerSource, UsageStore, Variables, VariableScope, WaitOptions } from './types'

export const MAX_STEPS = 200
/** How long a run may work; time spent waiting for a reply does not count. */
export const RUN_LIMIT = 60_000
/** The longest a single wait for a reply may last. */
export const MAX_WAIT = 3_600_000
const TOO_LONG = 'The run took too long and was stopped'

export class FlowError extends Error {
  name = 'FlowError'
}

/** Returned by a trigger's `match` when the message was meant for it but cannot start it; the text is sent back. */
export class TriggerReply {
  constructor(readonly reply: string) {}
}

/** Converts a value to what an input port expects. */
export function coerce(value: unknown, type: PortType): unknown {
  switch (type) {
    case 'text':
      return toText(value)
    case 'number': {
      const number = Number(value)
      return Number.isFinite(number) ? number : 0
    }
    case 'boolean':
      if (typeof value === 'string') return value !== '' && value !== 'false' && value !== '0'
      return Boolean(value)
    case 'message':
      if (Array.isArray(value)) return value
      return [seg.text(coerce(value, 'text') as string)]
    default:
      return value
  }
}

export interface RunEnvironment {
  session: FlowSession
  /** Variables for the chat/user/flow scopes; run-scoped ones live only for this run. */
  vars: Pick<Variables, 'get' | 'set'>
  llm?: LlmLike
  provider?: string
  logger: Logger
  botId?: string
  test?: boolean
  signal?: AbortSignal
  /** Stop once this node has run: the path up to it runs, nothing after it. */
  stopAt?: string
  /** Set for runs started by an adapter event: only event triggers are tried. */
  event?: FlowEvent
  /** Set for runs started by the clock: only this schedule trigger fires. */
  scheduled?: { nodeId: string; now: Date }
  bot?: FlowBot
  /** Working time allowed, in ms; `RUN_LIMIT` by default. */
  limit?: number
  /** Waits for the next message in the session's chat. Without it, waits time out at once. */
  waitForMessage?(options: WaitOptions, session: FlowSession, signal?: AbortSignal): Promise<FlowSession | undefined>
  /** Called as each node starts and finishes, so the editor can show the run live. */
  onStep?(step: RunStep): void
  /** Called once a trigger matched, with the trace that fills in as the run goes on. */
  onStart?(trace: RunTrace): void
  /** Stops the run when aborted; the abort reason is the run's error. */
  cancel?: AbortSignal
  /** Resources nodes hold one run at a time; without it (test runs) nodes never queue. */
  locks?: ResourceLocks
  /** Told when the run starts and stops waiting in a resource's queue. */
  onQueue?(waiting: boolean, resource: string): void
  /** Nodes to pause before, for debugging test runs; needs `onPause`. */
  breakpoints?: Set<string>
  /**
   * Called before a node at a breakpoint (or the next node after a step) runs; the run waits for
   * the answer: go on to the next breakpoint, pause again at the next node, or stop.
   */
  onPause?(pause: PauseInfo): Promise<PauseAction>
  /** Run only this trigger, already matched by the caller (which ordered triggers across flows). */
  matched?: TriggerMatch
  /** The persona the bot's rules give this message, looked up when a node first asks. */
  persona?(): Promise<PersonaLike | undefined> | PersonaLike | undefined
  /** What plugins add to LLM requests on this bot; see `flows.useChatContext()`. */
  chatContexts?(): ChatContextEntry[]
  /** Daily counters that survive restarts; a scratch store when not given (tests and previews). */
  usage?: UsageStore
}

export type PauseAction = 'continue' | 'step' | 'stop'

/** Where a debugged run paused: before `nodeId` runs, with the inputs it will get and the trace so far. */
export interface PauseInfo {
  nodeId: string
  inputs: Record<string, unknown>
  trace: RunTrace
}

/** Local calendar day, `YYYY-MM-DD`; daily counters reset at local midnight. */
export function localDay(date = new Date()) {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Daily counters in memory. `onChange` is told about every change, e.g. to save them. */
export class MemoryUsage implements UsageStore {
  counters = new Map<string, DailyCounter>()

  constructor(private onChange?: () => void) {}

  get(key: string): DailyCounter {
    const today = localDay()
    const counter = this.counters.get(key)
    return counter?.day === today ? { ...counter } : { day: today, count: 0, tokens: 0 }
  }

  add(key: string, delta: { count?: number; tokens?: number }) {
    const counter = this.get(key)
    counter.count += delta.count ?? 0
    counter.tokens += delta.tokens ?? 0
    this.counters.set(key, counter)
    this.onChange?.()
    return { ...counter }
  }
}

/** A trigger that the message (or event, or tick) starts, with what it matched. */
export interface TriggerMatch {
  nodeId: string
  outputs: Record<string, unknown> | TriggerReply
}

/**
 * The triggers of a flow that this message, event or tick starts, highest priority first (then in
 * canvas order). Matching only reads the message; nothing runs.
 */
export function matchTriggers(flow: CompiledFlow, env: Pick<RunEnvironment, 'session' | 'vars' | 'event' | 'scheduled'>): TriggerMatch[] {
  const source = sourceOf(env)
  const ids = [...flow.triggers].sort((a, b) => triggerPriority(flow.nodes.get(b)!) - triggerPriority(flow.nodes.get(a)!))
  const matches: TriggerMatch[] = []
  for (const id of ids) {
    const entry = flow.nodes.get(id)!
    if (entry.type?.kind !== 'trigger' || entry.node.skip) continue
    if ((entry.type.source ?? 'message') !== source) continue
    if (env.scheduled && env.scheduled.nodeId !== id) continue
    const outputs = entry.type.match({ config: entry.config, session: env.session, vars: env.vars as Variables, event: env.event, now: env.scheduled?.now })
    if (outputs) matches.push({ nodeId: id, outputs })
  }
  return matches
}

/**
 * A run's time limit that can be paused: waiting for a reply can take minutes, but only the time
 * a run spends working counts toward `RUN_LIMIT`.
 */
function runBudget(limit: number) {
  const controller = new AbortController()
  let remaining = limit
  let startedAt = Date.now()
  let timer: NodeJS.Timeout | undefined
  const start = () => {
    startedAt = Date.now()
    timer = setTimeout(() => controller.abort(new FlowError(TOO_LONG)), remaining)
  }
  start()
  return {
    signal: controller.signal,
    pause() {
      clearTimeout(timer)
      remaining = Math.max(0, remaining - (Date.now() - startedAt))
    },
    resume: start,
    dispose: () => clearTimeout(timer),
  }
}

/** The error a stopped run ends with: the abort reason when it is one, else the time limit's. */
function abortError(signal: AbortSignal) {
  return signal.reason instanceof FlowError ? signal.reason : new FlowError(TOO_LONG)
}

/** Settles with `promise`, or rejects as soon as the run is stopped. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(abortError(signal))
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function sourceOf(env: Pick<RunEnvironment, 'event' | 'scheduled'>): TriggerSource {
  return env.scheduled ? 'schedule' : env.event ? 'event' : 'message'
}

export interface RunResult {
  /** A trigger matched, so the flow ran. */
  matched: boolean
  /** A matched trigger does not let other plugins see the message. */
  consumed: boolean
  trace: RunTrace
}

/**
 * Runs one flow against one incoming message: matching triggers run highest priority first, until
 * one that intercepts the message.
 */
export async function runFlow(flow: CompiledFlow, env: RunEnvironment): Promise<RunResult> {
  const trace: RunTrace = {
    id: randomId(8),
    flowId: flow.doc.id,
    botId: env.botId,
    test: !!env.test,
    at: Date.now(),
    text: env.event ? `[${env.event.name}]` : env.scheduled ? '[schedule]' : env.session.text,
    ...(env.event ? { event: env.event.name } : env.scheduled ? { event: 'schedule' } : {}),
    steps: [],
    edges: [],
    replies: [],
    ...(env.stopAt ? { stopAt: env.stopAt } : {}),
  }
  const runVars = new Map<string, unknown>()
  const vars: Variables = {
    get: (scope: VariableScope, name: string) => (scope === 'run' ? runVars.get(name) : env.vars.get(scope, name)),
    set: (scope: VariableScope, name: string, value: unknown) => {
      if (scope === 'run') runVars.set(name, value)
      else env.vars.set(scope, name, value)
    },
  }

  // Record replies for the trace without changing how they are sent.
  const session: FlowSession = Object.create(env.session)
  const remember = (content: unknown, to?: string) => {
    const text = typeof content === 'string' ? content : (content as { text?: string })?.text ?? ''
    trace.replies.push(to ? `→ ${to}: ${text}` : text)
  }
  session.send = (content) => {
    remember(content)
    return env.session.send(content)
  }
  session.reply = (content) => {
    remember(content)
    return env.session.reply(content)
  }

  // Platform calls are recorded for the trace; test runs record them without making them.
  let bot: FlowBot | undefined
  if (env.bot || env.test) {
    const real = env.bot
    const calls: NonNullable<RunTrace['calls']> = trace.calls = []
    bot = {
      id: real?.id ?? 'test',
      platform: real?.platform ?? 'test',
      selfId: real?.selfId,
      async call(action, params = {}) {
        const entry: (typeof calls)[number] = { action, params }
        calls.push(entry)
        if (env.test || !real) return null
        try {
          return await real.call(action, params)
        } catch (error) {
          entry.error = String((error as Error)?.message ?? error)
          throw error
        }
      },
      async send(channel, content) {
        remember(content, `${channel.type}:${channel.id}`)
        if (env.test || !real) return undefined
        return real.send(channel, content)
      },
      ...(real?.history ? { history: real.history } : {}),
      ...(!env.test && real?.media ? { media: real.media } : {}),
      ...(!env.test && real?.quote ? { quote: real.quote } : {}),
    }
  }
  const usage = env.usage ?? new MemoryUsage()

  const state: RunState = {}
  const outputs = new Map<string, Record<string, unknown>>()
  const sys = sysValues(session)
  const budget = env.signal ? undefined : runBudget(env.limit ?? RUN_LIMIT)
  const own = env.signal ?? budget!.signal
  const signal = env.cancel ? AbortSignal.any([own, env.cancel]) : own
  const waitForMessage = async (options: WaitOptions) => {
    if (!env.waitForMessage) return undefined
    const seconds = Math.min(Math.max(options.seconds, 1), MAX_WAIT / 1000)
    budget?.pause()
    try {
      return await untilAborted(env.waitForMessage({ ...options, seconds }, env.session, signal), signal)
    } finally {
      budget?.resume()
    }
  }
  const persona = async () => {
    if (state.persona === undefined) {
      try {
        state.persona = (await env.persona?.()) ?? null
      } catch (error) {
        env.logger.warn('finding the persona failed: %s', error)
        state.persona = null
      }
    }
    return state.persona ?? undefined
  }
  let steps = 0
  /** Pause before the next node, after a step at a breakpoint. */
  let stepping = false
  let matched = false
  let consumed = false
  let stopped = false

  const lookup = (head: string, name: string): unknown => {
    const { first, path } = splitName(name)
    if (outputs.has(head)) return readPath(outputs.get(head)![first], path)
    if (head === 'sys') return readPath(sys[first], path)
    if ((SCOPES as string[]).includes(head)) return readPath(vars.get(head as VariableScope, first), path)
    return undefined
  }

  /** Why a reference gives nothing at this point of the run, for errors about empty settings. */
  const explainRef = (ref: string): string => {
    const [parsed] = refsIn(ref)
    if (!parsed) return ''
    const [head, name] = parsed
    const { first, path } = splitName(name)
    const value = lookup(head, name)
    if (value !== undefined && value !== null && value !== '') return ''
    if (head === 'sys') return value === '' ? `the message's ${name} is empty` : `the message has no ${name}`
    if ((SCOPES as string[]).includes(head)) return `the ${head} variable "${first}" is not set`
    const source = flow.nodes.get(head)
    if (!source) return `there is no node "${head}"`
    const label = `"${source.node.label || source.node.type}" (${head})`
    if (!outputs.has(head)) return `${label} has not run before this node`
    const own = outputs.get(head)![first]
    if (own === undefined) return `${label} gave no ${first}`
    if (path.length && readPath(own, path) === undefined) {
      // Name the first step that is missing: `data has no group_id`.
      let at = own
      const walked = [first]
      for (const key of path) {
        const next = readPath(at, [key])
        if (next === undefined) return `${label}: ${walked.join('.')} has no ${key}${at === null ? ' (it is null)' : ''}`
        walked.push(key)
        at = next
      }
    }
    return `${label} gave an empty ${name}`
  }

  /**
   * Settings that had references are checked again once filled in, against the node's schema: a
   * required setting that came out empty fails here, naming the reference, instead of deep in the node.
   */
  const checkFilled = (entry: CompiledNode, filled: Record<string, any>) => {
    const schema = entry.type?.config
    if (!schema) return
    const referenced = Object.keys(entry.config).filter((key) => typeof entry.config[key] === 'string' && refsIn(entry.config[key]).length > 0)
    if (!referenced.length) return
    const result = schema.safeParse(filled)
    if (result.success) return
    for (const issue of result.error.issues) {
      const key = String(issue.path[0] ?? '')
      if (!referenced.includes(key)) continue
      const value = filled[key]
      const empty = value === undefined || value === null || value === ''
      throw new FlowError(`Setting ${key} is ${empty ? 'empty' : `not valid (${issue.message})`}${refSource({ template: entry.config, explainRef }, key)}`)
    }
  }

  /** The node's config with references filled in; keys with an escape get each value escaped. */
  const configFor = (config: Record<string, any>, escape?: Record<string, (value: string, config: any, at: { text: string; offset: number }) => string>) => {
    if (!escape) return interpolateConfig(config, lookup)
    const plain = Object.fromEntries(Object.entries(config).filter(([key]) => !(key in escape)))
    const filled: Record<string, any> = interpolateConfig(plain, lookup)
    for (const [key, quote] of Object.entries(escape)) {
      const value = config[key]
      if (value === undefined) continue
      filled[key] = typeof value === 'string'
        ? value.replace(REF_PATTERN, (_, head: string, name: string, offset: number, text: string) => quote(toText(lookup(head, name)), config, { text, offset }))
        : value
    }
    return filled
  }

  /** Input bindings with references filled in, converted to each input's type. Unbound inputs stay undefined. */
  const resolveInputs = (id: string) => {
    const entry = flow.nodes.get(id)!
    const inputs: Record<string, unknown> = {}
    for (const port of entry.ports?.inputs ?? []) {
      const binding = entry.node.inputs?.[port.name]
      if (binding === undefined || binding.trim() === '') continue
      inputs[port.name] = coerce(interpolate(binding, lookup), port.type)
    }
    return inputs
  }

  const contextFor = (id: string, inputs: Record<string, unknown>) => {
    const entry = flow.nodes.get(id)!
    const config = configFor(entry.config, entry.type?.escapeConfig)
    checkFilled(entry, config)
    return {
      config,
      template: entry.config,
      explainRef,
      inputs,
      session,
      vars,
      flow: { id: flow.doc.id, name: flow.doc.name },
      node: { id, label: entry.node.label || entry.node.type },
      runId: trace.id,
      llm: env.llm,
      provider: env.provider,
      logger: env.logger,
      signal,
      run: state,
      bot,
      event: env.event,
      waitForMessage,
      persona,
      chatContexts: () => env.chatContexts?.() ?? [],
      usage,
      test: !!env.test,
    }
  }

  const step = (nodeId: string, status: RunStep['status'], edgeId?: string) => {
    try {
      env.onStep?.({ runId: trace.id, flowId: flow.doc.id, test: trace.test, nodeId, ...(edgeId ? { edgeId } : {}), status })
    } catch {}
  }

  const follow = async (id: string, exec: string | undefined) => {
    if (!exec || stopped) return
    for (const link of flow.execOut.get(`${id}|${exec}`) ?? []) {
      trace.edges.push(link.edgeId)
      await visit(link.target, link.edgeId)
    }
  }

  const visit = async (id: string, edgeId?: string): Promise<void> => {
    if (signal.aborted) throw abortError(signal)
    if (++steps > MAX_STEPS) throw new FlowError(`Stopped after ${MAX_STEPS} steps; check for a loop in the flow`)
    const entry = flow.nodes.get(id)
    if (entry?.type?.kind !== 'action' || !entry.ports) return
    if (entry.node.skip) {
      const exec = entry.ports.execOut[0]
      outputs.set(id, {})
      trace.steps.push({ nodeId: id, exec, ms: 0, skipped: true })
      step(id, 'skipped', edgeId)
      if (id === env.stopAt) stopped = true
      await follow(id, exec)
      return
    }
    const inputs = resolveInputs(id)
    if (env.onPause && (stepping || env.breakpoints?.has(id))) {
      step(id, 'paused', edgeId)
      budget?.pause()
      let action: PauseAction
      try {
        action = await untilAborted(env.onPause({ nodeId: id, inputs, trace }), signal)
      } finally {
        budget?.resume()
      }
      if (action === 'stop') throw new FlowError('Stopped at a breakpoint')
      stepping = action === 'step'
    }
    const started = Date.now()
    step(id, 'running', edgeId)
    let exec: string | undefined
    const type = entry.type
    try {
      const context = contextFor(id, inputs)
      // Queueing for a resource and long nodes do not use up the run's working time.
      const resource = env.locks ? type.resource?.(context.config) : undefined
      if (resource) {
        budget?.pause()
        try {
          await env.locks!.acquire(resource, trace.id, { signal, onQueue: (waiting) => env.onQueue?.(waiting, resource) })
        } finally {
          budget?.resume()
        }
      }
      if (type.long) budget?.pause()
      let result: NodeResult | void
      try {
        result = await untilAborted(Promise.resolve(type.run(context)), signal)
      } finally {
        if (type.long) budget?.resume()
      }
      exec = result?.exec ?? entry.ports.execOut[0]
      outputs.set(id, result?.outputs ?? {})
      trace.steps.push({ nodeId: id, exec, ms: Date.now() - started, inputs, outputs: result?.outputs ?? {} })
      step(id, 'ok', edgeId)
    } catch (error) {
      trace.steps.push({ nodeId: id, ms: Date.now() - started, inputs, error: String((error as Error)?.message ?? error) })
      step(id, 'error', edgeId)
      throw error
    }
    if (id === env.stopAt) stopped = true
    await follow(id, exec)
  }

  try {
    const started = Date.now()
    const matches = env.matched ? [env.matched] : matchTriggers(flow, { ...env, session, vars })
    for (const { nodeId: id, outputs: result } of matches) {
      if (stopped) break
      const entry = flow.nodes.get(id)!
      if (!matched) {
        try {
          env.onStart?.(trace)
        } catch {}
      }
      matched = true
      const intercept = interceptOf(entry)
      // Within one flow, any interception stops the later triggers; only `global` keeps the bot's plugins out too.
      if (intercept === 'global') consumed = true
      if (result instanceof TriggerReply) {
        trace.steps.push({ nodeId: id, ms: Date.now() - started, outputs: { reply: result.reply } })
        step(id, 'ok')
        await session.reply(result.reply)
      } else {
        outputs.set(id, result)
        trace.steps.push({ nodeId: id, exec: 'next', ms: Date.now() - started, outputs: result })
        step(id, 'ok')
        if (id === env.stopAt) stopped = true
        await follow(id, 'next')
      }
      if (intercept !== 'none') break
    }
  } catch (error) {
    trace.error = String((error as Error)?.message ?? error)
    env.logger.warn('flow "%s" (%s) stopped: %s', flow.doc.name, flow.doc.id, trace.error)
  } finally {
    budget?.dispose()
    env.locks?.releaseAll(trace.id)
  }
  return { matched, consumed, trace }
}
