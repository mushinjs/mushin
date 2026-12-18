// Shapes returned by the Mushin.js API. They mirror the backend types; the dashboard does not
// import backend packages because those depend on Node.js.

export type LocalizedText = string | Record<string, string>
export type JsonSchema = Record<string, any>
export type Risk = 'read' | 'write' | 'dangerous'

export interface ActionInfo {
  name: string
  description: string
  risk: Risk
  client: boolean
  plugin: string
  inputSchema: JsonSchema
}

export interface PluginManifest {
  kind: 'app' | 'bot'
  displayName?: LocalizedText
  description?: LocalizedText
  essential?: boolean
  platforms?: string[]
  category?: string
  provides?: string[]
  requires?: { mushin?: string; plugins?: Record<string, string> }
  optional?: { mushin?: string; plugins?: Record<string, string> }
  nodes?: string[]
}

export type PluginStatus = 'disabled' | 'pending' | 'loading' | 'active' | 'failed' | 'unloading' | 'missing'

export type DependencyProblem = 'not-installed' | 'version' | 'disabled' | 'not-app'

export interface DependencyState {
  package: string
  range: string
  optional: boolean
  installed: boolean
  version?: string
  kind?: 'app' | 'bot'
  enabled: boolean
  entry?: string
  problem?: DependencyProblem
}

export interface DependentState {
  package: string
  kind: 'app' | 'bot'
  optional: boolean
  enabled: boolean
  entry?: string
}

export interface MissingDependency {
  package?: string
  service?: string
  range?: string
  reason: 'not-installed' | 'version' | 'disabled' | 'inactive' | 'mushin' | 'cycle'
  version?: string
}

export interface PluginDependencies {
  requires: DependencyState[]
  optional: DependencyState[]
  dependents?: DependentState[]
  mushin?: { range: string; version: string; ok: boolean }
}

export interface DependencyPlan extends PluginDependencies {
  package: string
  dependents: DependentState[]
  enable: { enable: string[]; blocked: DependencyState[]; mushin: { package: string; range: string; version: string }[] }
  disable: { disable: { id: string; package: string }[]; botPlugins: string[]; degraded: string[] }
}

export interface AppPlugin {
  id: string
  package: string
  enabled: boolean
  config: Record<string, any>
  configSchema?: JsonSchema
  manifest?: PluginManifest
  version?: string
  status: PluginStatus
  error?: string
  dependencies?: PluginDependencies
  missing?: MissingDependency[]
}

export interface CatalogEntry {
  package: string
  version: string
  local: boolean
  /** The folder of a local plugin. */
  path?: string
  manifest: PluginManifest
}

export interface ProviderPreset {
  id: string
  label: LocalizedText
  config: Record<string, unknown>
  models?: string[]
}

export type BillingMode = 'api' | 'subscription' | 'local'
export type ProviderErrorCode = 'quota_exhausted' | 'authorization_required' | 'account_ineligible' | 'unsupported_capability' | 'temporarily_unavailable' | 'protocol_error'

export interface ProviderAccessScope {
  allowAsGlobalDefault: boolean
  allowCrossBillingFallback: boolean
  allowFairy: boolean
  allowedBotIds: string[]
  allowedUserIds: string[]
}

export type ChatGptAccountStatus = 'active' | 'expiring_soon' | 'plan_usage_disabled' | 'reauth_required' | 'quota_exhausted' | 'account_ineligible'

export interface ChatGptAccountSummary {
  accountId: string
  email: string
  label: string
  status: ChatGptAccountStatus
  statusDetail?: string
  quotaResetAt?: number
  expiresAt: number
  createdAt: number
  updatedAt: number
}

export interface ChatGptAccounts {
  activeAccountId?: string
  accounts: ChatGptAccountSummary[]
}

export interface ProviderType {
  billingMode?: BillingMode | 'dynamic'
  id: string
  displayName: LocalizedText
  configSchema: JsonSchema
  secrets: string[]
  presets: ProviderPreset[]
  /** What providers of this type can do; `decision` types answer providers.decide and never chat. */
  capabilities: ('chat' | 'decision')[]
}

export interface ProviderTest {
  ok: boolean
  at: number
  latencyMs?: number
  model?: string
  error?: string
}

export interface ProviderDraft {
  billingMode?: BillingMode
  accessScope?: ProviderAccessScope
  name: string
  type: string
  config: Record<string, any>
  models: string[]
  defaultModel?: string
}

/** One model of a profile. */
export interface ProfileModel {
  provider: string
  model: string
}

/** A named model choice with fallbacks; `models[0]` answers first. Its id works wherever a provider id does. */
export interface ModelProfile {
  id: string
  name: string
  models: ProfileModel[]
  createdAt: number
}

export interface Provider {
  billingMode?: BillingMode
  accessScope?: ProviderAccessScope
  id: string
  name: string
  type: string
  config: Record<string, any>
  models: string[]
  defaultModel?: string
  isDefault?: boolean
  lastTest?: ProviderTest
  typeAvailable: boolean
  capabilities: ('chat' | 'decision')[]
  createdAt: number
}

export type BotStatus = 'offline' | 'connecting' | 'online' | 'error'

export interface BotPluginEntry {
  package: string
  enabled: boolean
  config: Record<string, any>
}

export interface Bot {
  id: string
  name: string
  enabled: boolean
  adapter: { type: string; config: Record<string, any> }
  plugins: BotPluginEntry[]
  /** App plugins whose chat commands this bot answers. */
  appPlugins?: string[]
  provider?: string
  commands?: CommandSettings
  /** How the bot connects: `ws` (forward), `ws-reverse` or `http`, and the addresses involved. */
  connection?: { mode: string; address?: string; inbound?: string }
  createdAt: number
  status: BotStatus
  error?: string
  selfId?: string
  selfAccount?: string
  selfName?: string
  selfAvatar?: string
  /** An address that adds the bot to a group or server. */
  invite?: string
}

export interface CommandSettings {
  prefixes?: string[]
  help?: boolean
  helpTitle?: string
  admins?: string[]
  helpByRole?: boolean
}

export interface CommandSource {
  kind: 'flow' | 'plugin' | 'builtin'
  id: string
  name: string
  nodeId?: string
}

export interface CommandEntry {
  name: string
  aliases?: string[]
  description?: string
  usage?: string
  hidden?: boolean
  permission?: 'all' | 'admin' | 'master'
  role?: 'user' | 'admin' | 'master'
  botId: string
  source: CommandSource
}

export interface CommandList {
  commands: CommandEntry[]
  conflicts: { botId: string; name: string; sources: CommandSource[] }[]
}

export interface BotStatusInfo {
  id: string
  status: BotStatus
  error?: string
  selfId?: string
  selfAccount?: string
  selfName?: string
  selfAvatar?: string
  invite?: string
}

export interface AdapterType {
  id: string
  displayName: LocalizedText
  /** One short line on what it connects to. */
  description?: LocalizedText
  /** The platform's logo: the inside of a 24×24 SVG; see AdapterIcon. */
  icon?: string
  /** The platform's brand colour. */
  color?: string
  configSchema: JsonSchema
  secrets: string[]
  segments: string[]
  groupRoles?: boolean
  /** Picture addresses with `{id}` for the user or group id. */
  avatars?: { user?: string; group?: string }
  /** Fields the form leaves out, by connection mode; `*` in every mode. */
  hiddenFields?: Record<string, string[]>
  /** Setup pages, such as the platform's developer portal. */
  links?: { url: string; label: LocalizedText }[]
  /** Actions that create a bot by scanning a QR code; see QrSetup. */
  qrSetup?: { start: string; poll: string }
}

/**
 * A plugin a bot can turn on: a bot plugin (runs inside the bot, with settings per bot) or an app plugin with chat
 * commands (its settings are on the Plugins page; its commands answer only on the bots it is turned on for).
 */
export interface BotPluginInfo {
  package: string
  kind: 'bot' | 'app'
  version: string
  manifest: PluginManifest
  /** On for this bot. */
  enabled: boolean
  /** Turned off for the whole project, so it does not run even where it is on. */
  projectOff?: boolean
  /** An app plugin's chat commands. */
  commands?: string[]
  config?: Record<string, any>
  configSchema?: JsonSchema
  status: PluginStatus
  error?: string
  dependencies?: PluginDependencies
  missing?: MissingDependency[]
}

/** A chat plugin across the project, from bots.plugins.project. */
export interface ProjectChatPlugin {
  package: string
  kind: 'bot' | 'app'
  /** A bot plugin's project switch. */
  enabled: boolean
  essential?: boolean
  /** Bots that have it on. */
  bots: string[]
}

/** What a running plugin adds, from plugins.provides. */
export interface PluginProvides {
  commands: string[]
  nodes: string[]
  tools: string[]
  adapters: string[]
}

/** A message a plugin handled on a bot, from bots.runs and the `bots/run` event. */
export interface PluginRunInfo {
  id: string
  botId: string
  plugin: string
  command?: string
  text: string
  user: { id: string; name?: string }
  channel: string
  message: string
  status: 'ok' | 'error'
  replies: number
  kept: boolean
  startedAt: number
  ms: number
  error?: string
}

export interface Segment {
  type: string
  data: Record<string, any>
}

/** A knowledge base passage a reply was written from. */
export interface KnowledgeSource {
  base: string
  doc: string
  chunk: string
  title: string
}

export type Provenance =
  | { kind: 'user' }
  | { kind: 'plugin'; plugin: string }
  | { kind: 'llm'; plugin?: string; provider: string; model: string; latencyMs: number; tokens?: number; persona?: string }
  | { kind: 'flow'; flow: string; node: string; provider?: string; model?: string; persona?: string; knowledge?: KnowledgeSource[] }
  | { kind: 'fairy'; session: string }
  | { kind: 'manual' }

export interface ChannelInfo {
  type: 'group' | 'private'
  id: string
  name?: string
}

export interface MessageRecord {
  id: string
  botId: string
  messageId?: string
  direction: 'in' | 'out'
  channel: ChannelInfo
  user: { id: string; name?: string; avatar?: string }
  segments: Segment[]
  timestamp: number
  replyTo?: string
  type: string
  platforms: string[]
  source: Provenance
}

export interface ChannelSummary extends ChannelInfo {
  avatar?: string
  lastAt: number
  lastText: string
}

/** A friend or group of a bot's account, from `bots.contacts`. */
export interface Contact extends ChannelInfo {
  remark?: string
  members?: number
}

export interface ToolCall {
  id: string
  name: string
  arguments: string
}

export type FairyRefKind = 'bot' | 'plugin' | 'flow' | 'run' | 'log' | 'chat'

/** Something attached to a Fairy message for it to read, as it is sent; see `fairy.send`. */
export type FairyRef =
  | { kind: 'bot' | 'plugin' | 'flow'; id: string; label?: string }
  /** `bot` and `at` (when it started) are set on a plugin's run, from bots.runs; a flow run has neither. */
  | { kind: 'run'; id: string; bot?: string; at?: number; label?: string }
  | { kind: 'log'; lines: string[]; source?: string; label?: string }
  | { kind: 'chat'; bot: string; channel: string; id: string; label?: string }

/** An attachment as a sent message keeps it. */
export interface ShownRef {
  kind: FairyRefKind
  id?: string
  label: string
  /** The attachment as it was sent, to send it again when the message is edited or retried. */
  ref?: FairyRef
}

export interface FairyMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: any
  display?: string
  /** Names of the skills picked for this message. */
  skills?: string[]
  /** Their ids, in the same order. */
  skillIds?: string[]
  /** A bot's chat quoted into the message. */
  quote?: { bot: string; botName: string; channel: { type: 'group' | 'private'; id: string; name?: string }; focus: string; lines: { id: string; user: string; text: string }[] }
  /** What the user attached to the message, as it shows. */
  refs?: ShownRef[]
  toolCalls?: ToolCall[]
  toolCallId?: string
  isError?: boolean
  at: number
}

export interface FairySessionSummary {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  running: boolean
  /** While running: it, or a helper it started, waits on the user for an approval or an answer. */
  waiting?: 'confirm' | 'ask'
  scene?: { key: string; label?: string; page?: string }
  tags: string[]
  /** From a search: the text around the match. */
  snippet?: string
  /** Set on a helper's conversation: its role, and the conversation and call that started it. */
  role?: string
  parent?: { session: string; call: string }
  /** The group it is filed under, and whether it is marked done. */
  group?: string
  done?: boolean
}

/** A group of Fairy conversations; `resource` is what it is about, e.g. `plugin:<package>` or `bot:<id>`. */
export interface FairyGroup {
  id: string
  name: string
  resource?: string
  labels?: Record<string, string>
  createdAt: number
}

/** What a helper reports to Fairy at the end of its task. */
export interface FairyTaskReport {
  task: string
  role: string
  status: 'done' | 'blocked' | 'failed'
  summary: string
  findings?: { title: string; detail?: string; where?: string; evidence?: string; fix?: string }[]
  changes?: string[]
  next?: string
}

/** The dashboard page, as Fairy is told about it. */
export interface FairyScene {
  key: string
  label?: string
  hint?: string
  state?: Record<string, string | number | boolean>
  resource?: string
}

export interface FairySkill {
  id: string
  name: string
  description: string
  instructions: string
  whenToUse?: string
  tools?: string[]
  scenes?: string[]
  source: 'builtin' | 'plugin' | 'user'
  plugin?: string
  enabled: boolean
}

export interface FairyCommands {
  builtin: { name: string; description: string; 'zh-CN'?: string }[]
  bots: { name: string; description?: string; usage?: string; permission?: string; bot: string; botName?: string; source: { kind: string; id: string; name: string } }[]
}

export interface FairyErrorDetail {
  providerCode?: ProviderErrorCode
  billingMode?: BillingMode
  provider?: string
  upstreamCode?: string
  param?: string
  status?: number
  requestId?: string
  retryable?: boolean
}

/** `parent` and `call` are set on a helper's events: the conversation and the fairy.delegate call that started it. */
export type FairyEvent = { session: string; parent?: string; call?: string } & (
  | { type: 'start' }
  | { type: 'delta'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool-call'; id: string; action: string; input: unknown; risk: Risk }
  | { type: 'confirm'; id: string; action: string; input: unknown }
  | { type: 'confirmed'; id: string }
  | { type: 'tool-result'; id: string; ok: boolean; result?: unknown; error?: string }
  | { type: 'done'; text: string; usage?: { inputTokens: number; outputTokens: number } }
  | { type: 'notice'; code: 'effort_ignored' }
  | { type: 'error'; error: string; code?: 'max_steps'; detail?: FairyErrorDetail }
  /** The user wrote while the turn runs; Fairy reads it before its next step. */
  | { type: 'queued'; id: string; text: string }
  /** Messages written during the turn that Fairy (or a helper at work) has now read. */
  | { type: 'delivered'; ids: string[] }
)

export interface LogLine {
  /** Set on lines from a bot's own log. */
  botId?: string
  sn: number
  ts: number
  type: string
  name: string
  /** Source category: plugin, bot, adapter, flow, provider, fairy, system or other. */
  tag?: string
  /** The app plugin that wrote it. */
  plugin?: string
  text: string
}

export type PortType = 'text' | 'number' | 'boolean' | 'message' | 'any'
export type NodeCategory = 'trigger' | 'event' | 'logic' | 'data' | 'ai' | 'action' | 'manage' | 'platform'

export interface PortDef {
  name: string
  type: PortType
  title?: LocalizedText
}

/** A suggested test run, from a node's config (see `testOptions` on the server). */
export interface TestOption {
  nodeId: string
  label: LocalizedText
  input: {
    text?: string
    userId?: string
    userName?: string
    groupId?: string
    private?: boolean
    mentioned?: boolean
    role?: 'master' | 'admin' | 'user'
    groupRole?: 'owner' | 'admin' | 'member'
  }
}

/** A node type's tutorial: an example flow the palette plays, captions per step, notes for the settings. */
export interface NodeGuide {
  example?: {
    nodes: { id: string; type: string; config?: Record<string, any>; inputs?: Record<string, string> }[]
    edges: ([string, string] | [string, string, string])[]
    input: TestOption['input']
  }
  captions?: LocalizedText[]
  notes?: LocalizedText[]
}

export interface NodeTypeInfo {
  type: string
  kind: 'trigger' | 'action' | 'data'
  category: NodeCategory
  title: LocalizedText
  description?: LocalizedText
  plugin: string
  configSchema?: JsonSchema
  inputs: PortDef[]
  outputs: PortDef[]
  execIn: boolean
  execOut: string[]
  execOutFrom?: { key: string; extra?: string[] }
  /** More outputs read from config: `args` makes one output per command argument. */
  outputsFrom?: { key: string; format: 'args' | 'names' }
  /** The hover tutorial and the notes under the node's settings. */
  guide?: NodeGuide
  /** Adapter ids the node works with; omitted means every adapter. */
  platforms?: string[]
  /** Why the node cannot be used now, e.g. a plugin it needs is off. */
  unavailable?: LocalizedText
}

export interface FlowNodeDoc {
  id: string
  type: string
  label?: string
  position: { x: number; y: number }
  config: Record<string, any>
  inputs?: Record<string, string>
  skip?: boolean
  /** Triggers: higher runs first among the triggers one message starts on a bot. */
  priority?: number
  /** Triggers: what may no longer handle the same message once this one runs; missing means nothing. */
  intercept?: Exclude<Intercept, 'none'>
}

/** none: nothing. flow: later triggers of this flow. flows: of every flow. global: also /help and bot plugins. */
export type Intercept = 'none' | 'flow' | 'flows' | 'global'

/** A trigger's place in its bot's order (see `flows.triggers`). */
export interface TriggerSlot {
  flowId: string
  flowName: string
  nodeId: string
  /** The node's number in its flow, as the editor shows it. */
  number: number
  name: string
  type: string
  source: 'message' | 'event' | 'schedule'
  priority: number
  intercept: Intercept
  blockedBy?: { flowId: string; flowName: string; nodeId: string; name: string; priority: number }
  /** True: never runs on this bot. False: may not, depending on the message. */
  certain?: boolean
}

export interface FlowEdgeDoc {
  id: string
  source: string
  sourceHandle: string
  target: string
  targetHandle: string
}

export interface FlowIssue {
  severity: 'error' | 'warning'
  message: string
  nodeId?: string
  edgeId?: string
  /** The installed plugin that adds an unknown node type. */
  plugin?: string
  /** The setting (or `in:<port>` input) it is about; only the editor's own checks set it. */
  field?: string
}

/** Nodes the editor frames together; no effect on runs. */
export interface FlowGroupDoc {
  id: string
  label?: string
  nodes: string[]
  /** Shown as one box in the editor. */
  collapsed?: boolean
}

export interface FlowDoc {
  id: string
  name: string
  description?: string
  /** Adapter the flow is built for, e.g. `onebot`. */
  adapter?: string
  bots: string[]
  /** False when the flow is turned off; missing means on. */
  enabled?: boolean
  nodes: FlowNodeDoc[]
  edges: FlowEdgeDoc[]
  groups?: FlowGroupDoc[]
  createdAt: number
  updatedAt: number
  issues: FlowIssue[]
  /** Triggers that an earlier trigger on one of the flow's bots keeps from running. */
  blocked?: (TriggerSlot & { botId: string })[]
}

export interface FlowSummary {
  id: string
  name: string
  description?: string
  adapter?: string
  bots: string[]
  enabled: boolean
  nodes: number
  errors: number
  warnings: number
  /** Who made it; a plugin's flows can only be removed through that plugin. */
  source?: { kind: 'user' | 'fairy' | 'plugin'; plugin?: string }
  /** `all`: on some bot none of the flow's triggers can run; `some`: a few cannot. */
  blocked?: 'all' | 'some'
  triggers: { id: string; type: string; source: 'message' | 'event' | 'schedule'; summary: string; skip: boolean }[]
  createdAt: number
  updatedAt: number
}

export interface TraceStep {
  nodeId: string
  exec?: string
  ms: number
  inputs?: Record<string, unknown>
  outputs?: Record<string, unknown>
  error?: string
  /** The node is set to be skipped; the run passed through it. */
  skipped?: boolean
}

export interface RunTrace {
  id: string
  flowId: string
  botId?: string
  test: boolean
  at: number
  text: string
  steps: TraceStep[]
  edges: string[]
  replies: string[]
  /** Platform API calls; in test runs recorded but not made. */
  calls?: { action: string; params: Record<string, any>; error?: string }[]
  /** What started the run when it was not a message: an event name, or `schedule`. */
  event?: string
  stopAt?: string
  error?: string
}

/** Live progress of a run, sent as each node starts and finishes. */
export interface RunStep {
  runId: string
  flowId: string
  test: boolean
  nodeId: string
  edgeId?: string
  status: 'running' | 'ok' | 'error' | 'skipped' | 'paused'
}

export interface PerfSample {
  t: number
  /** Percent of one CPU core. */
  cpu: number
  rss: number
  heapUsed: number
  heapTotal: number
  /** Event loop delay in ms. */
  loopMean: number
  loopMax: number
}

export interface StatsOverview {
  bots: { online: number; total: number }
  appPlugins: { enabled: number; total: number }
  botPlugins: { enabled: number }
  flows: { total: number; enabled: number; withErrors: number }
  commands: number
  providers: { total: number; passed: number }
  today: { received: number; sent: number; commands: number; flowRuns: number; flowErrors: number; llmCalls: number; llmTokens: number }
  versions: { mushin?: string; node: string; cordis?: string; plugins: { package: string; enabled: boolean; version?: string }[] }
  platform: string
  startedAt: number
  uptime: number
  dataBytes: number
  sample?: PerfSample
}

export interface StatsSeries {
  granularity: 'hour' | 'day'
  series: { key: string; name: string }[]
  points: { t: number; values: Record<string, number> }[]
}

export interface StatsTopRow {
  key: string
  name: string
  count: number
  /** The bot's name, for chats and users; botId is its id. */
  bot?: string
  botId?: string
  id?: string
  errors?: number
  tokens?: number
}

export interface PersonaExample {
  user: string
  assistant: string
}

export interface Persona {
  id: string
  name: string
  avatar?: string
  description?: string
  prompt: string
  examples: PersonaExample[]
  avoid?: string
  provider?: string
  model?: string
  temperature?: number
  tags: string[]
  createdAt: number
  updatedAt: number
}

export type PersonaDraft = Omit<Persona, 'id' | 'createdAt' | 'updatedAt'>

export interface PersonaRule {
  id?: string
  when: 'group' | 'user' | 'private' | 'time'
  ids?: string[]
  from?: string
  to?: string
  persona: string
}

export interface BotPersonaSettings {
  personas: string[]
  default?: string
  rules: PersonaRule[]
  command: { enabled: boolean; role: 'user' | 'admin' | 'master' }
  chats: { chat: string; persona: { id: string; name: string } }[]
}

export interface DatabaseStatus {
  driver: 'sqlite' | 'memory'
  path?: string
  size?: number
  tables: number
}

export interface DatabaseColumn {
  name: string
  type: string
  primary: boolean
  nullable: boolean
}

export interface DatabaseTable {
  name: string
  group: string
  primary: string[]
  columns: DatabaseColumn[]
  count: number
}

/** What a flow test case checks after its run; mirrors the server's `Assertion`. */
export type TestAssertion =
  | { kind: 'reply'; match: 'equals' | 'contains' | 'regex'; value: string; index?: number }
  | { kind: 'noReply' }
  | { kind: 'matched'; value: boolean }
  | { kind: 'visits'; node: string; not?: boolean }
  | { kind: 'branch'; node: string; exec: string }
  | { kind: 'variable'; scope: 'chat' | 'user' | 'flow'; name: string; value: string }
  | { kind: 'call'; action: string; not?: boolean }
  | { kind: 'noError' }
  | { kind: 'judge'; criterion: string }

export interface TestCaseInput {
  name: string
  input: {
    text?: string
    userName?: string
    private?: boolean
    mentioned?: boolean
    role?: 'master' | 'admin' | 'user'
    groupRole?: 'owner' | 'admin' | 'member'
    event?: { name: string; data?: Record<string, any> }
    schedule?: string
  }
  replies: string[]
  vars: { scope: 'chat' | 'user' | 'flow'; name: string; value: any }[]
  llm: { mode: 'mock' | 'real'; replies: string[] }
  expect: TestAssertion[]
}

export interface TestCase extends TestCaseInput {
  id: string
  createdAt: number
  updatedAt: number
}

export interface TestCaseResult {
  id: string
  name: string
  passed: boolean
  failures: { index: number; message: string }[]
  ms: number
  trace?: RunTrace
}

export interface TestRunSummary {
  flowId: string
  at: number
  source: string
  passed: number
  failed: number
  uncovered: string[]
  results: TestCaseResult[]
}

export interface FlowTests {
  cases: TestCase[]
  autoRun?: boolean
  lastRun?: TestRunSummary
}

/** Where a run on a bot is; `waiting` is waiting for a reply, `queued` for a resource another run holds. */
export type FlowRunStatus = 'queued' | 'running' | 'waiting' | 'ok' | 'error' | 'stopped'

/** A real run on a bot, from flows.history and the `flows/activity` event. */
export interface FlowRunInfo {
  id: string
  flowId: string
  flowName: string
  botId: string
  source: 'message' | 'event' | 'schedule'
  text: string
  user?: { id: string; name?: string }
  channel?: string
  status: FlowRunStatus
  node?: { id: string; type: string; label?: string; long?: boolean }
  startedAt: number
  endedAt?: number
  error?: string
  stoppedBy?: string
}

export interface BotActivity {
  botId: string
  state: 'idle' | 'replying' | 'running'
  run?: FlowRunInfo
  count: number
}

/** A test run waiting at a breakpoint, from the `flows/paused` event. */
export interface FlowPause {
  runId: string
  flowId: string
  nodeId: string
  inputs: Record<string, unknown>
  trace: RunTrace
}

export interface KnowledgeLearn {
  enabled: boolean
  channels: string[]
  every: number
  autoAccept: boolean
  dailyLimit: number
  provider: string
  model: string
}

export interface KnowledgeBase {
  id: string
  name: string
  description: string
  provider: string
  model: string
  dimension: number
  chunkSize: number
  chunkOverlap: number
  topK: number
  minScore: number
  bots: string[]
  commands: { enabled: boolean; role: 'user' | 'admin' | 'master' }
  learn: KnowledgeLearn
  createdAt: number
  updatedAt: number
}

/** A base as kb.list returns it, with its counts. */
export interface KnowledgeSummary extends KnowledgeBase {
  docs: number
  chunks: number
  embedded: number
  busy: boolean
  candidates: number
}

export type KnowledgeDocStatus = 'pending' | 'parsing' | 'embedding' | 'ready' | 'error'

export interface KnowledgeDoc {
  id: string
  base: string
  title: string
  kind: 'file' | 'url' | 'text' | 'notes' | 'learned'
  source: string
  format: string
  status: KnowledgeDocStatus
  error: string
  chars: number
  chunks: number
  createdAt: number
  updatedAt: number
}

export interface KnowledgeChunk {
  id: string
  base: string
  doc: string
  seq: number
  title: string
  text: string
  embedded: boolean
  edited: boolean
  meta: Record<string, any>
  createdAt: number
  updatedAt: number
}

export interface KnowledgeHit {
  id: string
  doc: string
  title: string
  text: string
  score: number
  similarity?: number
  coverage: number
  bm25: number
  ranks: { keyword?: number; vector?: number }
  fused: number
  base: string
  baseName: string
  docTitle: string
}

export interface KnowledgeProgress {
  base: string
  doc?: string
  stage: KnowledgeDocStatus | 'reindex' | 'done'
  done: number
  total: number
}

export interface KnowledgeCandidate {
  id: number
  base: string
  bot: string
  channel: string
  question: string
  answer: string
  status: 'pending' | 'accepted' | 'rejected'
  chunk: string
  createdAt: number
  updatedAt: number
}

export interface KnowledgeGraph {
  byVector: boolean
  total: number
  nodes: { id: string; doc: string; docTitle: string; title: string; text: string }[]
  edges: { source: string; target: string; similarity: number }[]
}
