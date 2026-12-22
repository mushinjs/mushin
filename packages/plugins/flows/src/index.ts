import { type ChannelInfo, Context, type Fiber, MushinError, randomId, seg, type Segment, segmentsToText, Service, toJsonSchema, type UserInfo, z } from '@mushinjs/core'
import { type BotEvent, type BotRole, BUILTIN_PRIORITY, type CommandArg, type CommandEntry, commandMatches, type GroupRole, helpText, requiredRole, roleAtLeast, splitCommand } from '@mushinjs/plugin-bots'
import type {} from '@mushinjs/plugin-providers'
import type {} from '@mushinjs/plugin-storage'
import { FlowError, localDay, matchTriggers, TriggerReply, MemoryUsage, type PauseAction, type PauseInfo, runFlow, type RunEnvironment, type TriggerMatch } from './engine'
import { compile, type CompiledFlow, FLOW_FORMAT, interceptOf, layout, migrateIntercept, triggerPriority } from './graph'
import { builtinNodes, commandName, scheduleTarget } from './nodes'
import { overlap, triggerOrder, triggerSummary, type TriggerSlot } from './order'
import { migrateDataEdges, sysValues } from './refs'
import { branchSteps, candidates, type CaseResult, check, judgeWith, MOCK_REPLY, mockLlm, newCase, scratchVars, snapshot, type TestCase, TestCaseInput, type TestRunSummary, type TestsDocument } from './tests'
import { FIELD_TYPES, TableField, TableName, tableNodes, TableStore } from './tables'
import { ResourceLocks } from './locks'
import { english, titleOf, unknownTypeMessage } from './suggest'
import { KEEP_DAYS, type RunInfo, type RunStatus, RunStore, stopRunsNode } from './runs'
import { VariableStore } from './variables'
import type { ChatContext, ChatContextEntry, ChatContextOptions, ChatLine, DailyCounter, FlowBot, FlowDocument, FlowFilter, FlowEdge, FlowEvent, FlowGroup, FlowIssue, FlowNode, FlowSource, Intercept, FlowSession, LlmLike, NodeType, PersonaResolver, RunStep, RunTrace, Variables, VariableScope, WaitOptions } from './types'

export * from './engine'
export * from './graph'
export * from './locks'
export * from './nodes'
export * from './order'
export * from './refs'
export * from './runs'
export * from './tests'
export * from './types'
export * from './tables'
export * from './variables'

declare module '@mushinjs/core' {
  interface Context {
    flows: FlowService
  }

  interface Events {
    'flows/changed'(): void
    'flows/run'(trace: RunTrace): void
    'flows/step'(step: RunStep): void
    'flows/tests'(summary: TestRunSummary): void
    'flows/activity'(run: RunInfo): void
    'flows/paused'(pause: FlowPause): void
  }
}

declare module 'minato' {
  interface Tables {
    flows_testrun: { id: number; flow: string; at: number; source: string; passed: number; failed: number; uncovered: number }
  }
}

/** The bot plugin that runs flows; attaching a flow to a bot enables it there. */
export const RUNNER_PACKAGE = '@mushinjs/bot-plugin-flows'
const TRACE_LIMIT = 20
/** How often schedule triggers are checked. */
const TICK = 15_000
/** Node types that were renamed; flows saved with the old name are updated on load. */
const RENAMED_TYPES: Record<string, string> = { 'demo.waitReply': 'logic.waitReply' }

interface Waiter {
  botId: string
  channel: string
  /** Only this user's message ends the wait; any user's when unset. */
  userId?: string
  resolve(session: FlowSession | undefined): void
}

/** JSON with object keys sorted, to compare configs regardless of key order. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as any)[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

const channelKey = (channel: ChannelInfo) => `${channel.type}:${channel.id}`
/** Daily counters of the daily quota nodes. */
const USAGE_KEY = 'flows-usage'
/** Test cases of a flow and its last test run. */
const testsKey = (flowId: string) => `flows-tests/${flowId}`

const nodeInput = z.object({
  id: z.string().optional().describe('Unique within the flow; generated when omitted'),
  type: z.string().describe('Node type from flows.nodeTypes, e.g. "trigger.keyword"'),
  label: z.string().optional().describe('Name shown on the node and in message provenance'),
  position: z.object({ x: z.number(), y: z.number() }).optional().describe('Canvas position; laid out automatically when omitted'),
  config: z.record(z.string(), z.any()).optional().describe('Settings matching the node type\'s config schema; strings may contain references such as {{n1.rest}}'),
  skip: z.boolean().optional().describe('Keep the node but skip it when the flow runs: a skipped trigger never fires, a skipped step passes on to its first exec output'),
  priority: z.number().optional().describe('Triggers only: when one message starts several triggers on a bot (across all its flows), higher priority runs first; default 0'),
  intercept: z.enum(['none', 'flow', 'flows', 'global']).optional().describe('Triggers only: once this trigger runs, what may no longer handle the same message or event. none (default): nothing is stopped. flow: later triggers of this flow. flows: later triggers of every flow on the bot. global: those, the built-in /help and the bot plugins such as LLM chat'),
  inputs: z.record(z.string(), z.string()).optional()
    .describe('Input name → value: a reference like "{{n1.rest}}" ({{<node id>.<output>}}, {{sys.text|user|userId|groupId|isPrivate|mentioned}}, {{chat|user|flow|run.<variable>}}) or text containing references'),
})

const edgeInput = z.object({
  id: z.string().optional(),
  source: z.string().describe('Source node id'),
  sourceHandle: z.string().describe('"exec:<output>", e.g. "exec:next", "exec:true"'),
  target: z.string().describe('Target node id'),
  targetHandle: z.string().describe('Always "exec"'),
})

const groupInput = z.object({
  id: z.string().optional(),
  label: z.string().optional(),
  nodes: z.array(z.string()).describe('Ids of the nodes in the group'),
  collapsed: z.boolean().optional().describe('Show the group as one box in the editor'),
})

const flowFields = {
  name: z.string().min(1),
  description: z.string().optional(),
  adapter: z.string().optional().describe('Adapter type id from bots.adapters the flow is built for, e.g. "onebot"; node types list the adapters they need in platforms'),
  bots: z.array(z.string()).optional().describe('Bot ids that run this flow'),
  enabled: z.boolean().optional().describe('False keeps the flow and its bots but stops it from answering messages, events and schedules'),
  nodes: z.array(nodeInput).optional(),
  edges: z.array(edgeInput).optional(),
  groups: z.array(groupInput).optional().describe('Nodes framed together in the editor so they move and copy as one; no effect on runs'),
}

type NodeInput = z.infer<typeof nodeInput>
type GroupInput = z.infer<typeof groupInput>

/** Keeps groups of nodes that exist, each node in one group only; groups need two nodes. */
function normalizeGroups(groups: GroupInput[], nodes: FlowNode[]): FlowGroup[] {
  const known = new Set(nodes.map((node) => node.id))
  const taken = new Set<string>()
  const result: FlowGroup[] = []
  for (const group of groups) {
    const members = [...new Set(group.nodes)].filter((id) => known.has(id) && !taken.has(id))
    if (members.length < 2) continue
    for (const id of members) taken.add(id)
    result.push({ id: group.id ?? `g-${randomId(5)}`, ...(group.label ? { label: group.label } : {}), nodes: members, ...(group.collapsed ? { collapsed: true } : {}) })
  }
  return result
}

/** Role methods for a made-up session, as the permissions plugin and the adapter would answer. */
/** A message's text as history and samples show it; with `selfId`, mentions of the bot are left out, as sessions do. */
function lineText(segments: Segment[], selfId?: string) {
  return segmentsToText(selfId ? segments.filter((segment) => !(segment.type === 'at' && String(segment.data.qq) === selfId)) : segments).trim()
}

/** A group role the platform reported for a user, if it is one. */
function groupRoleOf(role: unknown): GroupRole | undefined {
  return role === 'owner' || role === 'admin' || role === 'member' ? role : undefined
}

function testRoles(role: BotRole, groupRole: GroupRole | undefined) {
  return { isAdmin: roleAtLeast(role, 'admin'), role: () => role, groupRole: async () => groupRole }
}

/** Unsaved edits of a flow, for previews. */
export interface FlowDraft {
  nodes: (Omit<FlowNode, 'position' | 'config' | 'intercept'> & { position?: FlowNode['position']; config?: FlowNode['config']; intercept?: Intercept })[]
  edges: (Omit<FlowEdge, 'id'> & { id?: string })[]
  bots?: string[]
}

/** A message to trace through a bot without sending it. */
export interface RouteInput {
  text: string
  /** Group roles come from the platform; `master` and `botAdmin` are the bot's masters and admins; `private` is a private chat. */
  role?: 'member' | 'admin' | 'owner' | 'botAdmin' | 'master' | 'private'
  mentioned?: boolean
  /** Call the model for LLM nodes instead of answering with a placeholder. */
  useLlm?: boolean
}

/** A test run waiting at a breakpoint, sent to the editor; `flows.debug` answers it. */
export interface FlowPause extends Omit<PauseInfo, 'trace'> {
  runId: string
  flowId: string
  trace: RunTrace
}

/** How long a test run waits at a breakpoint before it stops. */
const PAUSE_LIMIT = 600_000

export interface TestInput {
  /** Pause before these nodes; only for people in the editor, who answer with flows.debug. */
  breakpoints?: string[]
  /**
   * Run a real message of a bot instead of a made-up one: its record id from bots.messages. The
   * sender, chat, segments and command come from it, and LLM history is the chat up to it.
   */
  sample?: { bot: string; id: string; channel?: string }
  /** Test this node with this config instead of the saved one, e.g. to preview unsaved edits. */
  override?: { nodeId: string; config: Record<string, any> }
  text?: string
  userName?: string
  /** The sender's user id; `10000` when unset. */
  userId?: string
  /** The group the message is in; `test` when unset. Ignored for private chats. */
  groupId?: string
  private?: boolean
  mentioned?: boolean
  /** Pretend the sender is one of the bot's admins. Same as `role: 'admin'`. */
  admin?: boolean
  /** Pretend the sender has this role on the bot; `user` when unset. */
  role?: BotRole
  /** Pretend the sender has this role in the group. */
  groupRole?: GroupRole
  nodeId?: string
  /** Pretend an adapter event happened, e.g. `{ name: 'group_increase', data: { group_id: 1, user_id: 2 } }`. */
  event?: { name: string; data?: Record<string, any> }
  /** Pretend this schedule trigger fired. */
  schedule?: string
  replies?: string[]
}
/** How a test run differs from the editor's test button; test cases use their own variables and model. */
/** A node type's tutorial example after running it; see `FlowService.guide`. */
/** One message of a tutorial example and how the run went. */
export interface GuidePass {
  input: { text: string; userName: string; userId: string; private: boolean; role?: string }
  matched: boolean
  steps: { nodeId: string; exec?: string; inputs?: Record<string, unknown>; outputs?: Record<string, unknown>; error?: string }[]
  replies: string[]
  error?: string
}

/** A node type's tutorial example after running it; the first message's run is spread at the top. */
export interface GuideRun extends GuidePass {
  nodes: { id: string; type: string; config: Record<string, any>; inputs?: Record<string, string> }[]
  edges: ([string, string] | [string, string, string])[]
  /** Every message in order, the first included. */
  passes: GuidePass[]
  /** What the user answers when the example waits for a reply, in order. */
  waits: string[]
}

export interface TestOptions {
  vars?: Pick<Variables, 'get' | 'set'>
  llm?: LlmLike
  /** Keep the trace in the flow's recent runs and send live steps (default true). */
  record?: boolean
  /** Daily quota counts; a fresh one per run when not given. */
  usage?: MemoryUsage
}

type EdgeInput = z.infer<typeof edgeInput>

/** Gives nodes and edges ids, turns old data connections into references and lays out nodes that have no position. */
function normalize(nodes: NodeInput[], edges: EdgeInput[], types: Map<string, NodeType>) {
  const used = new Set(nodes.map((node) => node.id).filter(Boolean))
  let counter = 0
  const nextId = () => {
    let id: string
    do id = `n${++counter}`
    while (used.has(id))
    used.add(id)
    return id
  }
  const flowNodes: FlowNode[] = nodes.map((node) => ({
    id: node.id ?? nextId(),
    type: node.type,
    ...(node.label ? { label: node.label } : {}),
    position: node.position ?? { x: Number.NaN, y: Number.NaN },
    config: node.config ?? {},
    ...(node.inputs && Object.keys(node.inputs).length ? { inputs: node.inputs } : {}),
    ...(node.skip ? { skip: true } : {}),
    ...(node.priority ? { priority: node.priority } : {}),
    ...(node.intercept && node.intercept !== 'none' ? { intercept: node.intercept } : {}),
  }))
  const flowEdges: FlowEdge[] = edges.map((edge) => ({
    id: edge.id ?? `e-${randomId(5)}`,
    source: edge.source,
    sourceHandle: edge.sourceHandle,
    target: edge.target,
    targetHandle: edge.targetHandle,
  }))
  const migrated = migrateDataEdges(flowNodes, flowEdges, types)
  // Callers (often Fairy) may still send the old "let other plugins answer too" setting.
  const intercepts = migrateIntercept(migrated.nodes, false)
  const result = { nodes: intercepts.nodes, edges: migrated.edges }
  layout(result)
  return result
}

/**
 * Conversation flows: graphs of nodes that react to messages. Plugins add node types with
 * `ctx.flows.defineNode()`; the flows bot plugin runs a bot's flows on its incoming messages.
 */
export class FlowService extends Service {
  static inject = ['storage', 'actions']

  private home: Context
  private types = new Map<string, NodeType & { plugin: string }>()
  /** The context that defined each node type, to tell which installed plugin adds it. */
  private typeFibers = new Map<string, Fiber>()
  private docs = new Map<string, FlowDocument>()
  private compiled = new Map<string, CompiledFlow>()
  private traces = new Map<string, RunTrace[]>()
  /** Chat, user and flow variables; saved in the database when the database plugin runs. */
  private variables = new VariableStore((error) => this.logger.warn('saving flow variables failed: %s', error))
  /** Tables flows keep their own data in; usable while the database plugin runs. */
  readonly tables: TableStore
  /** Resources such as a game client that one run at a time may use. */
  readonly locks = new ResourceLocks()
  /** Real runs on bots, going on and finished. */
  readonly runs = new RunStore((run) => this.home.emit('flows/activity', run), (error) => this.logger.warn('saving a flow run failed: %s', error))
  /** Bot contexts running the flows bot plugin, by bot id; event and schedule runs use them. */
  private runners = new Map<string, Context>()
  private enablingRunners = new Map<string, Promise<unknown>>()
  private waiters = new Set<Waiter>()
  /** Test runs paused at a breakpoint, by run id. */
  private paused = new Map<string, (action: PauseAction) => void>()
  /** `${flowId}|${nodeId}|${botId}` → when a schedule trigger last fired, and when it started being watched. */
  private fired = new Map<string, number>()
  private watched = new Map<string, number>()
  private personas?: PersonaResolver
  private chatContextEntries = new Set<ChatContextEntry>()
  private flowFilters = new Set<FlowFilter>()
  /** Where test runs are recorded, when the database plugin runs. */
  private testRuns?: Context['database']
  private saveUsageTimer?: ReturnType<typeof setTimeout>
  /** Daily quota counters, saved a moment after they change. */
  private usage = new MemoryUsage(() => {
    this.saveUsageTimer ??= setTimeout(() => {
      this.saveUsageTimer = undefined
      void this.saveUsage()
    }, 1000)
  })

  constructor(ctx: Context) {
    super(ctx, 'flows')
    this.home = ctx
    this.tables = new TableStore(ctx, () => this.recompile())
  }

  /** Flow lifecycle lines for the global log, tagged `flow` in the dashboard. Runs log inside each bot. */
  private get logger() {
    return this.home.logger('flow')
  }

  async *[Service.init]() {
    for (const key of await this.home.storage.list('flows')) {
      const doc = await this.home.storage.get<FlowDocument>(key)
      if (doc?.id) this.docs.set(doc.id, doc)
    }
    const today = localDay()
    for (const [key, counter] of Object.entries((await this.home.storage.get<Record<string, DailyCounter>>(USAGE_KEY)) ?? {})) {
      if (counter.day === today) this.usage.counters.set(key, counter)
    }
    yield this.home.effect(() => () => {
      if (!this.saveUsageTimer) return
      clearTimeout(this.saveUsageTimer)
      this.saveUsageTimer = undefined
      return this.saveUsage()
    }, 'flows usage')
    for (const type of builtinNodes) yield this.defineNode(type)
    yield this.defineNode(stopRunsNode(this.runs))
    await this.tables.load()
    for (const type of tableNodes(this.tables)) yield this.defineNode(type)
    // Flows saved before references replaced data connections, with renamed node types, or before
    // triggers said what they intercept (their old default kept the message from everything after).
    for (const doc of this.docs.values()) {
      const migrated = migrateDataEdges(doc.nodes, doc.edges, this.types)
      const renamed = migrated.nodes.some((node) => RENAMED_TYPES[node.type])
      const intercepts = migrateIntercept(migrated.nodes, doc.format !== FLOW_FORMAT)
      if (!migrated.changed && !renamed && !intercepts.changed && doc.format === FLOW_FORMAT) continue
      const nodes = intercepts.nodes.map((node) => (RENAMED_TYPES[node.type] ? { ...node, type: RENAMED_TYPES[node.type] } : node))
      const next = { ...doc, nodes, edges: migrated.edges, format: FLOW_FORMAT }
      this.docs.set(doc.id, next)
      await this.home.storage.set(`flows/${doc.id}`, next)
      this.logger.info('migrated flow %s to the current format', doc.id)
    }
    this.logger.info('loaded %d flow(s)', this.docs.size)
    this.home.inject(['model', 'database'], async (ctx) => {
      ctx.model.extend('flows_testrun', {
        id: 'unsigned', flow: 'string', at: 'double', source: 'string', passed: 'unsigned', failed: 'unsigned', uncovered: 'unsigned',
      }, { autoInc: true, indexes: [['flow', 'at']] })
      this.testRuns = ctx.database
      ctx.effect(() => () => {
        this.testRuns = undefined
      }, 'flows test runs')
      const detach = await this.variables.attach(ctx)
      ctx.effect(() => detach, 'flows variables')
      ctx.effect(() => this.tables.attach(ctx), 'flows tables')
      ctx.effect(() => this.runs.attach(ctx), 'flows runs')
    })
    yield* this.defineActions()
    // The Plugins page shows how many node types each plugin adds.
    this.home.inject(['manager'], (ctx) => {
      ctx.manager.defineProvides(() => [...this.typeFibers].map(([name, fiber]) => ({ kind: 'node' as const, name, fiber })))
    })
    yield this.home.effect(() => {
      const timer = setInterval(() => this.tick(), TICK)
      return () => clearInterval(timer)
    }, 'flows schedule')
    yield this.home.effect(() => () => {
      for (const waiter of this.waiters) waiter.resolve(undefined)
      this.waiters.clear()
      for (const answer of this.paused.values()) answer('stop')
    }, 'flows waiters')
  }

  // ---- node types ----

  /** Registers a node type. It is removed when the calling plugin unloads. */
  defineNode<C>(type: NodeType<C>) {
    const ctx = this.ctx
    return ctx.effect(() => {
      if (this.types.has(type.type)) throw new Error(`node type "${type.type}" is already defined`)
      this.types.set(type.type, { ...(type as NodeType), plugin: ctx.fiber.name })
      this.typeFibers.set(type.type, ctx.fiber)
      this.recompile()
      return () => {
        this.types.delete(type.type)
        this.typeFibers.delete(type.type)
        this.recompile()
      }
    }, `flows.defineNode(${type.type})`)
  }

  /** Lets the personas plugin say which persona a message gets, for LLM nodes. Removed when the caller unloads. */
  usePersonas(resolver: PersonaResolver) {
    return this.ctx.effect(() => {
      this.personas = resolver
      return () => {
        if (this.personas === resolver) this.personas = undefined
      }
    }, 'flows.usePersonas()')
  }

  /**
   * Adds rules, reference material and tools to the requests of "Ask the LLM" nodes (the LLM chat
   * flow among them), so a plugin can give the model what it knows about its domain without
   * calling the model itself. A bot plugin's context applies on its own bot; pass `bots` to choose.
   * A node leaves plugin contexts out when its "Plugin context" setting is off. Removed when the
   * caller unloads.
   */
  useChatContext(context: ChatContext, options: ChatContextOptions = {}) {
    const ctx = this.ctx
    const bot = ctx.get('bot') as { id: string } | undefined
    const bots = options.bots ?? (bot ? [bot.id] : undefined)
    for (const tool of context.tools ?? []) {
      if (!/^[\w-]{1,64}$/.test(tool.name)) throw new MushinError('invalid_input', `Tool name "${tool.name}" may only have letters, digits, "_" and "-"`)
    }
    const entry: ChatContextEntry = { plugin: ctx.fiber.name, context, ...(bots ? { bots } : {}) }
    return ctx.effect(() => {
      this.chatContextEntries.add(entry)
      return () => {
        this.chatContextEntries.delete(entry)
      }
    }, 'flows.useChatContext()')
  }

  /** The chat contexts plugins added for a bot, in the order they were added. */
  chatContexts(botId: string | undefined): ChatContextEntry[] {
    return [...this.chatContextEntries].filter((entry) => !entry.bots || (!!botId && entry.bots.includes(botId)))
  }

  /**
   * Lets a plugin keep some flows from answering a message, e.g. the companion plugin taking over
   * the chats where the LLM chat flow would otherwise reply. A flow is skipped when any filter
   * returns true. Only messages are filtered, not events or schedules. Removed when the caller unloads.
   */
  useFlowFilter(filter: FlowFilter) {
    return this.ctx.effect(() => {
      this.flowFilters.add(filter)
      return () => {
        this.flowFilters.delete(filter)
      }
    }, 'flows.useFlowFilter()')
  }

  private skipped(doc: FlowDocument, botId: string, session: FlowSession) {
    for (const filter of this.flowFilters) {
      try {
        if (filter(doc, { botId, session })) return true
      } catch (error) {
        this.ctx.logger('flows').warn('a flow filter failed: %s', error)
      }
    }
    return false
  }

  private personaFor(botId: string | undefined, session: FlowSession) {
    return () => this.personas?.forRun(botId, session)
  }

  /** Every node type with its schemas and ports, or only the named ones; an unknown name is an error. */
  nodeTypes(names?: string[]) {
    const unknown = names?.filter((name) => !this.types.has(name)) ?? []
    if (unknown.length) throw new MushinError('not_found', unknown.map((name) => unknownTypeMessage(name, this.types.values())).join(' '))
    const picked = names ? [...new Set(names)].map((name) => this.types.get(name)!) : [...this.types.values()]
    return picked.map((type) => ({
      type: type.type,
      kind: type.kind,
      category: type.category,
      title: type.title,
      description: type.description,
      plugin: type.plugin,
      configSchema: type.config ? toJsonSchema(type.config) : undefined,
      inputs: type.inputs ?? [],
      outputs: type.outputs ?? [],
      outputsFrom: type.outputsFrom,
      platforms: type.platforms,
      execIn: type.kind === 'action',
      execOut: type.kind === 'trigger' ? ['next'] : type.kind === 'action' ? type.execOut ?? ['next'] : [],
      execOutFrom: type.kind === 'action' ? type.execOutFrom : undefined,
      ...(type.restricted ? { restricted: true } : {}),
      ...(type.unavailable?.() ? { unavailable: type.unavailable() } : {}),
      ...(type.guide ? { guide: type.guide } : {}),
    }))
  }

  /**
   * One line per node type, for Fairy: every schema at once is far more than a model reads
   * (and more than a tool result holds), so it picks types here and asks `nodeTypes` for those.
   */
  nodeCatalog() {
    return [...this.types.values()].map((type) => {
      const unavailable = type.unavailable?.()
      return {
        type: type.type,
        category: type.category,
        title: titleOf(type),
        description: english(type.description ?? ''),
        ...(type.platforms ? { platforms: type.platforms } : {}),
        ...(type.restricted ? { restricted: true } : {}),
        ...(unavailable ? { unavailable: english(unavailable) } : {}),
      }
    })
  }

  /** The test runs the nodes' configs call for (see `testOptions` on node types), by node. */
  testOptions(nodes: { id: string; type: string; config?: Record<string, any> }[]) {
    return nodes.flatMap((node) => {
      const type = this.types.get(node.type)
      if (!type?.testOptions) return []
      try {
        const parsed = type.config ? type.config.safeParse(node.config ?? {}) : undefined
        return type.testOptions(parsed?.success ? parsed.data : node.config ?? {}).map((option) => ({ nodeId: node.id, ...option }))
      } catch (error) {
        this.logger.warn('test options of %s: %s', node.type, error)
        return []
      }
    })
  }

  /** Simulations and tests can execute editor-only nodes if their plugin allows it. */
  hasRestrictedNodes(id: string) {
    return this.get(id).nodes.some(node => this.types.get(node.type)?.restricted)
  }

  /**
   * Refuses agent changes to restricted nodes (such as terminal commands): new ones, and changed
   * config or inputs of existing ones. Removing them and moving them is fine.
   */
  private checkRestricted(nodes: NodeInput[] | undefined, before: FlowNode[], caller: 'fairy' | 'mcp') {
    const same = (a: unknown, b: unknown) => stableJson(a ?? {}) === stableJson(b ?? {})
    for (const node of nodes ?? []) {
      const type = this.types.get(node.type)
      if (!type?.restricted) continue
      const old = node.id ? before.find((item) => item.id === node.id) : undefined
      if (old && old.type === node.type && same(old.config, node.config) && same(old.inputs, node.inputs)) continue
      throw new MushinError('forbidden', `${caller === 'fairy' ? 'Fairy' : 'MCP'} cannot add or change "${node.type}" nodes${node.id ? ` (${node.id})` : ''}. Ask the user to do it in the flow editor.`)
    }
  }

  /** Checks every flow again, e.g. after a node type was added or became unavailable. */
  recompile() {
    this.compiled.clear()
    this.home.emit('flows/changed')
  }

  private compiledOf(doc: FlowDocument) {
    let compiled = this.compiled.get(doc.id)
    if (!compiled || compiled.doc !== doc) {
      compiled = compile(doc, this.types)
      this.compiled.set(doc.id, compiled)
    }
    return compiled
  }

  // ---- documents ----

  get(id: string) {
    const doc = this.docs.get(id)
    if (!doc) throw new MushinError('not_found', `No flow with id "${id}"`)
    return doc
  }

  describe(doc: FlowDocument) {
    return { ...doc, issues: this.issuesOf(doc), blocked: this.blockedIn(doc) }
  }

  /** Validation issues, commands another source also registers, and triggers that never run. */
  private issuesOf(doc: FlowDocument): FlowIssue[] {
    const blocked = this.blockedIn(doc).filter((slot) => slot.certain).map((slot): FlowIssue => ({
      severity: 'warning',
      nodeId: slot.nodeId,
      message: `"${slot.name}" never runs on ${this.botLabel(slot.botId)}: "${slot.blockedBy!.name}"${slot.blockedBy!.flowId === doc.id ? '' : ` of the flow "${slot.blockedBy!.flowName}"`} (priority ${slot.blockedBy!.priority}) answers first and does not pass the message on`,
    }))
    // A command that certainly never runs says so once, as blocked.
    const commands = this.commandIssues(doc).filter((issue) => !blocked.some((item) => item.nodeId === issue.nodeId))
    return [...this.compiledOf(doc).issues.map((issue) => this.explainUnknown(doc, issue)), ...commands, ...blocked]
  }

  /** Says which plugin to enable for a node type no loaded plugin provides, when a manifest claims it. */
  private explainUnknown(doc: FlowDocument, issue: FlowIssue): FlowIssue {
    if (!issue.nodeId || !issue.message.startsWith('Unknown node type')) return issue
    const type = doc.nodes.find((node) => node.id === issue.nodeId)?.type
    const entry = type ? this.home.get('manager')?.packageForNode(type) : undefined
    if (!entry) return issue
    const name = typeof entry.manifest.displayName === 'string' ? entry.manifest.displayName : entry.manifest.displayName?.en ?? entry.package
    return { ...issue, message: `The node type "${type}" comes from the plugin ${name} (${entry.package}); enable it on the plugins page to use this node`, plugin: entry.package }
  }

  private botLabel(botId: string) {
    try {
      return `the bot "${this.home.get('bots')?.get(botId).name ?? botId}"`
    } catch {
      return `the bot ${botId}`
    }
  }

  /** Each bot's triggers in the order a message reaches them; see `triggerOrder`. */
  triggersOn(botId: string): TriggerSlot[] {
    return triggerOrder(this.flowsOf(botId))
  }

  /** Triggers of a flow that an earlier trigger on one of its bots keeps from running, certainly or possibly. */
  private blockedIn(doc: FlowDocument) {
    if (doc.enabled === false) return []
    return doc.bots.flatMap((botId) => this.triggersOn(botId)
      .filter((slot) => slot.flowId === doc.id && slot.blockedBy)
      .map((slot) => ({ ...slot, botId })))
  }

  /**
   * The triggers on a bot that compete with one trigger: those an overlapping message also starts,
   * in the order they run, so the editor can reorder them.
   */
  competing(botId: string, flowId: string, nodeId: string, draft?: FlowDraft) {
    const flows = draft ? this.withDraft(botId, flowId, draft) : this.flowsOf(botId)
    const own = flows.find((flow) => flow.doc.id === flowId)?.nodes.get(nodeId)
    const slots = triggerOrder(flows)
    if (!own) return { triggers: slots.filter((slot) => slot.flowId === flowId && slot.nodeId === nodeId), plugins: this.pluginsAfter(botId) }
    const triggers = slots.filter((slot) => {
      if (slot.flowId === flowId && slot.nodeId === nodeId) return true
      const other = flows.find((flow) => flow.doc.id === slot.flowId)?.nodes.get(slot.nodeId)
      return !!other && (!!overlap(other, own) || !!overlap(own, other))
    })
    return { triggers, plugins: this.pluginsAfter(botId) }
  }

  /**
   * The bot's flows with one flow replaced by unsaved edits, so the editor can preview the order
   * before saving. The draft counts even with errors, and only if it still runs on the bot.
   */
  private withDraft(botId: string, flowId: string, draft: FlowDraft) {
    const saved = this.get(flowId)
    const doc: FlowDocument = {
      ...saved,
      nodes: migrateIntercept(draft.nodes.map(({ intercept, ...node }) => ({
        ...node,
        position: node.position ?? { x: 0, y: 0 },
        config: node.config ?? {},
        ...(intercept && intercept !== 'none' ? { intercept } : {}),
      })), false).nodes,
      edges: draft.edges.map((edge, index) => ({ ...edge, id: edge.id ?? `draft-${index}` })),
      bots: draft.bots ?? saved.bots,
    }
    const others = this.flowsOf(botId).filter((flow) => flow.doc.id !== flowId)
    if (!doc.bots.includes(botId) || doc.enabled === false) return others
    return [...others, compile(doc, this.types)].sort((a, b) => a.doc.createdAt - b.doc.createdAt)
  }

  /** Bot plugins that see messages after the flows, for the order list. */
  private pluginsAfter(botId: string) {
    try {
      return (this.home.get('bots')?.get(botId).plugins ?? [])
        .filter((entry) => entry.enabled && entry.package !== RUNNER_PACKAGE)
        .map((entry) => entry.package)
    } catch {
      return []
    }
  }

  /**
   * Puts triggers in this order on their bots by rewriting their priorities: the first one gets
   * the highest. Only the listed triggers change.
   */
  async setTriggerOrder(order: { flowId: string; nodeId: string }[]) {
    const found = order.map(({ flowId, nodeId }) => {
      const doc = this.get(flowId)
      const node = doc.nodes.find((item) => item.id === nodeId)
      if (!node) throw new MushinError('not_found', `No node "${nodeId}" in the flow "${doc.name}"`)
      return { doc, node }
    })
    const top = Math.max(order.length - 1, ...found.map(({ node }) => node.priority ?? 0))
    const changed = new Map<string, FlowDocument>()
    found.forEach(({ doc, node }, index) => {
      const priority = top - index
      if ((node.priority ?? 0) === priority) return
      const next = changed.get(doc.id) ?? { ...doc, nodes: doc.nodes.map((item) => ({ ...item })) }
      const target = next.nodes.find((item) => item.id === node.id)!
      if (priority) target.priority = priority
      else delete target.priority
      changed.set(doc.id, next)
    })
    for (const doc of changed.values()) await this.save(doc)
    if (changed.size) this.logger.info('reordered %d trigger(s) in %d flow(s)', order.length, changed.size)
    return order.map(({ flowId, nodeId }) => ({ flowId, nodeId, priority: this.get(flowId).nodes.find((node) => node.id === nodeId)?.priority ?? 0 }))
  }

  /** The commands a flow's command nodes register on a bot; skipped nodes register none. */
  private commandsOf(doc: FlowDocument, botId: string): CommandEntry[] {
    return doc.nodes.flatMap((node) => {
      if (node.type !== 'trigger.command' || node.skip) return []
      const config = this.compiledOf(doc).nodes.get(node.id)?.config ?? node.config
      const name = commandName(config.name)
      if (!name) return []
      return [{
        name,
        aliases: (Array.isArray(config.aliases) ? config.aliases : []).map(commandName).filter(Boolean),
        ...(config.description ? { description: String(config.description) } : {}),
        ...(Array.isArray(config.args) && config.args.length ? { args: config.args as CommandArg[] } : {}),
        ...(Array.isArray(config.prefixes) && config.prefixes.filter(Boolean).length ? { prefixes: (config.prefixes as string[]).filter(Boolean) } : {}),
        ...(config.showInHelp === false ? { hidden: true } : {}),
        ...(config.permission === 'admin' || config.permission === 'master' ? { permission: config.permission as 'admin' | 'master' } : {}),
        ...(node.priority ? { priority: node.priority } : {}),
        botId,
        source: { kind: 'flow' as const, id: doc.id, name: doc.name, nodeId: node.id },
      }]
    })
  }

  /** Commands of the flows that run on a bot, for its `/help` and command list. */
  commandsOn(botId: string) {
    return this.flowsOf(botId).flatMap((compiled) => this.commandsOf(compiled.doc, botId))
  }

  private commandIssues(doc: FlowDocument): FlowIssue[] {
    if (doc.enabled === false) return []
    const bots = this.home.get('bots')
    const issues: FlowIssue[] = []
    const seen = new Set<string>()
    for (const botId of doc.bots) {
      const mine = this.commandsOf(doc, botId)
      if (!mine.length) continue
      // Other flows on the bot, even ones that cannot run yet, and commands from plugins and the bot itself.
      const others = [
        ...[...this.docs.values()].filter((other) => other.id !== doc.id && other.bots.includes(botId) && other.enabled !== false).flatMap((other) => this.commandsOf(other, botId)),
        ...(bots?.commands(botId).filter((entry) => entry.source.kind !== 'flow' && entry.source.kind !== 'builtin') ?? []),
      ]
      for (const entry of mine) {
        const names = [entry.name, ...(entry.aliases ?? [])]
        const clash = [...mine.filter((item) => item !== entry), ...others].find((other) => names.some((name) => commandMatches(other, name)))
        if (!clash) continue
        const key = `${entry.source.nodeId}|${clash.source.id}|${clash.source.nodeId ?? ''}`
        if (seen.has(key)) continue
        seen.add(key)
        const where = clash.source.kind === 'flow' && clash.source.id === doc.id ? 'another node of this flow' : clash.source.kind === 'flow' ? `the flow "${clash.source.name}"` : `the plugin ${clash.source.name}`
        issues.push({ severity: 'warning', nodeId: entry.source.nodeId, message: `The command /${entry.name} is also registered by ${where} on the same bot; only one of them answers` })
      }
    }
    return issues
  }

  list() {
    return [...this.docs.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((doc) => {
        const issues = this.issuesOf(doc)
        const blocked = this.blockedIn(doc).filter((slot) => slot.certain)
        const triggers = this.compiledOf(doc).triggers.filter((id) => !doc.nodes.find((node) => node.id === id)?.skip)
        return {
          id: doc.id,
          name: doc.name,
          description: doc.description,
          adapter: doc.adapter,
          bots: doc.bots,
          enabled: doc.enabled !== false,
          source: doc.source,
          nodes: doc.nodes.length,
          errors: issues.filter((issue) => issue.severity === 'error').length,
          warnings: issues.filter((issue) => issue.severity === 'warning').length,
          // `all`: on some bot, none of the flow's triggers can run; `some`: a few cannot.
          blocked: !blocked.length ? undefined : doc.bots.some((bot) => triggers.length && triggers.every((id) => blocked.some((slot) => slot.botId === bot && slot.nodeId === id))) ? 'all' : 'some',
          triggers: this.compiledOf(doc).triggers.flatMap((id) => {
            const entry = this.compiledOf(doc).nodes.get(id)!
            return entry.type?.kind === 'trigger' ? [{ id, type: entry.node.type, source: entry.type.source ?? 'message', summary: entry.node.label || triggerSummary(entry), skip: !!entry.node.skip }] : []
          }),
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
        }
      })
  }

  private async save(doc: FlowDocument) {
    doc.updatedAt = Date.now()
    this.docs.set(doc.id, doc)
    this.compiled.delete(doc.id)
    await this.home.storage.set(`flows/${doc.id}`, doc)
    this.home.emit('flows/changed')
  }

  /** Checks the bot ids and turns on the flows bot plugin where it is not on yet. */
  private async attach(botIds: string[]) {
    const bots = this.home.get('bots')
    if (!botIds.length) return
    if (!bots) throw new MushinError('unavailable', 'The bots plugin is not running')
    for (const id of botIds) {
      // A concurrent flow can see enabled=true while the bot is still saving and loading its runner.
      let pending = this.enablingRunners.get(id)
      if (!pending) {
        if (bots.get(id).plugins.some(entry => entry.package === RUNNER_PACKAGE && entry.enabled)) continue
        pending = bots.enablePlugin(id, RUNNER_PACKAGE).finally(() => this.enablingRunners.delete(id))
        this.enablingRunners.set(id, pending)
      }
      await pending
    }
  }

  async create(input: { name: string; description?: string; adapter?: string; bots?: string[]; enabled?: boolean; nodes?: NodeInput[]; edges?: EdgeInput[]; groups?: GroupInput[]; source?: FlowSource }) {
    const { nodes, edges } = normalize(input.nodes ?? [], input.edges ?? [], this.types)
    const groups = normalizeGroups(input.groups ?? [], nodes)
    const now = Date.now()
    const doc: FlowDocument = {
      id: randomId(),
      name: input.name,
      ...(input.description ? { description: input.description } : {}),
      ...(input.adapter ? { adapter: input.adapter } : {}),
      bots: input.bots ?? [],
      ...(input.enabled === false ? { enabled: false } : {}),
      ...(input.source ? { source: input.source } : {}),
      nodes,
      edges,
      ...(groups.length ? { groups } : {}),
      format: FLOW_FORMAT,
      createdAt: now,
      updatedAt: now,
    }
    await this.attach(doc.bots)
    await this.save(doc)
    this.logger.info('created flow %s', this.label(doc))
    return this.describe(doc)
  }

  async update(id: string, patch: Partial<{ name: string; description: string; adapter: string; bots: string[]; enabled: boolean; source: FlowSource; nodes: NodeInput[]; edges: EdgeInput[]; groups: GroupInput[] }>) {
    const doc: FlowDocument = { ...this.get(id), format: FLOW_FORMAT }
    if (patch.name !== undefined) doc.name = patch.name
    if (patch.description !== undefined) doc.description = patch.description
    if (patch.adapter !== undefined) {
      if (patch.adapter) doc.adapter = patch.adapter
      else delete doc.adapter
    }
    if (patch.nodes !== undefined || patch.edges !== undefined) {
      const normalized = normalize(patch.nodes ?? doc.nodes, patch.edges ?? doc.edges, this.types)
      doc.nodes = normalized.nodes
      doc.edges = normalized.edges
    }
    if (patch.groups !== undefined || patch.nodes !== undefined) {
      const groups = normalizeGroups(patch.groups ?? doc.groups ?? [], doc.nodes)
      if (groups.length) doc.groups = groups
      else delete doc.groups
    }
    if (patch.source !== undefined) doc.source = patch.source
    if (patch.enabled !== undefined) {
      if (patch.enabled) delete doc.enabled
      else doc.enabled = false
    }
    if (patch.bots !== undefined) {
      await this.attach(patch.bots.filter((bot) => !doc.bots.includes(bot)))
      doc.bots = patch.bots
    }
    await this.save(doc)
    if (patch.enabled !== undefined) this.logger.info('%s flow %s', patch.enabled ? 'enabled' : 'disabled', this.label(doc))
    else this.logger.info('saved flow %s', this.label(doc))
    if (patch.nodes !== undefined || patch.edges !== undefined) void this.autoRunTests(id)
    return this.describe(doc)
  }

  async remove(id: string) {
    const doc = this.get(id)
    this.docs.delete(id)
    this.compiled.delete(id)
    this.traces.delete(id)
    await this.home.storage.delete(`flows/${id}`)
    await this.home.storage.delete(testsKey(id))
    await this.variables.removeFlow(id).catch((error) => this.logger.warn('removing the variables of flow %s failed: %s', id, error))
    await this.runs.removeFlow(id).catch((error) => this.logger.warn('removing the runs of flow %s failed: %s', id, error))
    this.home.emit('flows/changed')
    this.logger.info('deleted flow %s', this.label(doc))
    return { deleted: id }
  }

  /** Log lines name a flow by its id; the dashboard links it to the flow. */
  private label(doc: FlowDocument) {
    return doc.id
  }

  private async saveUsage() {
    const today = localDay()
    const current = Object.fromEntries([...this.usage.counters].filter(([, counter]) => counter.day === today))
    await this.home.storage.set(USAGE_KEY, current).catch((error) => this.logger.warn('saving daily quotas failed: %s', error))
  }

  // ---- running ----

  private varsFor(flowId: string, botId: string, session: FlowSession): Pick<Variables, 'get' | 'set'> {
    const slotOf = (scope: VariableScope) => ({
      flow: flowId,
      bot: botId,
      scope: scope === 'run' ? 'flow' as const : scope,
      target: scope === 'chat' ? channelKey(session.channel) : scope === 'user' ? session.user.id : '',
    })
    return {
      get: (scope, name) => this.variables.get(slotOf(scope), name),
      set: (scope, name, value) => this.variables.set(slotOf(scope), name, value),
    }
  }

  private record(trace: RunTrace) {
    const list = this.traces.get(trace.flowId) ?? []
    list.push(trace)
    if (list.length > TRACE_LIMIT) list.splice(0, list.length - TRACE_LIMIT)
    this.traces.set(trace.flowId, list)
    this.home.emit('flows/run', trace)
  }

  /** The bot behind a runner context, as nodes see it. */
  private flowBot(ctx: Context): FlowBot {
    const bot = ctx.bot
    return {
      id: bot.id,
      platform: bot.platform,
      selfId: bot.selfId,
      call: (action, params) => bot.call(action, params),
      send: (channel, content) => bot.send(channel, content),
      history: this.historyOf(bot.id),
      quote: (channel, id, cachedOnly) => bot.quote(channel, id, cachedOnly),
      media: (segment, options) => bot.media(segment, options),
    }
  }

  /** A chat's recent messages on a bot, from its message log; with `until`, only those up to that time. */
  private historyOf(botId: string, until?: number): NonNullable<FlowBot['history']> {
    return async (channel, limit) => {
      const records = await this.home.get('bots')?.messages(botId, { channel: channel.id, limit: Math.min(limit * 3, 500), ...(until ? { before: until + 1 } : {}) }) ?? []
      return records
        .filter((record) => record.channel.type === channel.type && record.channel.fromGroup === channel.fromGroup && (!until || record.timestamp <= until))
        .slice(-limit)
        .map((record): ChatLine => ({
          direction: record.direction,
          user: record.user,
          text: lineText(record.segments),
          segments: record.segments,
          ...(record.messageId ? { messageId: record.messageId } : {}),
        }))
    }
  }

  /**
   * A real message of a bot as a test session: who sent it, where, its segments and command, and
   * whether it mentions the bot. Test runs from it read the chat's history up to that message.
   */
  async sampleSession(botId: string, recordId: string, channel?: string) {
    const bots = this.home.get('bots')
    if (!bots) throw new MushinError('unavailable', 'The bots plugin is not running')
    const records = await bots.messages(botId, { limit: 500, ...(channel ? { channel } : {}) })
    const record = records.find((item) => item.id === recordId)
    if (!record) throw new MushinError('not_found', `No message "${recordId}" in the recent messages of this bot`)
    const runtime = bots.bot(botId)
    const selfId = runtime?.selfId
    const text = lineText(record.segments, selfId)
    const command = runtime?.parseCommand(text) ?? splitCommand(text, bots.get(botId).commands?.prefixes?.filter(Boolean).length ? bots.get(botId).commands!.prefixes : undefined)
    const permissions = this.home.get('permissions') as { roleOf(botId: string, userId: string): BotRole } | undefined
    return {
      record,
      selfId,
      role: permissions?.roleOf(botId, record.user.id) ?? 'user',
      session: {
        text,
        segments: record.segments,
        user: record.user,
        channel: record.channel,
        isDirect: record.channel.type === 'private',
        mentioned: record.segments.some((segment) => segment.type === 'at' && !!selfId && String(segment.data.qq) === selfId),
        ...(record.messageId ? { messageId: record.messageId } : {}),
        record: { id: record.id },
        ...(command ? { command } : {}),
      },
    }
  }

  private environment(ctx: Context, docId: string, session: FlowSession): RunEnvironment {
    const botId = ctx.bot.id
    return {
      session,
      vars: this.varsFor(docId, botId, session),
      llm: ctx.get('llm') as LlmLike | undefined,
      provider: ctx.bot.record.provider,
      logger: ctx.logger('flows'),
      botId,
      bot: this.flowBot(ctx),
      waitForMessage: (options, origin, signal) => this.waitFor(botId, origin, options, signal),
      onStep: this.onStep,
      persona: this.personaFor(botId, session),
      chatContexts: () => this.chatContexts(botId),
      usage: this.usage,
    }
  }

  private onStep = (step: RunStep) => this.home.emit('flows/step', step)

  private flowsOf(botId: string) {
    return [...this.docs.values()]
      .filter((doc) => doc.bots.includes(botId) && doc.enabled !== false)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((doc) => this.compiledOf(doc))
      .filter((compiled) => compiled.runnable)
  }

  /** Called by the flows bot plugin: event and schedule runs on this bot go through `ctx`. */
  useRunner(ctx: Context) {
    const botId = ctx.bot.id
    return ctx.effect(() => {
      this.runners.set(botId, ctx)
      this.logger.info('runner started on bot %s; %d flow(s) attached', botId, this.flowsOf(botId).length)
      return () => {
        if (this.runners.get(botId) === ctx) this.runners.delete(botId)
        this.logger.info('runner stopped on bot %s', botId)
        for (const waiter of this.waiters) {
          if (waiter.botId !== botId) continue
          this.waiters.delete(waiter)
          waiter.resolve(undefined)
        }
      }
    }, 'flows.useRunner()')
  }

  /** Resolves with the next matching message in the chat, or nothing after `seconds`. */
  private waitFor(botId: string, origin: FlowSession, options: WaitOptions, signal?: AbortSignal) {
    return new Promise<FlowSession | undefined>((resolve) => {
      // A stopped run stops waiting, so the next message is not kept from everything else.
      const abort = () => waiter.resolve(undefined)
      const waiter: Waiter = {
        botId,
        channel: channelKey(origin.channel),
        userId: options.who === 'sender' ? origin.user.id : undefined,
        resolve: (session) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          this.waiters.delete(waiter)
          resolve(session)
        },
      }
      const timer = setTimeout(() => waiter.resolve(undefined), options.seconds * 1000)
      if (signal?.aborted) return waiter.resolve(undefined)
      signal?.addEventListener('abort', abort, { once: true })
      this.waiters.add(waiter)
    })
  }

  /** Hands a message to the oldest run waiting for it. Returns true when one took it. */
  private deliverToWaiter(botId: string, session: FlowSession) {
    for (const waiter of this.waiters) {
      if (waiter.botId !== botId || waiter.channel !== channelKey(session.channel)) continue
      if (waiter.userId !== undefined && waiter.userId !== session.user.id) continue
      waiter.resolve(session)
      return true
    }
    return false
  }

  /**
   * Runs every flow attached to the calling bot. Called by the flows bot plugin from the bot's context.
   * A message a waiting run is expecting goes to that run only.
   */
  async dispatch(ctx: Context, session: FlowSession) {
    const botId = ctx.bot.id
    if (this.deliverToWaiter(botId, session)) return { consumed: true }
    const runs = this.flowsOf(botId)
      .filter((compiled) => !this.skipped(compiled.doc, botId, session))
      .map((compiled) => ({ compiled, env: this.environment(ctx, compiled.doc.id, session) }))
    return this.runOrdered(runs)
  }

  /**
   * Runs the triggers a message or event starts across a bot's flows, highest priority first (ties:
   * older flow first, then canvas order). A trigger that intercepts stops the later ones of its
   * flow (`flow`) or of every flow (`flows`, `global`); `global` also keeps the message from the
   * bot's built-in commands and plugins.
   */
  private async runOrdered(runs: { compiled: CompiledFlow; env: RunEnvironment }[]) {
    const matches: { compiled: CompiledFlow; env: RunEnvironment; match: TriggerMatch }[] = []
    for (const run of runs) {
      for (const match of matchTriggers(run.compiled, run.env)) matches.push({ ...run, match })
    }
    // Array sort is stable, so ties keep flow order and each flow's own order.
    matches.sort((a, b) => triggerPriority(b.compiled.nodes.get(b.match.nodeId)!) - triggerPriority(a.compiled.nodes.get(a.match.nodeId)!))
    let consumed = false
    const closed = new Set<string>()
    for (const { compiled, env, match } of matches) {
      if (closed.has(compiled.doc.id)) continue
      await this.execute(compiled, { ...env, matched: match })
      const intercept = interceptOf(compiled.nodes.get(match.nodeId)!)
      if (intercept === 'flow') closed.add(compiled.doc.id)
      if (intercept === 'flows' || intercept === 'global') {
        consumed = intercept === 'global'
        break
      }
    }
    return { consumed }
  }

  /** Runs a flow on a bot, tracked in the run list from the moment a trigger matches. */
  private async execute(compiled: CompiledFlow, env: RunEnvironment) {
    const controller = new AbortController()
    let runId: string | undefined
    const nodeOf = (id: string) => {
      const entry = compiled.nodes.get(id)
      const node = entry?.node
      const long = entry?.type?.kind === 'action' && entry.type.long
      return { id, type: node?.type ?? '', ...(node?.label ? { label: node.label } : {}), ...(long ? { long: true } : {}) }
    }
    const { session } = env
    const result = await runFlow(compiled, {
      ...env,
      cancel: controller.signal,
      locks: this.locks,
      onQueue: (waiting) => {
        if (runId) this.runs.update(runId, { status: waiting ? 'queued' : 'running' })
      },
      onStart: (trace) => {
        runId = trace.id
        const trigger = compiled.nodes.get(env.matched?.nodeId ?? '')?.node
        env.logger.info('flow "%s" (%s) started%s', compiled.doc.name, compiled.doc.id, trigger ? ` by ${trigger.label ?? trigger.type}` : '')
        this.runs.start({
          id: trace.id,
          flowId: compiled.doc.id,
          flowName: compiled.doc.name,
          botId: env.botId!,
          source: env.scheduled ? 'schedule' : env.event ? 'event' : 'message',
          text: trace.text,
          ...(session.user.id ? { user: { id: session.user.id, ...(session.user.name ? { name: session.user.name } : {}) } } : {}),
          ...(session.channel.id ? { channel: channelKey(session.channel) } : {}),
          ...(session.record?.id && !env.event && !env.scheduled ? { message: session.record.id } : {}),
        }, trace, controller)
      },
      onStep: (step) => {
        env.onStep?.(step)
        if (runId && step.status !== 'skipped') this.runs.update(runId, { node: nodeOf(step.nodeId) })
      },
      ...(env.waitForMessage
        ? {
            waitForMessage: async (options: WaitOptions, origin: FlowSession, signal?: AbortSignal) => {
              if (runId) this.runs.update(runId, { status: 'waiting' })
              try {
                return await env.waitForMessage!(options, origin, signal)
              } finally {
                if (runId) this.runs.update(runId, { status: 'running' })
              }
            },
          }
        : {}),
    })
    if (runId) this.runs.finish(runId)
    if (result.matched && !result.trace.error) {
      const steps = result.trace.steps.length
      env.logger.info('flow "%s" (%s) finished in %dms, %d step(s)%s', compiled.doc.name, compiled.doc.id, Date.now() - result.trace.at, steps,
        result.trace.replies.length ? `, ${result.trace.replies.length} repl${result.trace.replies.length === 1 ? 'y' : 'ies'}` : '')
    }
    if (result.matched) this.record(result.trace)
    return result
  }

  /** A session for a run that no message started; sending goes to `channel`. */
  private botSession(ctx: Context, channel: ChannelInfo | undefined, user: UserInfo | undefined, messageId?: string): FlowSession {
    const send = (content: Parameters<FlowSession['send']>[0]) => {
      if (!channel?.id) throw new FlowError('This run has no chat to send to')
      return ctx.bot.send(channel, content)
    }
    return {
      text: '',
      segments: [],
      user: user ?? { id: '' },
      channel: channel ?? { type: 'private', id: user?.id ?? '' },
      isDirect: channel?.type !== 'group',
      mentioned: false,
      ...(messageId ? { messageId } : {}),
      send,
      reply: send,
    }
  }

  /** Runs the event triggers of the calling bot's flows. Events without a normalized name are ignored. */
  async dispatchEvent(ctx: Context, event: BotEvent) {
    if (!event.name) return
    const botId = ctx.bot.id
    const flowEvent: FlowEvent = { name: event.name, data: event.data ?? {}, ...(event.message ? { message: event.message } : {}) }
    const channel = event.channel ?? (event.user?.id ? { type: 'private' as const, id: event.user.id } : undefined)
    const session = this.botSession(ctx, channel, event.user, event.message?.id)
    await this.runOrdered(this.flowsOf(botId).map((compiled) => ({ compiled, env: { ...this.environment(ctx, compiled.doc.id, session), event: flowEvent } })))
  }

  /** Fires schedule triggers that are due. Runs on a timer; tests call it with a fixed time. */
  async tick(now = new Date()) {
    const runs: Promise<unknown>[] = []
    for (const [botId, ctx] of this.runners) {
      if (ctx.bot.status !== 'online') continue
      for (const compiled of this.flowsOf(botId)) {
        for (const id of compiled.triggers) {
          const entry = compiled.nodes.get(id)!
          if (entry.type?.kind !== 'trigger' || entry.type.source !== 'schedule' || !entry.type.due) continue
          const key = `${compiled.doc.id}|${id}|${botId}`
          if (!this.watched.has(key)) this.watched.set(key, now.getTime())
          if (!entry.type.due(entry.config, { now, last: this.fired.get(key), since: this.watched.get(key)! })) continue
          this.fired.set(key, now.getTime())
          const target = scheduleTarget(entry.config)
          const session = this.botSession(ctx, target, undefined)
          runs.push(this.execute(compiled, { ...this.environment(ctx, compiled.doc.id, session), scheduled: { nodeId: id, now } }))
        }
      }
    }
    await Promise.all(runs)
  }

  /**
   * Sends a made-up message (or event, or schedule tick) through a flow without a bot; replies and
   * platform calls are collected, not made. `replies` answer the flow's waits for a reply, in order.
   */
  async test(id: string | FlowDocument, input: TestInput, options: TestOptions = {}) {
    const doc = typeof id === 'string' ? this.get(id) : id
    if (input.nodeId && !doc.nodes.some((node) => node.id === input.nodeId)) {
      throw new MushinError('not_found', `No node with id "${input.nodeId}" in this flow`)
    }
    if (input.schedule && doc.nodes.find((node) => node.id === input.schedule)?.type !== 'trigger.schedule') {
      throw new MushinError('not_found', `No schedule trigger with id "${input.schedule}" in this flow`)
    }
    if (input.override && !doc.nodes.some((node) => node.id === input.override!.nodeId)) {
      throw new MushinError('not_found', `No node with id "${input.override.nodeId}" in this flow`)
    }
    const compiled = input.override
      ? compile({ ...doc, nodes: doc.nodes.map((node) => (node.id === input.override!.nodeId ? { ...node, config: input.override!.config } : node)) }, this.types)
      : typeof id === 'string' ? this.compiledOf(doc) : compile(doc, this.types)
    const sample = input.sample ? await this.sampleSession(input.sample.bot, input.sample.id, input.sample.channel) : undefined
    const text = sample ? sample.session.text : input.text ?? ''
    const data = input.event?.data ?? {}
    const user: UserInfo = input.event
      ? { id: String(data.user_id ?? data.operator_id ?? '10000'), name: input.userName || undefined }
      : { id: input.userId || '10000', name: input.userName || 'Tester' }
    const channel: ChannelInfo = input.event
      ? (data.group_id ? { type: 'group', id: String(data.group_id) } : { type: 'private', id: user.id })
      : input.private ? { type: 'private', id: user.id } : { type: 'group', id: input.groupId || 'test' }
    const prefixes = (() => {
      try {
        return this.home.get('bots')?.get(doc.bots[0])?.commands?.prefixes
      } catch {}
    })()
    const command = text ? splitCommand(text, prefixes?.length ? prefixes : undefined) : undefined
    const session: FlowSession = sample
      ? {
          ...sample.session,
          ...testRoles(input.role ?? sample.role, sample.session.isDirect ? undefined : input.groupRole ?? groupRoleOf(sample.session.user.role)),
          send: async () => undefined,
          reply: async () => undefined,
        }
      : {
          text,
          segments: text ? [seg.text(text)] : [],
          user,
          channel,
          isDirect: channel.type === 'private',
          mentioned: !!input.mentioned,
          ...(command ? { command } : {}),
          ...testRoles(input.role ?? (input.admin ? 'admin' : 'user'), channel.type === 'group' ? input.groupRole : undefined),
          send: async () => undefined,
          reply: async () => undefined,
        }
    const replies = [...(input.replies ?? [])]
    // A sample reads its chat's real history; sends and platform calls are still only recorded.
    const sampleBot: FlowBot | undefined = sample && input.sample
      ? {
          id: input.sample.bot,
          platform: this.home.get('bots')?.get(input.sample.bot).adapter.type ?? 'test',
          selfId: sample.selfId,
          call: async () => null,
          send: async () => undefined,
          history: this.historyOf(input.sample.bot, sample.record.timestamp),
          media: async (segment, options) => this.home.get('bots')?.bot(input.sample!.bot)?.media(segment, options),
        }
      : undefined
    const result = await runFlow(compiled, {
      session,
      vars: options.vars ?? this.varsFor(doc.id, 'test', session),
      llm: options.llm ?? this.home.get('llm') as LlmLike | undefined,
      logger: this.home.logger('flows'),
      test: true,
      ...(options.usage ? { usage: options.usage } : {}),
      ...(sampleBot ? { bot: sampleBot } : {}),
      stopAt: input.nodeId,
      ...(options.record === false ? {} : { onStep: this.onStep }),
      ...(input.breakpoints?.length ? { breakpoints: new Set(input.breakpoints), onPause: (pause: PauseInfo) => this.pause(doc.id, pause) } : {}),
      persona: this.personaFor(input.sample?.bot ?? doc.bots[0], session),
      chatContexts: () => this.chatContexts(input.sample?.bot ?? doc.bots[0]),
      ...(input.event ? { event: { name: input.event.name, data } } : {}),
      ...(input.schedule ? { scheduled: { nodeId: input.schedule, now: new Date() } } : {}),
      waitForMessage: async (_options, origin) => {
        const reply = replies.shift()
        if (reply === undefined) return undefined
        return { ...origin, text: reply, segments: [seg.text(reply)], send: origin.send, reply: origin.reply }
      },
    })
    if (options.record !== false) this.record(result.trace)
    return { matched: result.matched, consumed: result.consumed, trace: result.trace, issues: typeof id === 'string' ? this.issuesOf(doc) : [] }
  }

  private guides = new Map<string, { type: NodeType; result: Promise<GuideRun | undefined> }>()

  /**
   * A node type's tutorial example, run once as a test: the flow it shows and the steps the run
   * took, for the editor's hover animation. Nothing when the type has no example.
   */
  guide(typeId: string) {
    const type = this.types.get(typeId)
    if (!type) throw new MushinError('not_found', unknownTypeMessage(typeId, this.types.values()))
    const cached = this.guides.get(typeId)
    if (cached?.type === type) return cached.result
    const result = this.runGuide(type).catch((error) => {
      this.home.logger('flows').warn('guide example of %s failed: %s', typeId, (error as Error).message)
      return undefined
    })
    this.guides.set(typeId, { type, result })
    return result
  }

  private async runGuide(type: NodeType): Promise<GuideRun | undefined> {
    const example = type.guide?.example
    if (!example) return
    const nodes: FlowNode[] = example.nodes.map((node, index) => ({
      id: node.id,
      type: node.type,
      position: { x: index * 200, y: 0 },
      config: node.config ?? {},
      ...(node.inputs ? { inputs: node.inputs } : {}),
    }))
    const edges: FlowEdge[] = example.edges.map(([source, target, exec], index) => ({
      id: `e${index}`, source, sourceHandle: `exec:${exec ?? 'next'}`, target, targetHandle: 'exec',
    }))
    const now = Date.now()
    const doc: FlowDocument = { id: `guide:${type.type}`, name: type.type, bots: [], nodes, edges, createdAt: now, updatedAt: now }
    const short = (value: unknown): unknown => {
      if (typeof value === 'string') return value.length > 80 ? `${value.slice(0, 80)}…` : value
      if (Array.isArray(value)) return value.length > 4 ? `[${value.length}]` : value.map(short)
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 6).map(([key, item]) => [key, short(item)]))
      return value
    }
    // One message, or a few in a row that share variables, so cooldowns and counters show both ways.
    const vars = scratchVars([])
    const llm = mockLlm(example.llm ?? [])
    const usage = new MemoryUsage()
    const passes: GuidePass[] = []
    for (const [index, input] of [example.input, ...(example.repeat ?? [])].entries()) {
      const result = await this.test(doc, {
        ...input,
        ...(index === 0 && example.replies ? { replies: example.replies } : {}),
      } as TestInput, { llm, record: false, vars, usage })
      passes.push({
        input: { text: input.text ?? '', userName: input.userName ?? 'Tester', userId: input.userId ?? '10000', private: !!input.private, ...(input.role ? { role: input.role } : {}) },
        matched: result.matched,
        steps: result.trace.steps.map((step) => ({
          nodeId: step.nodeId,
          ...(step.exec ? { exec: step.exec } : {}),
          ...(step.inputs ? { inputs: short(step.inputs) as Record<string, unknown> } : {}),
          ...(step.outputs ? { outputs: short(step.outputs) as Record<string, unknown> } : {}),
          ...(step.error ? { error: step.error } : {}),
        })),
        replies: result.trace.replies,
        ...(result.trace.error ? { error: result.trace.error } : {}),
      })
    }
    return {
      nodes: nodes.map(({ id, type: nodeType, config, inputs }) => ({ id, type: nodeType, config, ...(inputs ? { inputs } : {}) })),
      edges: example.edges,
      ...passes[0],
      passes,
      waits: example.replies ?? [],
    }
  }

  /**
   * How a flow's triggers take a real message, without running anything: which ones it starts
   * (or answers with a usage reply), their outputs, and the `sys` values. `nodes` checks unsaved
   * edits of the flow's nodes.
   */
  async sampleMatch(id: string, sample: { bot: string; id: string; channel?: string }, nodes?: { id: string; type: string; config?: Record<string, any>; skip?: boolean; priority?: number }[]) {
    const saved = this.get(id)
    const compiled = nodes
      ? compile({ ...saved, nodes: nodes.map((node) => ({ position: { x: 0, y: 0 }, ...node, config: node.config ?? {} })) }, this.types)
      : this.compiledOf(saved)
    const found = await this.sampleSession(sample.bot, sample.id, sample.channel)
    const session: FlowSession = {
      ...found.session,
      ...testRoles(found.role, found.session.isDirect ? undefined : groupRoleOf(found.session.user.role)),
      send: async () => undefined,
      reply: async () => undefined,
    }
    const matches = matchTriggers(compiled, { session, vars: scratchVars([]) as Variables })
    return {
      message: { text: found.session.text, user: found.record.user, channel: found.record.channel, at: found.record.timestamp },
      role: found.role,
      sys: sysValues(session),
      triggers: [...compiled.triggers].map((nodeId) => {
        const match = matches.find((item) => item.nodeId === nodeId)
        if (!match) return { nodeId, matched: false }
        if (match.outputs instanceof TriggerReply) return { nodeId, matched: false, reply: match.outputs.reply }
        return { nodeId, matched: true, outputs: match.outputs }
      }),
    }
  }

  /**
   * What an ai.chat node would send, without calling the model: the flow runs as a test up to the
   * node (earlier LLM nodes get a placeholder answer) and the node's messages are returned, each
   * with the prompt block it came from. `config` previews unsaved edits of the node.
   */
  async preview(id: string, nodeId: string, input: Omit<TestInput, 'nodeId' | 'override' | 'breakpoints'>, config?: Record<string, any>) {
    const doc = this.get(id)
    const node = doc.nodes.find((item) => item.id === nodeId)
    if (!node) throw new MushinError('not_found', `No node with id "${nodeId}" in this flow`)
    if (node.type !== 'ai.chat') throw new MushinError('invalid_input', 'Only LLM nodes (ai.chat) have a prompt to preview')
    const result = await this.test(id, { ...input, nodeId, ...(config ? { override: { nodeId, config } } : {}) }, { llm: mockLlm([]), record: false, vars: scratchVars([]) })
    const step = result.trace.steps.find((item) => item.nodeId === nodeId)
    return {
      reached: !!step,
      matched: result.matched,
      messages: (step?.outputs?.sent ?? []) as unknown[],
      error: step?.error ?? result.trace.error,
      path: result.trace.steps.map((item) => item.nodeId),
    }
  }

  /** Waits for flows.debug to say how a paused test run goes on; it stops after `PAUSE_LIMIT`. */
  private pause(flowId: string, pause: PauseInfo) {
    const runId = pause.trace.id
    return new Promise<PauseAction>((resolve) => {
      const timer = setTimeout(() => answer('stop'), PAUSE_LIMIT)
      const answer = (action: PauseAction) => {
        clearTimeout(timer)
        this.paused.delete(runId)
        resolve(action)
      }
      this.paused.set(runId, answer)
      this.home.emit('flows/paused', { ...pause, runId, flowId, trace: structuredClone(pause.trace) })
    })
  }

  /** Answers a test run paused at a breakpoint. */
  debug(runId: string, action: PauseAction) {
    const answer = this.paused.get(runId)
    if (!answer) throw new MushinError('not_found', `Run "${runId}" is not paused`)
    answer(action)
    return { runId, action }
  }

  /**
   * Where a message would go on a bot, without sending anything: the triggers it starts across
   * the bot's flows (run in test mode, in order, until one keeps the message), then the built-in
   * commands and the bot plugins that would still see it. LLM nodes get a stand-in answer unless
   * `useLlm` is set.
   */
  async route(botId: string, input: RouteInput) {
    const bots = this.home.get('bots')
    if (!bots) throw new MushinError('unavailable', 'The bots plugin is not running')
    const record = bots.get(botId)
    const prefixes = record.commands?.prefixes?.filter(Boolean)
    const split = splitCommand(input.text, prefixes?.length ? prefixes : undefined)
    const entry = split && bots.commands(botId).find((item) => commandMatches(item, split.name))
    const command = split && (entry ? { ...split, entry } : split)
    const isDirect = input.role === 'private'
    const groupRole = input.role === 'owner' || input.role === 'admin' || input.role === 'member' ? input.role : undefined
    const user: UserInfo = { id: '10000', name: 'Tester', ...(groupRole ? { role: groupRole } : {}) }
    const channel: ChannelInfo = isDirect ? { type: 'private', id: user.id } : { type: 'group', id: 'route-test' }
    const session: FlowSession = {
      text: input.text,
      segments: [seg.text(input.text)],
      user,
      channel,
      isDirect,
      mentioned: !!input.mentioned,
      ...(command ? { command } : {}),
      ...testRoles(input.role === 'master' ? 'master' : input.role === 'botAdmin' ? 'admin' : 'user', groupRole),
      send: async () => undefined,
      reply: async () => undefined,
    }
    const llm: LlmLike | undefined = input.useLlm
      ? this.home.get('llm') as LlmLike | undefined
      : { chat: async () => ({ text: '[LLM skipped in this preview]', source: { provider: 'preview', model: 'none' } }) }

    // A preview starts from empty variables and leaves the real ones alone, so cooldowns and counters do not move.
    const scratch = new Map<string, unknown>()
    const varsOf = (flowId: string): Pick<Variables, 'get' | 'set'> => ({
      get: (scope, name) => scratch.get(`${flowId}|${scope}|${name}`),
      set: (scope, name, value) => void scratch.set(`${flowId}|${scope}|${name}`, value),
    })

    // Every trigger on the bot, in order, with whether this message starts it.
    const flows = this.flowsOf(botId)
    const slots = triggerOrder(flows)
    const matches = new Map<string, TriggerMatch & { compiled: CompiledFlow }>()
    for (const compiled of flows) {
      const env = { session, vars: varsOf(compiled.doc.id) }
      for (const match of matchTriggers(compiled, env)) matches.set(`${compiled.doc.id}|${match.nodeId}`, { ...match, compiled })
    }
    let consumed = false
    let stopped = false
    const closed = new Set<string>()
    const triggers = []
    for (const slot of slots.filter((item) => item.source === 'message')) {
      const match = matches.get(`${slot.flowId}|${slot.nodeId}`)
      if (!match) {
        triggers.push({ ...slot, state: 'no-match' as const })
        continue
      }
      if (stopped || closed.has(slot.flowId)) {
        triggers.push({ ...slot, state: 'blocked' as const })
        continue
      }
      const result = await runFlow(match.compiled, {
        session,
        vars: varsOf(match.compiled.doc.id),
        llm,
        logger: this.home.logger('flows'),
        test: true,
        matched: match,
        waitForMessage: async () => undefined,
        persona: this.personaFor(botId, session),
      })
      const intercept = interceptOf(match.compiled.nodes.get(match.nodeId)!)
      const labels = Object.fromEntries(match.compiled.doc.nodes.flatMap((node) => (node.label ? [[node.id, node.label]] : [])))
      triggers.push({ ...slot, state: 'ran' as const, keeps: intercept !== 'none', trace: result.trace, labels })
      if (intercept === 'flow') closed.add(slot.flowId)
      if (intercept === 'flows' || intercept === 'global') stopped = true
      if (intercept === 'global') consumed = true
    }

    // After the flows: built-in commands and plugins, in the bot's middleware order.
    const after: { kind: 'builtin' | 'plugin'; name: string; state: 'answers' | 'receives' | 'not-reached' | 'ignores'; reply?: string }[] = []
    const builtin = command && bots.commands(botId).find((entry) => (entry.source.kind === 'builtin' || !!bots.appCommandFor(botId, entry)) && commandMatches(entry, command.name) && (!requiredRole(entry) || roleAtLeast(session.role?.(), requiredRole(entry)!)))
    const order = [
      ...(bots.bot(botId)?.middlewareOrder() ?? []).filter((entry) => entry.plugin !== 'flows'),
      ...(builtin ? [{ plugin: `/${builtin.name}`, priority: BUILTIN_PRIORITY, builtin: true }] : []),
    ].sort((a, b) => b.priority - a.priority)
    for (const entry of order) {
      if ('builtin' in entry) {
        after.push({ kind: 'builtin', name: entry.plugin, state: consumed ? 'not-reached' : 'answers', ...(!consumed && builtin?.name === 'help' ? { reply: helpText(bots.commands(botId), record.commands) } : {}) })
        if (!consumed) consumed = true
        continue
      }
      after.push({ kind: 'plugin', name: entry.plugin, state: consumed ? 'not-reached' : 'receives' })
    }
    return {
      text: input.text,
      role: input.role ?? 'member',
      running: !!bots.bot(botId),
      triggers,
      after,
      replies: triggers.flatMap((item) => ('trace' in item && item.trace ? item.trace.replies.map((text) => ({ from: item.flowName, text })) : [])),
    }
  }

  // ---- test cases ----

  async tests(id: string): Promise<TestsDocument> {
    this.get(id)
    return (await this.home.storage.get<TestsDocument>(testsKey(id))) ?? { cases: [] }
  }

  private async saveTests(id: string, doc: TestsDocument) {
    await this.home.storage.set(testsKey(id), doc)
  }

  async createCase(id: string, input: TestCaseInput) {
    const doc = await this.tests(id)
    const item = newCase(input)
    doc.cases.push(item)
    await this.saveTests(id, doc)
    return item
  }

  async updateCase(id: string, caseId: string, patch: Partial<TestCaseInput>) {
    const doc = await this.tests(id)
    const index = doc.cases.findIndex((item) => item.id === caseId)
    if (index < 0) throw new MushinError('not_found', `No test case with id "${caseId}" in this flow`)
    const next: TestCase = { ...doc.cases[index], ...TestCaseInput.partial().parse(patch), updatedAt: Date.now() }
    doc.cases[index] = next
    await this.saveTests(id, doc)
    return next
  }

  async deleteCase(id: string, caseId: string) {
    const doc = await this.tests(id)
    const before = doc.cases.length
    doc.cases = doc.cases.filter((item) => item.id !== caseId)
    if (doc.cases.length === before) throw new MushinError('not_found', `No test case with id "${caseId}" in this flow`)
    if (doc.lastRun) doc.lastRun = { ...doc.lastRun, results: doc.lastRun.results.filter((item) => item.id !== caseId) }
    await this.saveTests(id, doc)
    return { deleted: caseId }
  }

  async setAutoRun(id: string, autoRun: boolean) {
    const doc = await this.tests(id)
    doc.autoRun = autoRun
    await this.saveTests(id, doc)
    return { autoRun }
  }

  private async autoRunTests(id: string) {
    try {
      const doc = await this.tests(id)
      if (doc.autoRun && doc.cases.length) await this.runTests(id, { source: 'save' })
    } catch (error) {
      this.logger.warn('running the tests of flow %s after saving failed: %s', id, error)
    }
  }

  /** Runs one case with its own variables, made-up chat and (unless it asks for the real one) a mock model. */
  private async runCase(id: string, item: TestCaseInput & { id: string }): Promise<CaseResult & { matched: boolean }> {
    const vars = scratchVars(item.vars)
    const real = this.home.get('llm') as LlmLike | undefined
    const llm = item.llm.mode === 'real' ? real : mockLlm(item.llm.replies)
    const started = Date.now()
    const result = await this.test(id, { ...item.input, replies: item.replies }, { vars, record: false, ...(llm ? { llm } : {}) })
    const failures: CaseResult['failures'] = []
    for (const [index, assertion] of item.expect.entries()) {
      const message = await check(assertion, {
        trace: result.trace,
        matched: result.matched,
        vars,
        ...(real ? { judge: (criterion: string, replies: string[]) => judgeWith(real, criterion, replies) } : {}),
      }).catch((error) => `Could not check: ${error instanceof Error ? error.message : error}`)
      if (message) failures.push({ index, message })
    }
    return { id: item.id, name: item.name, passed: !failures.length, failures, ms: Date.now() - started, trace: result.trace, matched: result.matched }
  }

  /** Nodes no trace reached. */
  private uncovered(doc: FlowDocument, traces: RunTrace[]) {
    const reached = new Set(traces.flatMap((trace) => trace.steps.map((step) => step.nodeId)))
    return doc.nodes.filter((node) => !reached.has(node.id)).map((node) => node.id)
  }

  /** Runs a flow's test cases (all, or those in `ids`), saves the summary and says how it went. */
  async runTests(id: string, options: { ids?: string[]; source?: string } = {}) {
    const flow = this.get(id)
    const doc = await this.tests(id)
    const chosen = options.ids ? doc.cases.filter((item) => options.ids!.includes(item.id)) : doc.cases
    const results: CaseResult[] = []
    for (const item of chosen) {
      const { matched: _matched, ...result } = await this.runCase(id, item)
      results.push(result)
    }
    const summary: TestRunSummary = {
      flowId: id,
      at: Date.now(),
      source: options.source ?? 'editor',
      passed: results.filter((item) => item.passed).length,
      failed: results.filter((item) => !item.passed).length,
      uncovered: options.ids ? doc.lastRun?.uncovered ?? [] : this.uncovered(flow, results.map((item) => item.trace)),
      results: results.map(({ trace: _trace, ...rest }) => rest),
    }
    // A partial run updates the results of those cases only.
    const kept = options.ids ? (doc.lastRun?.results ?? []).filter((item) => !options.ids!.includes(item.id) && doc.cases.some((c) => c.id === item.id)) : []
    const saved = { ...summary, results: [...kept, ...summary.results], passed: summary.passed + kept.filter((item) => item.passed).length, failed: summary.failed + kept.filter((item) => !item.passed).length }
    await this.saveTests(id, { ...(await this.tests(id)), lastRun: saved })
    await this.testRuns?.create('flows_testrun', { flow: id, at: summary.at, source: summary.source, passed: saved.passed, failed: saved.failed, uncovered: saved.uncovered.length })
      .catch((error) => this.logger.warn('recording a test run failed: %s', error))
    this.home.emit('flows/tests', saved)
    if (saved.failed) this.logger.warn('%d of %d test case(s) of flow %s failed', saved.failed, saved.failed + saved.passed, this.label(flow))
    // The counts cover every case; the results with traces only those that ran now.
    return { ...saved, results }
  }

  /**
   * Proposes test cases: tries inputs made from the flow (see `candidates`), keeps one per distinct
   * path, and turns what each did into assertions. Nothing is saved; the caller picks which to keep.
   */
  async generateTests(id: string) {
    const flow = this.get(id)
    const compiled = this.compiledOf(flow)
    const existing = (await this.tests(id)).cases
    const prefixes = (() => {
      try {
        return this.home.get('bots')?.get(flow.bots[0])?.commands?.prefixes?.filter(Boolean)
      } catch {}
    })()
    const label = (nodeId: string) => flow.nodes.find((node) => node.id === nodeId)?.label ?? nodeId
    const seen = new Set<string>()
    const drafts: (TestCaseInput & { path: string[] })[] = []
    const traces: RunTrace[] = []
    for (const candidate of candidates(compiled, prefixes?.[0] ?? '/')) {
      const draft: TestCaseInput = {
        name: '',
        input: candidate.input,
        replies: candidate.replies,
        vars: [],
        llm: { mode: 'mock', replies: candidate.llm.length ? [...candidate.llm, MOCK_REPLY] : [] },
        expect: [],
      }
      const result = await this.runCase(id, { ...draft, id: 'draft' })
      if (!result.matched || !result.trace.steps.length) continue
      const path = result.trace.steps.map((step) => `${step.nodeId}:${step.exec ?? ''}`)
      const signature = `${path.join('>')}|${result.trace.replies.join('|')}`
      if (seen.has(signature)) continue
      seen.add(signature)
      traces.push(result.trace)
      const branches = branchSteps(compiled, result.trace).map((step) => `${label(step.nodeId)}: ${step.exec}`)
      const start = candidate.input.text ?? (candidate.input.schedule ? label(candidate.input.schedule) : '')
      draft.name = [start, ...candidate.tags.filter((tag) => !start.includes(tag))].filter(Boolean).join(' · ') + (branches.length ? ` → ${branches.join(', ')}` : '')
      draft.expect = snapshot(compiled, result.trace)
      const same = existing.some((item) => JSON.stringify([item.input, item.replies, item.llm.replies]) === JSON.stringify([draft.input, draft.replies, draft.llm.replies]))
      if (!same) drafts.push({ ...draft, path: result.trace.steps.map((step) => step.nodeId) })
    }
    return { drafts, uncovered: this.uncovered(flow, traces) }
  }

  recentRuns(id: string, limit = TRACE_LIMIT) {
    this.get(id)
    return (this.traces.get(id) ?? []).slice(-limit)
  }

  // ---- actions ----

  private *defineActions() {
    const actions = this.home.actions
    const idInput = z.object({ id: z.string().describe('Flow id from flows.list') })

    yield actions.define({
      name: 'flows.nodeTypes',
      description: 'Node types for conversation flows. Without types, Fairy gets one line per type (id, title, what it does); pass types with the ids you plan to use to get their config schemas, input and output ports, exec outputs and a worked example. Read this before creating or editing a flow, and use only type ids it lists.',
      risk: 'read',
      input: z.object({
        types: z.array(z.string()).max(30).optional().describe('Node type ids, e.g. ["trigger.command", "onebot.sendPoke"]; omit to list every type briefly'),
      }),
      handler: ({ types }, caller) => (!types && caller.kind === 'fairy' ? this.nodeCatalog() : this.nodeTypes(types)),
    })

    yield actions.define({
      name: 'flows.list',
      description: 'List conversation flows with the bots they run on and their error and warning counts.',
      risk: 'read',
      input: z.object({}),
      handler: () => this.list(),
    })

    yield actions.define({
      name: 'flows.get',
      description: 'Get one flow with its nodes, edges and validation issues.',
      risk: 'read',
      input: idInput,
      handler: ({ id }) => this.describe(this.get(id)),
    })

    yield actions.define({
      name: 'flows.create',
      description: 'Create a conversation flow. Every flow starts at a trigger node. Edges only say what runs next: from a node\'s "exec:<output>" handle (e.g. "exec:next", "exec:true", "exec:other") to the next node\'s "exec" handle. Values move by reference instead: set a node\'s inputs (or text in its config) to "{{<node id>.<output>}}" of a node that ran before it, or "{{sys.text}}" for the message. Take types, inputs, outputs and config from flows.nodeTypes. Set bots to run it on those bots, then check it with flows.test. Node types marked restricted (such as terminal commands) can only be added or changed by the user in the flow editor. Returns the flow with any validation issues.',
      risk: 'write',
      input: z.object(flowFields),
      handler: (input, caller) => {
        if (caller.kind === 'fairy' || caller.kind === 'mcp') this.checkRestricted(input.nodes, [], caller.kind)
        return this.create({ ...input, source: { kind: caller.kind === 'fairy' ? 'fairy' : 'user' } })
      },
    })

    yield actions.define({
      name: 'flows.update',
      description: 'Change a flow. Passing nodes or edges replaces the whole list, so send every node and edge that should remain. Returns the flow with validation issues.',
      risk: 'write',
      input: idInput.extend(z.object(flowFields).partial().shape),
      handler: ({ id, ...patch }, caller) => {
        if (caller.kind === 'fairy' || caller.kind === 'mcp') this.checkRestricted(patch.nodes, this.get(id).nodes, caller.kind)
        return this.update(id, patch)
      },
    })

    yield actions.define({
      name: 'flows.delete',
      description: 'Delete a flow. Flows a plugin made cannot be deleted this way; turn them off in that plugin\'s settings.',
      risk: 'dangerous',
      input: idInput,
      handler: ({ id }) => {
        const doc = this.get(id)
        if (doc.source?.kind === 'plugin') {
          throw new MushinError('forbidden', `The flow "${doc.name}" belongs to the plugin ${doc.source.plugin}; remove it from that plugin's settings`)
        }
        return this.remove(id)
      },
    })

    yield actions.define({
      name: 'flows.test',
      description: 'Send a made-up message through a flow and return the path it took, each step\'s inputs and outputs, the replies it would send and the platform API calls it would make. Nothing is sent to any chat and no platform API is called, but LLM nodes do call the LLM. Pass event instead of text to test event triggers, or schedule to fire a schedule trigger.',
      risk: 'write',
      input: idInput.extend({
        text: z.string().optional().describe('The message; required unless event or schedule is set'),
        event: z.object({
          name: z.string().describe('Normalized event name, as the event trigger nodes describe, e.g. "group_increase", "notify.poke", "request.friend"'),
          data: z.record(z.string(), z.any()).optional().describe('The event as the platform sends it, e.g. OneBot fields such as group_id and user_id'),
        }).optional(),
        schedule: z.string().optional().describe('Id of a schedule trigger node to fire'),
        replies: z.array(z.string()).optional().describe('Messages that answer the flow\'s "wait for reply" nodes, in order; a wait with none left times out'),
        userName: z.string().optional(),
        userId: z.string().optional().describe('The sender\'s user id, e.g. to test allow and block lists'),
        groupId: z.string().optional().describe('The group the message is in'),
        private: z.boolean().optional().describe('Pretend the message is a private chat'),
        mentioned: z.boolean().optional().describe('Pretend the message @-mentions the bot'),
        admin: z.boolean().optional().describe('Pretend the sender is a bot admin, for admin-only commands; same as role "admin"'),
        role: z.enum(['master', 'admin', 'user']).optional().describe('Pretend the sender has this role on the bot (permissions plugin); user when omitted'),
        groupRole: z.enum(['owner', 'admin', 'member']).optional().describe('Pretend the sender has this role in the group, for permission checks on group roles'),
        nodeId: z.string().optional().describe('Stop after this node: runs the path up to it and nothing after, to check one step'),
        breakpoints: z.array(z.string()).optional().describe('Editor only: node ids to pause before'),
        sample: z.object({
          bot: z.string(),
          id: z.string().describe('The message\'s record id, from bots.messages'),
          channel: z.string().optional().describe('The chat\'s id, to find older messages'),
        }).optional().describe('Run a real message the bot received instead of text: its sender, chat, @mentions and command, with LLM history up to it'),
        override: z.object({ nodeId: z.string(), config: z.record(z.string(), z.any()) }).optional().describe('Editor only: use this config for one node instead of the saved one'),
      }),
      handler: ({ id, ...input }, caller) => {
        if (!input.event && !input.schedule && !input.text && !input.sample) throw new MushinError('invalid_input', 'Give text, event, schedule or sample')
        if (caller.kind === 'mcp' && input.override) throw new MushinError('forbidden', 'Node overrides are only available in the flow editor.')
        // Only someone in the editor can answer a breakpoint.
        if (caller.kind !== 'api') delete input.breakpoints
        return this.test(id, input)
      },
    })

    yield actions.define({
      name: 'flows.sampleMatch',
      description: 'Editor only: which triggers of a flow a real message of a bot starts, with their outputs and the message\'s sys values; nothing runs.',
      risk: 'read',
      fairy: false,
      input: idInput.extend({
        sample: z.object({ bot: z.string(), id: z.string(), channel: z.string().optional() }),
        nodes: z.array(z.object({ id: z.string(), type: z.string(), config: z.record(z.string(), z.any()).optional(), skip: z.boolean().optional(), priority: z.number().optional() })).optional(),
      }),
      handler: ({ id, sample, nodes }) => this.sampleMatch(id, sample, nodes),
    })

    yield actions.define({
      name: 'flows.preview',
      description: 'Show the exact messages an LLM node (ai.chat) would send for a message, without calling the model: system rules, examples, history and the message, each with the prompt block it came from. Give text, or sample for a real message of a bot.',
      risk: 'read',
      input: idInput.extend({
        nodeId: z.string(),
        text: z.string().optional(),
        userName: z.string().optional(),
        private: z.boolean().optional(),
        sample: z.object({ bot: z.string(), id: z.string(), channel: z.string().optional() }).optional(),
        config: z.record(z.string(), z.any()).optional().describe('Editor only: the node\'s unsaved config'),
      }),
      handler: ({ id, nodeId, config, ...input }) => this.preview(id, nodeId, { ...input, ...(input.text || input.sample ? {} : { text: '你好' }) }, config),
    })

    yield actions.define({
      name: 'flows.guide',
      description: 'Editor only: a node type\'s tutorial example run as a test, for the node picker\'s hover animation: the example flow, the steps the run took and what the bot replied.',
      risk: 'read',
      fairy: false,
      input: z.object({ type: z.string() }),
      handler: async ({ type }) => (await this.guide(type)) ?? null,
    })

    yield actions.define({
      name: 'flows.testOptions',
      description: 'Editor only: test runs that a flow\'s nodes call for, such as a user on a permission check\'s allow list, for the test panel\'s quick choices.',
      risk: 'read',
      fairy: false,
      input: z.object({ nodes: z.array(z.object({ id: z.string(), type: z.string(), config: z.record(z.string(), z.any()).optional() })) }),
      handler: ({ nodes }) => this.testOptions(nodes),
    })

    yield actions.define({
      name: 'flows.debug',
      description: 'Editor only: tell a test run paused at a breakpoint to continue to the next breakpoint, pause again at the next node (step), or stop.',
      risk: 'write',
      fairy: false,
      input: z.object({ runId: z.string(), action: z.enum(['continue', 'step', 'stop']) }),
      handler: ({ runId, action }) => this.debug(runId, action),
    })

    yield actions.define({
      name: 'flows.tables.list',
      description: 'Tables flows keep their own data in (check-ins, points, inventories), with their fields and row counts. Database nodes (data.dbQuery, dbCount, dbInsert, dbUpdate, dbDelete) read and write them; each is stored as flow_<name> and browsable on the Database page. Every table also has id, createdAt and updatedAt (ms).',
      risk: 'read',
      input: z.object({}),
      handler: async () => {
        const counts = await this.tables.counts()
        return { available: this.tables.available, tables: this.tables.list().map((table) => ({ ...table, rows: (counts as Record<string, number>)[table.name] ?? 0 })) }
      },
    })

    yield actions.define({
      name: 'flows.tables.define',
      description: `Create a flow table, or add fields to one. Field types: ${FIELD_TYPES.join(', ')}. A field's type cannot change, and fields are never removed this way. Names may use any script, e.g. 积分.`,
      risk: 'write',
      input: z.object({ name: TableName, fields: z.array(TableField).default([]) }),
      handler: ({ name, fields }) => this.tables.define(name, fields),
    })

    yield actions.define({
      name: 'flows.tables.drop',
      description: 'Delete a flow table with all its rows. Flows using it stop working until it is created again.',
      risk: 'dangerous',
      input: z.object({ name: z.string() }),
      handler: ({ name }) => this.tables.drop(name),
    })

    yield actions.define({
      name: 'flows.choices',
      description: 'Flows as { value: id, label: name }, for forms.',
      risk: 'read',
      input: z.object({}),
      handler: () => [...this.docs.values()].sort((a, b) => a.createdAt - b.createdAt).map((doc) => ({ value: doc.id, label: doc.name })),
    })

    yield actions.define({
      name: 'flows.tables.choices',
      description: 'Flow table names as { value, label }, for forms.',
      risk: 'read',
      input: z.object({}),
      handler: () => this.tables.list().map((table) => ({ value: table.name, label: table.name })),
    })

    yield actions.define({
      name: 'flows.tables.fieldChoices',
      description: 'Fields of every flow table as { value, label }, for forms.',
      risk: 'read',
      input: z.object({}),
      handler: () => {
        const seen = new Map<string, string[]>()
        for (const table of this.tables.list()) {
          for (const name of [...table.fields.map((item) => item.name), 'id', 'createdAt', 'updatedAt']) seen.set(name, [...seen.get(name) ?? [], table.name])
        }
        return [...seen].map(([value, tables]) => ({ value, label: `${value} (${tables.join(', ')})` }))
      },
    })

    const caseId = idInput.extend({ case: z.string().describe('Test case id from flows.tests.list') })

    yield actions.define({
      name: 'flows.tests.list',
      description: 'The saved test cases of a flow (input, mock LLM answers, assertions), whether they run after each save, and the last run\'s results and uncovered nodes.',
      risk: 'read',
      input: idInput,
      handler: ({ id }) => this.tests(id),
    })

    yield actions.define({
      name: 'flows.tests.create',
      description: 'Save a test case for a flow: the message that starts it (or an event or schedule trigger), later replies for "wait for reply" nodes, preset variables, how LLM nodes answer (mock by default) and assertions. Returns the case.',
      risk: 'write',
      input: idInput.extend({ case: TestCaseInput }),
      handler: ({ id, case: input }) => this.createCase(id, input),
    })

    yield actions.define({
      name: 'flows.tests.update',
      description: 'Change a saved test case; fields given replace the old ones (expect replaces all assertions).',
      risk: 'write',
      input: caseId.extend({ patch: TestCaseInput.partial() }),
      handler: ({ id, case: item, patch }) => this.updateCase(id, item, patch),
    })

    yield actions.define({
      name: 'flows.tests.delete',
      description: 'Delete a saved test case.',
      risk: 'write',
      input: caseId,
      handler: ({ id, case: item }) => this.deleteCase(id, item),
    })

    yield actions.define({
      name: 'flows.tests.autoRun',
      description: 'Turn running every test case after each save of the flow on or off.',
      risk: 'write',
      input: idInput.extend({ autoRun: z.boolean() }),
      handler: ({ id, autoRun }) => this.setAutoRun(id, autoRun),
    })

    yield actions.define({
      name: 'flows.tests.generate',
      description: 'Propose test cases for a flow: tries messages made from its triggers (with the values its comparisons use, the roles its permission checks care about, each label of a classify node, a reply and no reply for waits), keeps one per distinct path and records what each did as assertions. Nothing is saved; save the ones the user wants with flows.tests.create. Also returns nodes no proposed case reaches.',
      risk: 'read',
      input: idInput,
      handler: ({ id }) => this.generateTests(id),
    })

    yield actions.define({
      name: 'flows.tests.run',
      description: 'Run the saved test cases of a flow (all, or the given ids) in test mode: nothing is sent and no platform API is called; LLM nodes give the case\'s mock answers unless the case asks for the real model. Returns passed and failed counts, each case\'s failures and trace, and nodes no case reached.',
      risk: 'write',
      input: idInput.extend({ cases: z.array(z.string()).optional() }),
      handler: ({ id, cases }, caller) => this.runTests(id, { ...(cases ? { ids: cases } : {}), source: caller.kind === 'fairy' ? 'fairy' : 'editor' }),
    })

    yield actions.define({
      name: 'flows.triggers',
      description: 'The triggers on one bot in the order a message reaches them (higher priority first), with the earlier trigger that keeps each one from running. With flow and node, only the triggers that compete with that trigger, plus the bot plugins that see messages after the flows.',
      risk: 'read',
      input: z.object({
        bot: z.string().describe('Bot id from bots.list'),
        flow: z.string().optional(),
        node: z.string().optional(),
        draft: z.object({
          nodes: z.array(nodeInput.extend({ id: z.string() })),
          edges: z.array(edgeInput),
          bots: z.array(z.string()).optional(),
        }).optional().describe('Unsaved nodes, edges and bots of the flow, to preview the order before saving'),
      }),
      handler: ({ bot, flow, node, draft }) => (flow && node ? this.competing(bot, flow, node, draft) : { triggers: this.triggersOn(bot), plugins: this.pluginsAfter(bot) }),
    })

    yield actions.define({
      name: 'flows.route',
      description: 'Show where a message would go on a bot without sending anything: which triggers it starts across the bot\'s flows (each run in test mode, in order, until one keeps the message), their steps and replies, then which built-in commands and bot plugins would still see it. LLM nodes answer with a placeholder unless useLlm is true.',
      risk: 'read',
      input: z.object({
        bot: z.string().describe('Bot id from bots.list'),
        text: z.string().min(1),
        role: z.enum(['member', 'admin', 'owner', 'botAdmin', 'master', 'private']).optional().describe('Who sends it: a group member, group admin or owner, one of the bot\'s admins (botAdmin) or masters, or a private chat'),
        mentioned: z.boolean().optional(),
        useLlm: z.boolean().optional(),
      }),
      handler: ({ bot, ...input }) => this.route(bot, input),
    })

    yield actions.define({
      name: 'flows.setTriggerOrder',
      description: 'Put triggers in this order, first runs first, by rewriting their priorities. Get them from flows.triggers.',
      risk: 'write',
      input: z.object({ order: z.array(z.object({ flowId: z.string(), nodeId: z.string() })).min(1) }),
      handler: ({ order }) => this.setTriggerOrder(order),
    })

    yield actions.define({
      name: 'flows.runs',
      description: 'Recent runs of a flow, oldest first: the message, the nodes and edges it went through, replies and errors.',
      risk: 'read',
      input: idInput.extend({ limit: z.number().int().min(1).max(TRACE_LIMIT).optional() }),
      handler: ({ id, limit }) => this.recentRuns(id, limit),
    })

    const runStatus = z.enum(['queued', 'running', 'waiting', 'ok', 'error', 'stopped'])
    yield actions.define({
      name: 'flows.activity',
      description: 'What each bot is doing now: idle, replying to someone (a run a message started) or running a flow (started by a schedule or an event), with the newest run and how many are going on. Also lists the runs going on now.',
      risk: 'read',
      input: z.object({ bot: z.string().optional().describe('Only this bot') }),
      handler: ({ bot }) => {
        const ids = bot ? [bot] : this.home.get('bots')?.list().map((item) => item.id) ?? [...this.runners.keys()]
        return { bots: this.runs.activity(ids), runs: this.runs.active(bot) }
      },
    })

    yield actions.define({
      name: 'flows.history',
      description: `Runs of flows on bots, newest first: the ones going on, then finished ones (kept ${KEEP_DAYS} days with the database plugin, else the latest 200). Status: queued, running, waiting (for a reply), ok, error, stopped. Test runs are not listed. Page back with before = the startedAt of the last run.`,
      risk: 'read',
      input: z.object({
        bot: z.string().optional(),
        flow: z.string().optional(),
        status: z.array(runStatus).optional().describe('Only runs in these states; running includes waiting'),
        message: z.string().optional().describe('Only runs a message started: its record id, from bots.messages'),
        limit: z.number().int().min(1).max(200).optional(),
        before: z.number().optional(),
      }),
      handler: (input) => this.runs.history(input as { status?: RunStatus[] }),
    })

    yield actions.define({
      name: 'flows.run',
      description: 'One run from flows.history with its full trace: every node it went through with inputs and outputs, edges, replies, platform calls and error.',
      risk: 'read',
      input: z.object({ id: z.string() }),
      handler: async ({ id }) => {
        const run = await this.runs.get(id)
        if (!run) throw new MushinError('not_found', `No run "${id}"`)
        return run
      },
    })

    yield actions.define({
      name: 'flows.stop',
      description: 'Stop a run that is going on (from flows.activity or flows.history). It ends as stopped; nodes after the current one do not run.',
      risk: 'dangerous',
      input: z.object({ id: z.string() }),
      handler: ({ id }, caller) => {
        const run = this.runs.stop(id, caller.kind === 'fairy' ? 'fairy' : caller.kind === 'api' ? 'dashboard' : 'system')
        if (!run) throw new MushinError('not_found', `Run "${id}" is not going on`)
        return run
      },
    })
  }
}

export default FlowService
