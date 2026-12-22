import {
  type ChannelInfo, Context, currentPackageName, type DependencyGraph, describeMissing, dependencyReport, envReference, type LogTag, type MissingDependency, logTag, type Exporter, type Fiber, fiberError, fiberStatus, isMasked, Logger, mask, type Message,
  type MessageRecord, messageType, MushinError, type Plugin, type ProvidedItem, type Provenance, pluginSchema, randomId, resolveEnvReferences, type Segment, segmentsToText, Service, toJsonSchema,
  type UsageEvent, usage, validatePluginConfig, z, maskSecrets, restoreMasked, secretFields,
} from '@mushinjs/core'
import type {} from '@mushinjs/plugin-storage'
import { MessageArchive } from './archive'
import { Bot, type BotHooks, byteSize, type PluginRunReport, type Session } from './bot'
import { type CommandArg, type CommandDef, type CommandEntry, commandConflicts, type CommandSettings, commandMatches, commandUsage, DEFAULT_PREFIXES, helpText, parseArgs, requiredRole, splitCommand } from './commands'
import { type AdapterType, type BotPluginEntry, type BotRecord, type BotStatus, isSandbox, type PermissionProvider, type PluginRun, roleAtLeast } from './types'

declare module '@mushinjs/core' {
  interface Context {
    bots: BotManager
    bot: Bot
  }

  interface Events {
    'bots/changed'(): void
    'bots/status'(status: BotStatusInfo): void
    'bots/message'(record: MessageRecord): void
    'bots/log'(line: BotLogLine): void
    'bots/command'(call: CommandCall): void
    'bots/run'(run: PluginRun): void
  }
}

/** One log line written inside a bot's context: its adapter, its plugins, or the bot service itself. */
export interface BotLogLine {
  botId: string
  sn: number
  ts: number
  type: string
  name: string
  tag: LogTag
  text: string
  /** Record id of the message being handled when the line was written. */
  message?: string
}

/** A time as an ISO date-time or ms since the epoch, as ms. */
const timeInput = z.union([z.number(), z.string()]).transform((value, check) => {
  const ms = typeof value === 'number' ? value : Date.parse(value)
  if (Number.isNaN(ms)) {
    check.addIssue({ code: 'custom', message: `"${value}" is not a time` })
    return z.NEVER
  }
  return ms
})

/** What `bots.logs` can narrow the lines to. */
export interface LogFilter {
  limit?: number
  /** Only lines written while handling this message (its record id). */
  message?: string
  /** Times in ms since the epoch. */
  since?: number
  until?: number
  /** Case-insensitive text the line contains. */
  query?: string
  /** This level and above. */
  level?: 'debug' | 'info' | 'warn' | 'error'
}

const LEVELS = ['debug', 'info', 'warn', 'error']

/**
 * Orders log lines read from the daily files. Appending is asynchronous, so lines written in the same
 * millisecond can land in the file out of order; the sequence number breaks the tie.
 */
export const byTime = (a: { ts: number; sn: number }, b: { ts: number; sn: number }) => a.ts - b.ts || a.sn - b.sn
const DAY = 86_400_000

/** A message ran a registered command. */
export interface CommandCall {
  botId: string
  name: string
  source: CommandEntry['source']
  userId: string
  channel: ChannelInfo
  at: number
}

export interface RunCommandInput {
  bot: string
  command: string
  target?: 'master' | 'group'
  group?: string
  user?: string
}

/** Lists commands a plugin provides on a bot, e.g. the command nodes of the flows attached to it. */
export type CommandProvider = (botId: string) => CommandEntry[]

/**
 * A command an app plugin answers on the bots it is turned on for (`BotRecord.appPlugins`), or, when the plugin
 * picks the bots itself, on the bots `bots` picks.
 */
interface AppCommand {
  def: CommandDef
  plugin: string
  fiber: Fiber
  handler: (session: Session) => Promise<unknown> | unknown
  bots?: (botId: string) => boolean
}

/** A chat plugin across the project, for the Plugins page: its switch and the bots that have it on. */
export interface ProjectChatPlugin {
  package: string
  kind: 'app' | 'bot'
  /** For a bot plugin, its project switch; an app plugin's is its entry on the Plugins page. */
  enabled: boolean
  /** An essential bot plugin has no project switch. */
  essential?: boolean
  /** Bots that have it on. */
  bots: string[]
}

export interface BotStatusInfo {
  id: string
  status: BotStatus
  error?: string
  selfId?: string
  selfAccount?: string
  selfName?: string
  selfAvatar?: string
  /** An address that adds the bot to a group or server, from `bot.setInvite()`. */
  invite?: string
}

interface Runtime {
  fiber?: Fiber
  ctx?: Context
  bot?: Bot
  plugins: Map<string, Fiber>
  pluginErrors: Map<string, string>
  /** Last connection status written to the global log. */
  logged?: BotStatus
}

const STORAGE_KEY = 'bots'
const BUFFER_SIZE = 500
/** Plugin runs kept in memory for each bot; older ones stay in the daily files. */
const RUN_BUFFER_SIZE = 300
const LOG_BUFFER_SIZE = 500
// Bot logs include debug lines (e.g. why llm-chat skipped a message); the main log stream does not.
const LOG_LEVEL_DEBUG = 3
const plainExporter: Exporter = { colors: false, export() {} }

const adapterInput = z.object({
  type: z.string().describe('Adapter type id from bots.adapters, e.g. "onebot"'),
  config: z.record(z.string(), z.any()).describe('Adapter config matching the schema from bots.adapters'),
})

/** Messages whose costs are kept; older ones are forgotten. */
const USAGE_MESSAGES = 2000
/** A runaway loop on one message stops being recorded after this many costs. */
const USAGE_EVENTS_PER_MESSAGE = 200

/** What handling one message cost; see `bots.usage`. */
export interface MessageUsage {
  events: UsageEvent[]
  /** Size on the wire, roughly. */
  bytes?: number
  /** For a sent message: how long the platform took to accept it. */
  sendMs?: number
  /** For a sent message: the incoming message being handled when it was sent. */
  cause?: string
  /** For an incoming message: what was sent while handling it. */
  replies: string[]
}

const idInput = z.object({ id: z.string().describe('Bot id from bots.list') })
const commandSettingsInput = z.object({
  prefixes: z.array(z.string().min(1)).optional().describe('Command prefixes; default ["/"]'),
  help: z.boolean().optional().describe('Answer /help with the list of commands; on unless false'),
  helpTitle: z.string().optional().describe('First line of the /help menu'),
  admins: z.array(z.string()).optional().describe('Deprecated: admins now live in the permissions plugin (permissions.update)'),
  helpByRole: z.boolean().optional().describe('/help lists only the commands the asker may run'),
})

/** Answers `/help` when nothing else on the bot registers a command called help. */
const HELP_COMMAND = { name: 'help', description: '列出所有指令' }

const pluginInput = idInput.extend({ package: z.string().describe('Plugin package name from bots.plugins.list: a bot plugin, or an app plugin with chat commands') })

/**
 * Owns bot records and runs each enabled bot in its own isolated context:
 * the `bot` service, the adapter connection and the bot's plugins live there.
 */
export class BotManager extends Service {
  static inject = ['storage', 'actions', 'manager']

  private home: Context
  private records: BotRecord[] = []
  private adapterStore = new Map<string, AdapterType>()
  private runtimes = new Map<string, Runtime>()
  private startErrors = new Map<string, string>()
  private buffers = new Map<string, MessageRecord[]>()
  /** Messages in the database, when the database plugin runs. */
  private archive?: MessageArchive
  /** Runtime fiber of each running bot, to attribute log lines to the bot that wrote them. */
  private runtimeFibers = new Map<Fiber, string>()
  private logs = new Map<string, BotLogLine[]>()
  /** Sequence numbers of recent bot log lines; still recognized after the bot that wrote them stops. */
  private botLogSns = new Set<number>()
  private commandProviders = new Set<CommandProvider>()
  private appCommands = new Set<AppCommand>()
  /** Bot plugins turned off for the whole project; they run on no bot, whatever each bot says. */
  private projectOff = new Set<string>()
  private runs = new Map<string, PluginRun[]>()
  /** The context that registered each adapter, to tell which installed plugin adds it. */
  private adapterFibers = new Map<string, Fiber>()
  private permissionProvider?: PermissionProvider

  constructor(ctx: Context) {
    super(ctx, 'bots')
    this.home = ctx
  }

  /**
   * Bot lifecycle lines for the global log, tagged `bot` in the dashboard. Written from the manager's
   * own context, so they stay out of the bot's log, which has its own lines from inside the bot.
   */
  private get logger() {
    return this.home.logger('bot')
  }

  async *[Service.init]() {
    const stored = await this.home.storage.get<{ bots: BotRecord[]; off?: string[] }>(STORAGE_KEY)
    this.records = stored?.bots ?? []
    this.projectOff = new Set(stored?.off ?? [])
    for (const record of this.records) {
      for (const plugin of record.plugins ?? []) plugin.package = currentPackageName(plugin.package)
    }
    this.logger.info('loaded %d bot(s)', this.records.length)
    yield this.home.logger.exporter({
      colors: false,
      levels: { default: LOG_LEVEL_DEBUG },
      export: (message) => this.captureLog(message),
    })
    yield* this.defineActions()
    // The Plugins page shows how many commands and adapters each plugin adds.
    yield this.home.manager.defineProvides(() => this.provided())
    this.home.inject(['model', 'database'], async (ctx) => {
      const archive = new MessageArchive(ctx, (error) => this.logger.warn('saving a message to the database failed: %s', error))
      this.archive = archive
      ctx.effect(() => () => {
        if (this.archive === archive) this.archive = undefined
      }, 'bots message archive')
      try {
        const imported = await archive.start()
        if (imported) this.logger.info('imported %d message(s) from the message logs into the database', imported)
      } catch (error) {
        this.logger.warn('importing the message logs into the database failed: %s', error)
        if (this.archive === archive) this.archive = undefined
      }
    })
    if (this.home.offline) this.logger.info('offline: bots are not started')
    for (const record of this.home.offline ? [] : this.records) {
      if (record.enabled && this.adapterStore.has(record.adapter.type)) this.startSafely(record.id)
    }
  }

  // ---- adapters ----

  /** Registers an adapter type. Bots using it start when it loads and stop when it unloads. */
  defineAdapter<C>(adapter: AdapterType<C>) {
    const ctx = this.ctx
    return ctx.effect(() => {
      if (this.adapterStore.has(adapter.id)) throw new Error(`adapter "${adapter.id}" is already defined`)
      this.adapterStore.set(adapter.id, adapter)
      this.adapterFibers.set(adapter.id, ctx.fiber)
      this.logger.info('adapter %s is available', adapter.id)
      this.secureRecords(adapter as AdapterType).catch((error) => this.logger.warn('could not move the %s secrets of bots to .env: %s', adapter.id, error))
      for (const record of this.records) {
        if (this.home.offline) break
        if (record.enabled && record.adapter.type === adapter.id && !this.runtimes.has(record.id)) {
          this.startSafely(record.id)
        }
      }
      ctx.emit('bots/changed')
      return async () => {
        this.adapterStore.delete(adapter.id)
        this.adapterFibers.delete(adapter.id)
        this.logger.info('adapter %s was removed', adapter.id)
        for (const record of this.records) {
          if (record.adapter.type !== adapter.id || !this.runtimes.has(record.id)) continue
          await this.stopRuntime(record.id)
          this.startErrors.set(record.id, `Adapter "${adapter.id}" was unloaded`)
          this.emitStatus(record.id)
        }
        ctx.emit('bots/changed')
      }
    }, `bots.defineAdapter(${adapter.id})`)
  }

  /** The adapters by their `order`, then in the order they were added. */
  adapters() {
    const list = [...this.adapterStore.values()]
    list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    return list.map((adapter) => ({
      id: adapter.id,
      displayName: adapter.displayName,
      ...(adapter.description ? { description: adapter.description } : {}),
      ...(adapter.icon ? { icon: adapter.icon } : {}),
      ...(adapter.color ? { color: adapter.color } : {}),
      configSchema: toJsonSchema(adapter.config),
      secrets: adapter.secrets ?? [],
      segments: adapter.segments,
      groupRoles: !!adapter.groupRoles,
      avatars: adapter.avatars ?? {},
      hiddenFields: adapter.hiddenFields ?? {},
      links: adapter.links ?? [],
      ...(adapter.qrSetup ? { qrSetup: adapter.qrSetup } : {}),
    }))
  }

  /** Adapters that can send every segment in a message. */
  platformsFor(segments: Segment[]) {
    return [...this.adapterStore.values()]
      .filter((adapter) => segments.every((s) => adapter.segments.includes(s.type)))
      .map((adapter) => adapter.id)
  }

  // ---- records ----

  get(id: string) {
    const record = this.records.find((item) => item.id === id)
    if (!record) throw new MushinError('not_found', `No bot with id "${id}"`)
    return record
  }

  bot(id: string) {
    return this.runtimes.get(id)?.bot
  }

  status(id: string): BotStatusInfo {
    const bot = this.bot(id)
    const saved = this.records.find((item) => item.id === id)?.lastSelf
    if (bot) {
      const previous = !bot.selfId || bot.selfId === saved?.selfId ? saved : undefined
      return {
        id, status: bot.status, error: bot.error, invite: bot.invite,
        selfId: bot.selfId ?? previous?.selfId, selfName: bot.selfName ?? previous?.selfName,
        selfAvatar: bot.selfAvatar ?? previous?.selfAvatar, selfAccount: bot.selfAccount ?? previous?.selfAccount,
      }
    }
    const error = this.startErrors.get(id)
    return { id, status: error ? 'error' : 'offline', error, ...saved }
  }

  private emitStatus(id: string) {
    this.home.emit('bots/status', this.status(id))
  }

  /** Moves adapter secrets an older version saved in plain text to .env, once the adapter is known. */
  private async secureRecords(adapter: AdapterType) {
    let moved = 0
    for (const record of this.records) {
      if (record.adapter.type !== adapter.id) continue
      const result = await this.secureConfig(adapter.id, record, record.adapter.config)
      record.adapter = { ...record.adapter, config: result.config }
      moved += result.moved.length
    }
    if (moved) {
      await this.save()
      this.logger.info('moved %d %s bot secret(s) to .env', moved, adapter.id)
    }
  }

  /** Puts the secrets of an adapter config into .env and returns the config with `${NAME}` references. */
  private secureConfig(type: string, record: Pick<BotRecord, 'id' | 'name'> & { adapter?: BotRecord['adapter'] }, config: Record<string, any>) {
    const owner = /[A-Za-z0-9]/.test(record.name) ? record.name : record.id
    return this.home.storage.secrets.moveIn(config, { keys: this.adapterStore.get(type)?.secrets ?? [], name: ['bot', owner], previous: record.adapter?.config })
  }

  private redact(record: BotRecord) {
    const secrets = this.adapterStore.get(record.adapter.type)?.secrets ?? []
    const config = { ...record.adapter.config }
    for (const key of secrets) {
      // A `${NAME}` reference is not a secret: it shows where the value is.
      if (typeof config[key] === 'string' && config[key] && envReference(config[key]) === undefined) config[key] = mask(config[key])
    }
    const { lastSelf, ...visible } = record
    return { ...visible, adapter: { ...record.adapter, config } }
  }

  describe(record: BotRecord) {
    return { ...this.redact(record), ...this.status(record.id), connection: this.connectionOf(record) }
  }

  private connectionOf(record: BotRecord) {
    try {
      return this.adapterStore.get(record.adapter.type)?.describe?.(record.adapter.config, record.id)
    } catch {}
  }

  list() {
    return this.records.map((record) => this.describe(record))
  }

  private async save() {
    await this.home.storage.set(STORAGE_KEY, { bots: this.records, ...(this.projectOff.size ? { off: [...this.projectOff] } : {}) })
    this.home.emit('bots/changed')
  }

  private validateAdapter(type: string, config: unknown) {
    const adapter = this.adapterStore.get(type)
    if (!adapter) {
      const known = [...this.adapterStore.keys()].join(', ') || 'none'
      throw new MushinError('invalid_input', `Unknown adapter "${type}". Loaded adapters: ${known}`)
    }
    const result = adapter.config.safeParse(config)
    if (!result.success) throw new MushinError('invalid_input', z.prettifyError(result.error), result.error.issues)
    return result.data as Record<string, any>
  }

  /**
   * A new bot's adapter config. A bot created stopped may be saved half filled in (its connection
   * set up later, e.g. "connect later" in the dashboard); it is checked again when it starts.
   */
  private adapterConfigFor(input: { adapter: { type: string; config: Record<string, any> }; enabled?: boolean }) {
    try {
      return this.validateAdapter(input.adapter.type, input.adapter.config)
    } catch (error) {
      if (input.enabled !== false || !this.adapterStore.has(input.adapter.type)) throw error
      return { ...input.adapter.config }
    }
  }

  async create(input: { name: string; adapter: { type: string; config: Record<string, any> }; plugins?: { package: string; config?: Record<string, any> }[]; enabled?: boolean; provider?: string; commands?: CommandSettings }) {
    const id = randomId()
    const record: BotRecord = {
      id,
      name: input.name,
      enabled: input.enabled ?? true,
      adapter: { type: input.adapter.type, config: (await this.secureConfig(input.adapter.type, { id, name: input.name }, this.adapterConfigFor(input))).config },
      plugins: [],
      provider: input.provider,
      ...(input.commands ? { commands: input.commands } : {}),
      createdAt: Date.now(),
    }
    for (const item of input.plugins ?? []) {
      const plugin = await this.loadBotPlugin(item.package)
      validatePluginConfig(plugin, item.config ?? {})
      record.plugins.push({ package: item.package, enabled: true, config: await this.securePlugin(record, item.package, plugin, item.config ?? {}) })
    }
    this.records.push(record)
    await this.save()
    this.logger.info('created bot %s', this.label(record))
    if (record.enabled) await this.start(id).catch(() => {})
    return this.describe(record)
  }

  async update(id: string, patch: { name?: string; adapter?: { type: string; config: Record<string, any> }; provider?: string | null; commands?: CommandSettings }) {
    const record = this.get(id)
    if (patch.commands !== undefined) record.commands = { ...record.commands, ...patch.commands }
    if (patch.name !== undefined) record.name = patch.name
    if (patch.provider !== undefined) record.provider = patch.provider ?? undefined
    if (patch.adapter) {
      const secrets = this.adapterStore.get(patch.adapter.type)?.secrets ?? []
      const config = { ...patch.adapter.config }
      for (const key of secrets) {
        if (isMasked(config[key])) config[key] = record.adapter.config[key]
      }
      const next = (await this.secureConfig(patch.adapter.type, record, this.validateAdapter(patch.adapter.type, config))).config
      const old = record.adapter.config
      const keys = patch.adapter.type === 'qq' ? ['appId', 'sandbox', 'endpoint'] : ['mode', 'url', 'path']
      if (record.adapter.type !== patch.adapter.type || keys.some((key) => old[key] !== next[key])) delete record.lastSelf
      record.adapter = { type: patch.adapter.type, config: next }
    }
    await this.save()
    this.logger.info('updated bot %s', this.label(record))
    // The running bot reads its name and command settings from the record, so changing only them needs no restart.
    const restart = patch.adapter !== undefined || patch.provider !== undefined
    if (record.enabled && restart) await this.start(id).catch(() => {})
    return this.describe(record)
  }

  async remove(id: string) {
    const record = this.get(id)
    await this.stopRuntime(id)
    this.records = this.records.filter((item) => item !== record)
    this.buffers.delete(id)
    this.logs.delete(id)
    this.runs.delete(id)
    this.startErrors.delete(id)
    await this.save()
    this.logger.info('deleted bot %s', this.label(record))
    return { deleted: id }
  }

  // ---- runtimes ----

  private startSafely(id: string) {
    this.start(id).catch((error) => this.logger.warn('failed to start bot %s: %s', id, error))
  }

  async start(id: string) {
    const record = this.get(id)
    await this.stopRuntime(id)
    this.startErrors.delete(id)
    const adapter = this.adapterStore.get(record.adapter.type)
    if (!adapter) {
      const message = `Adapter "${record.adapter.type}" is not loaded; enable its plugin`
      this.startErrors.set(id, message)
      this.emitStatus(id)
      this.logger.warn('cannot start bot %s: %s', this.label(record), message)
      throw new MushinError('unavailable', message)
    }

    const runtime: Runtime = { plugins: new Map(), pluginErrors: new Map() }
    const loaded: { entry: BotPluginEntry; plugin: Plugin }[] = []
    for (const entry of record.plugins) {
      if (!entry.enabled || this.projectOff.has(entry.package)) continue
      try {
        const plugin = await this.loadBotPlugin(entry.package)
        // A key an older version or a hand edit left in plain text moves to .env.
        const secured = await this.securePlugin(record, entry.package, plugin, entry.config ?? {}, entry.config)
        if (JSON.stringify(secured) !== JSON.stringify(entry.config ?? {})) {
          entry.config = secured
          await this.save()
        }
        loaded.push({ entry, plugin })
      } catch (error) {
        runtime.pluginErrors.set(entry.package, error instanceof Error ? error.message : String(error))
      }
    }

    const hooks: BotHooks = {
      record: (partial) => this.record(partial),
      status: (bot) => {
        if (this.runtimes.get(id) !== runtime) return
        runtime.bot = bot
        if (bot.status === 'online' && bot.selfId && (bot.platform === 'qq' || bot.platform === 'onebot')) {
          const { selfName, selfAvatar, selfAccount } = this.status(id)
          const previous = record.lastSelf
          if (previous?.selfId !== bot.selfId || previous.selfName !== selfName || previous.selfAvatar !== selfAvatar || previous.selfAccount !== selfAccount) {
            record.lastSelf = { selfId: bot.selfId, selfName, selfAvatar, selfAccount }
            this.save().catch((error) => this.logger.warn('could not save bot identity: %s', error))
          }
        }
        // Connecting is left to the bot's own log, so a reconnect loop writes one error line here, not one per try.
        if (bot.status !== 'connecting' && bot.status !== runtime.logged && (runtime.logged || bot.status !== 'offline')) {
          runtime.logged = bot.status
          if (bot.status === 'error') this.logger.warn('bot %s: error (%s)', this.label(record), bot.error ?? 'no details')
          else this.logger.info('bot %s is %s', this.label(record), bot.status)
        }
        this.emitStatus(id)
      },
      commands: (bot) => this.commands(bot.id),
      commandCalled: (bot, entry, session) => {
        this.home.emit('bots/command', { botId: bot.id, name: entry.name, source: entry.source, userId: session.user.id, channel: session.channel, at: Date.now() })
      },
      builtinCommand: (bot, entry, session) => {
        if (entry.name !== HELP_COMMAND.name) return
        let entries = this.commands(bot.id)
        if (bot.record.commands?.helpByRole) {
          const role = session.role()
          entries = entries.filter((item) => {
            const required = requiredRole(item)
            return !required || roleAtLeast(role, required)
          })
        }
        return helpText(entries, bot.record.commands)
      },
      roleOf: (bot, userId) => this.permissionProvider?.roleOf(bot.id, userId),
      appCommand: (bot, entry) => this.appCommandFor(bot.id, entry),
      pluginRun: (bot, run, fiber) => this.recordRun(bot.id, run, fiber),
      usageScope: (bot, message) => {
        const entry = this.usageEntry(bot.id, message.id, true)!
        entry.bytes = byteSize(message.segments)
        return {
          botId: bot.id,
          messageId: message.id,
          report: (event) => {
            const target = this.usageEntry(bot.id, message.id, true)!
            if (target.events.length < USAGE_EVENTS_PER_MESSAGE) target.events.push(event)
          },
        }
      },
      sent: (bot, message, transfer) => {
        const entry = this.usageEntry(bot.id, message.id, true)!
        Object.assign(entry, { bytes: transfer.bytes }, transfer.ms !== undefined ? { sendMs: transfer.ms } : {}, transfer.cause ? { cause: transfer.cause } : {})
        if (transfer.cause) this.usageEntry(bot.id, transfer.cause)?.replies.push(message.id)
      },
    }
    this.runtimes.set(id, runtime)
    runtime.fiber = this.home.isolate('bot').plugin({
      name: `bot:${record.name}`,
      apply: (ctx: Context) => {
        runtime.ctx = ctx
        this.runtimeFibers.set(ctx.fiber, id)
        ctx.effect(() => () => this.runtimeFibers.delete(ctx.fiber), 'bot log attribution')
        const enabled = loaded.map(({ entry }) => entry.package.replace(/^@mushinjs\/bot-plugin-/, ''))
        ctx.logger('bot').info('starting with the %s adapter; plugins: %s', record.adapter.type, enabled.join(', ') || 'none')
        for (const [name, error] of runtime.pluginErrors) ctx.logger('bot').warn('plugin %s did not load: %s', name, error)
        ctx.plugin(Bot, { record, hooks })
        // Secrets are `${NAME}` references to .env; the adapter and plugins get the values.
        ctx.plugin(adapter.plugin, this.home.storage.secrets.resolveAll(record.adapter.config, adapter.secrets ?? []))
        for (const { entry, plugin } of loaded) runtime.plugins.set(entry.package, ctx.plugin(plugin, resolveEnvReferences(entry.config)))
      },
    })
    await runtime.fiber
    runtime.bot = runtime.ctx?.get('bot') ?? runtime.bot
    const error = fiberError(runtime.fiber)
    if (error) this.logger.warn('bot %s failed to start: %s', this.label(record), error)
    else this.logger.info('started bot %s with the %s adapter', this.label(record), record.adapter.type)
    this.emitStatus(id)
    return this.status(id)
  }

  private async stopRuntime(id: string) {
    const runtime = this.runtimes.get(id)
    if (!runtime) return
    this.runtimes.delete(id)
    await runtime.fiber?.dispose()
    this.logger.info('stopped bot %s', this.label(this.records.find((item) => item.id === id) ?? id))
    this.emitStatus(id)
  }

  async setEnabled(id: string, enabled: boolean) {
    const record = this.get(id)
    record.enabled = enabled
    await this.save()
    if (enabled) return this.start(id)
    await this.stopRuntime(id)
    return this.status(id)
  }

  /** Log lines name a bot by its id; the dashboard links it to the bot. */
  private label(record: BotRecord | string) {
    return typeof record === 'string' ? record : record.id
  }

  // ---- bot plugins ----

  async loadBotPlugin(name: string) {
    const entry = await this.home.manager.findPackage(name)
    if (!entry) throw new MushinError('not_found', `Bot plugin "${name}" is not installed`)
    if (entry.manifest.kind !== 'bot') throw new MushinError('invalid_input', `"${name}" is an app plugin, not a bot plugin`)
    return this.home.manager.loadPlugin(name)
  }

  /**
   * The plugins a bot can turn on: every installed bot plugin, then each app plugin with chat commands (`kind: 'app'`),
   * with whether it is on for this bot and whether it is turned off for the whole project.
   */
  async plugins(id: string, mcp = false) {
    const record = this.get(id)
    const graph = await this.home.manager.graph()
    const apps = this.chatApps()
    const appEntries = graph.catalog
      .filter((entry) => entry.manifest.kind === 'app' && (apps.has(entry.package) || record.appPlugins?.includes(entry.package)))
      .map((entry) => {
        const commands = apps.get(entry.package)
        const enabled = !!record.appPlugins?.includes(entry.package)
        return {
          package: entry.package,
          kind: 'app' as const,
          version: entry.version,
          manifest: entry.manifest,
          enabled,
          // Its commands are only known while it runs; an app plugin that does not run is off on the Plugins page.
          ...(commands ? { commands } : { projectOff: true }),
          status: enabled && commands ? 'active' : 'disabled',
        }
      })
    return [...await this.botPlugins(id, graph, mcp), ...appEntries]
  }

  private async botPlugins(id: string, graph: DependencyGraph, mcp: boolean) {
    const record = this.get(id)
    const runtime = this.runtimes.get(id)
    const catalog = graph.catalog.filter((entry) => entry.manifest.kind === 'bot')
    return Promise.all(catalog.map(async (entry) => {
      const configured = record.plugins.find((item) => item.package === entry.package)
      const fiber = runtime?.plugins.get(entry.package)
      // A read through MCP must never import a local draft just to discover its schema.
      const runtimeOnly = mcp && entry.local
      let configSchema
      let secrets: string[] = []
      try {
        const plugin = runtimeOnly ? fiber?.runtime : await this.home.manager.loadPlugin(entry.package)
        if (plugin) {
          configSchema = pluginSchema(plugin)
          secrets = secretFields(plugin)
        }
      } catch {}
      const report = dependencyReport(graph, entry.package)
      const missing = this.missingApps(report.requires)
      const projectOff = this.projectOff.has(entry.package)
      let status: string = configured?.enabled && !projectOff ? (runtime ? fiberStatus(fiber) : 'disabled') : 'disabled'
      if (status === 'pending' && missing.length) status = 'missing'
      return {
        package: entry.package,
        kind: 'bot' as const,
        ...(projectOff ? { projectOff } : {}),
        version: entry.version,
        manifest: entry.manifest,
        enabled: !!configured?.enabled,
        config: runtimeOnly && !configSchema ? {} : maskSecrets(configured?.config ?? {}, secrets),
        configSchema,
        status,
        error: runtime?.pluginErrors.get(entry.package) ?? (status === 'missing' ? describeMissing(missing) : fiberError(fiber)),
        dependencies: { requires: report.requires, optional: report.optional },
        ...(missing.length ? { missing } : {}),
      }
    }))
  }

  /** Required app plugins that are not installed, do not fit or are disabled. */
  private missingApps(requires: ReturnType<typeof dependencyReport>['requires']): MissingDependency[] {
    return requires
      .filter((dep) => dep.problem === 'not-installed' || dep.problem === 'version' || dep.problem === 'disabled')
      .map((dep) => ({ package: dep.package, range: dep.range, reason: dep.problem as MissingDependency['reason'], ...(dep.version ? { version: dep.version } : {}) }))
  }

  /** The bot's entry for a plugin in `plugins()`. */
  private async pluginInfo(id: string, name: string) {
    return (await this.plugins(id)).find((item) => item.package === name)
  }

  /** Turns an app plugin's chat commands on or off for one bot. */
  private async setAppPlugin(id: string, name: string, enabled: boolean) {
    const record = this.get(id)
    const list = new Set(record.appPlugins ?? [])
    if (enabled) list.add(name)
    else list.delete(name)
    record.appPlugins = [...list]
    await this.save()
    this.logger.info('%s the commands of %s on bot %s', enabled ? 'turned on' : 'turned off', name, this.label(record))
    return this.pluginInfo(id, name)
  }

  async enablePlugin(id: string, name: string, config?: Record<string, any>) {
    const record = this.get(id)
    if ((await this.home.manager.findPackage(name))?.manifest.kind === 'app') {
      if (config) throw new MushinError('invalid_input', `${name} is an app plugin: its settings are on the Plugins page (plugins.configure)`)
      return this.setAppPlugin(id, name, true)
    }
    const plugin = await this.loadBotPlugin(name)
    const missing = this.missingApps(dependencyReport(await this.home.manager.graph(), name).requires)
    if (missing.length) {
      throw new MushinError('unavailable', `${name} cannot run on this bot yet. ${describeMissing(missing)}; enable them on the plugins page`, { missing })
    }
    let entry = record.plugins.find((item) => item.package === name)
    let nextConfig = restoreMasked(config ?? entry?.config ?? {}, entry?.config, secretFields(plugin))
    validatePluginConfig(plugin, nextConfig)
    nextConfig = await this.securePlugin(record, name, plugin, nextConfig, entry?.config)
    if (!entry) {
      entry = { package: name, enabled: true, config: nextConfig }
      record.plugins.push(entry)
    }
    entry.enabled = true
    entry.config = nextConfig
    await this.save()
    this.logger.info('enabled plugin %s on bot %s', name, this.label(record))
    this.reloadPlugin(id, entry, plugin)
    return this.pluginInfo(id, name)
  }

  async disablePlugin(id: string, name: string) {
    const record = this.get(id)
    if ((await this.home.manager.findPackage(name))?.manifest.kind === 'app' || record.appPlugins?.includes(name)) return this.setAppPlugin(id, name, false)
    const entry = record.plugins.find((item) => item.package === name)
    if (!entry) throw new MushinError('not_found', `${name} is not configured on this bot`)
    entry.enabled = false
    await this.save()
    this.logger.info('disabled plugin %s on bot %s', name, this.label(record))
    const runtime = this.runtimes.get(id)
    const fiber = runtime?.plugins.get(name)
    runtime?.plugins.delete(name)
    await fiber?.dispose()
    return this.pluginInfo(id, name)
  }

  async configurePlugin(id: string, name: string, config: Record<string, any>) {
    const record = this.get(id)
    if ((await this.home.manager.findPackage(name))?.manifest.kind === 'app') {
      throw new MushinError('invalid_input', `${name} is an app plugin: its settings are on the Plugins page (plugins.configure), the same for every bot`)
    }
    const entry = record.plugins.find((item) => item.package === name)
    if (!entry) return this.enablePlugin(id, name, config)
    const plugin = await this.loadBotPlugin(name)
    const next = restoreMasked(config, entry.config, secretFields(plugin))
    validatePluginConfig(plugin, next)
    entry.config = await this.securePlugin(record, name, plugin, next, entry.config)
    await this.save()
    this.logger.info('config of plugin %s on bot %s changed', name, this.label(record))
    if (entry.enabled) this.reloadPlugin(id, entry, plugin)
    return this.pluginInfo(id, name)
  }

  /** Puts the plain values of a bot plugin's secret fields into .env and returns the config with `${NAME}` references. */
  private async securePlugin(record: Pick<BotRecord, 'id' | 'name'>, name: string, plugin: Plugin, config: Record<string, any>, previous?: Record<string, any>) {
    const keys = secretFields(plugin)
    if (!keys.length) return config
    const short = name.replace(/^@[^/]+\//, '').replace(/^(?:mushin-)?(?:bot-)?plugin-/, '')
    return (await this.home.storage.secrets.moveIn(config, { keys, name: ['bot', record.name || record.id, short], previous })).config
  }

  private reloadPlugin(id: string, entry: BotPluginEntry, plugin: Plugin) {
    const runtime = this.runtimes.get(id)
    if (!runtime?.ctx || this.projectOff.has(entry.package)) return
    runtime.plugins.get(entry.package)?.dispose()
    runtime.pluginErrors.delete(entry.package)
    runtime.plugins.set(entry.package, runtime.ctx.plugin(plugin, resolveEnvReferences(entry.config)))
  }

  /**
   * Turns a bot plugin on or off for the whole project. Off, it runs on no bot; each bot keeps its own switch and
   * settings, so turning it back on starts it again where it was on.
   */
  async setProjectPlugin(name: string, enabled: boolean) {
    const entry = await this.home.manager.findPackage(name)
    if (!entry) throw new MushinError('not_found', `Plugin "${name}" is not installed`)
    if (entry.manifest.kind !== 'bot') throw new MushinError('invalid_input', `${name} is an app plugin: turn it on or off for the project with plugins.enable or plugins.disable`)
    if (!enabled && entry.manifest.essential) throw new MushinError('forbidden', `${name} cannot be turned off for the whole project; turn it off on each bot instead`)
    if (enabled === !this.projectOff.has(name)) return this.projectPlugin(name)
    if (enabled) this.projectOff.delete(name)
    else this.projectOff.add(name)
    await this.save()
    this.logger.info('%s %s for every bot', enabled ? 'turned on' : 'turned off', name)
    for (const record of this.records) {
      const item = record.plugins.find((plugin) => plugin.package === name && plugin.enabled)
      const runtime = this.runtimes.get(record.id)
      if (!item || !runtime) continue
      if (enabled) {
        try {
          this.reloadPlugin(record.id, item, await this.loadBotPlugin(name))
        } catch (error) {
          runtime.pluginErrors.set(name, error instanceof Error ? error.message : String(error))
        }
      } else {
        const fiber = runtime.plugins.get(name)
        runtime.plugins.delete(name)
        await fiber?.dispose()
      }
    }
    return this.projectPlugin(name)
  }

  /**
   * The chat plugins across the project: each bot plugin with its project switch, and each app plugin with chat
   * commands, with the bots that have it on.
   */
  async projectPlugins(): Promise<ProjectChatPlugin[]> {
    const catalog = (await this.home.manager.graph()).catalog
    const apps = this.chatApps()
    return catalog
      .filter((entry) => entry.manifest.kind === 'bot' || apps.has(entry.package))
      .map((entry) => {
        const bot = entry.manifest.kind === 'bot'
        return {
          package: entry.package,
          kind: bot ? 'bot' as const : 'app' as const,
          enabled: bot ? !this.projectOff.has(entry.package) : true,
          ...(bot && entry.manifest.essential ? { essential: true } : {}),
          bots: this.records
            .filter((record) => (bot ? record.plugins.some((item) => item.package === entry.package && item.enabled) : record.appPlugins?.includes(entry.package)))
            .map((record) => record.id),
        }
      })
  }

  private async projectPlugin(name: string) {
    return (await this.projectPlugins()).find((item) => item.package === name)
  }

  // ---- commands ----

  /** Adds commands to every bot's list. Removed when the calling plugin unloads. */
  defineCommands(provider: CommandProvider) {
    return this.ctx.effect(() => {
      this.commandProviders.add(provider)
      return () => this.commandProviders.delete(provider)
    }, 'bots.defineCommands()')
  }

  /**
   * Answers a command from an app plugin, such as `/persona`, on the bots the user turned the plugin on for (on the
   * bot's Plugins page, or with `bots.plugins.enable`). A plugin that decides itself which bots answer, from its own
   * per-bot settings, passes `bots`, and then has no switch on the bot's page. It answers after flows, like `/help`,
   * and shows in the command list of each bot it answers on.
   */
  defineCommand(def: CommandDef, handler: AppCommand['handler'], options: { bots?: (botId: string) => boolean } = {}) {
    const ctx = this.ctx
    const command: AppCommand = { def, plugin: ctx.fiber.name, fiber: ctx.fiber, handler, bots: options.bots }
    return ctx.effect(() => {
      this.appCommands.add(command)
      return () => this.appCommands.delete(command)
    }, `bots.defineCommand(${def.name})`)
  }

  /** The app plugin command behind a command entry, if an app plugin answers it. */
  appCommandFor(botId: string, entry: CommandEntry) {
    if (entry.source.kind !== 'plugin') return
    return [...this.appCommands].find((item) => item.plugin === entry.source.id && commandMatches(item.def, entry.name) && this.answersOn(item, botId))
  }

  /** Whether an app plugin's command answers on a bot: the plugin's own choice, or the bot's switch for the plugin. */
  private answersOn(command: AppCommand, botId: string) {
    if (command.bots) return command.bots(botId)
    const name = this.home.manager.packageOf(command.fiber)
    return !!name && !!this.records.find((record) => record.id === botId)?.appPlugins?.includes(name)
  }

  /** App plugins whose commands have a switch on each bot, with the names of those commands, by package. */
  private chatApps() {
    const apps = new Map<string, string[]>()
    for (const command of this.appCommands) {
      if (command.bots) continue
      const name = this.home.manager.packageOf(command.fiber)
      if (!name) continue
      const list = apps.get(name) ?? []
      if (!list.includes(command.def.name)) list.push(command.def.name)
      apps.set(name, list)
    }
    return apps
  }

  /** Lets the permissions plugin say who is master, admin or user on each bot. */
  usePermissions(provider: PermissionProvider) {
    return this.ctx.effect(() => {
      this.permissionProvider = provider
      return () => {
        if (this.permissionProvider === provider) this.permissionProvider = undefined
      }
    }, 'bots.usePermissions()')
  }

  /** A user's role on a bot; nothing when the permissions plugin is not running. */
  roleOf(botId: string, userId: string) {
    return this.permissionProvider?.roleOf(botId, userId)
  }

  /** Commands registered on one bot: from command providers such as flows, its plugins, and the built-in help. */
  commands(botId: string): CommandEntry[] {
    const record = this.records.find((item) => item.id === botId)
    if (!record) return []
    const entries: CommandEntry[] = []
    for (const provider of this.commandProviders) {
      try {
        entries.push(...provider(botId))
      } catch (error) {
        this.logger.warn('listing commands failed: %s', error)
      }
    }
    entries.push(...(this.runtimes.get(botId)?.bot?.localCommands() ?? []))
    for (const command of this.appCommands) {
      if (!this.answersOn(command, botId)) continue
      entries.push({ ...command.def, botId, source: { kind: 'plugin', id: command.plugin, name: command.plugin } })
    }
    if (record.commands?.help !== false && !entries.some((entry) => commandMatches(entry, HELP_COMMAND.name))) {
      entries.push({ ...HELP_COMMAND, botId, source: { kind: 'builtin', id: 'help', name: 'help' } })
    }
    return entries
  }

  /** Commands of one bot or of every bot, with names that more than one source registers. */
  commandList(botId?: string) {
    if (botId) this.get(botId)
    const entries = (botId ? [botId] : this.records.map((record) => record.id)).flatMap((id) => this.commands(id))
    const conflicts = commandConflicts(entries).map((item) => ({ botId: item.botId, name: item.name, sources: item.entries.map((entry) => entry.source) }))
    return { commands: entries, conflicts }
  }

  /**
   * Runs a command as if a master sent it. With a target it really runs on the bot: in that group,
   * or in the master's private chat, and the replies are sent. Without one it only previews where
   * the message would go (through flows), so nothing is sent.
   */
  async runCommand(input: RunCommandInput, source?: Provenance) {
    const record = this.get(input.bot)
    const prefix = record.commands?.prefixes?.find(Boolean) ?? '/'
    const text = /^\p{L}/u.test(input.command) && !input.command.startsWith(prefix) ? `${prefix}${input.command}` : input.command
    if (!input.target) {
      const flows = this.home.get('flows') as { route(botId: string, input: { text: string; role?: string }): Promise<unknown> } | undefined
      if (!flows) throw new MushinError('unavailable', 'Previewing a command needs the flows plugin; give a target to run it for real')
      return { simulated: true, text, route: await flows.route(record.id, { text, role: 'master' }) }
    }
    const bot = this.bot(record.id)
    if (!bot || this.status(record.id).status !== 'online') throw new MushinError('unavailable', `Bot "${record.name}" is not online`)
    const permissions = this.home.get('permissions') as { get(botId: string): { masters: string[] } } | undefined
    const userId = input.user ?? permissions?.get(record.id).masters[0]
    if (!userId) throw new MushinError('invalid_input', `Bot "${record.name}" has no master; add one with permissions.update or pass user`)
    if (input.target === 'group' && !input.group) throw new MushinError('invalid_input', 'Pass the group id to run a command in a group')
    const channel: ChannelInfo = input.target === 'group' ? { type: 'group', id: input.group! } : { type: 'private', id: userId }
    const replies: MessageRecord[] = []
    const collect = (message: MessageRecord) => {
      if (message.botId === record.id && message.direction === 'out' && message.channel.id === channel.id) replies.push(message)
    }
    const stop = this.home.on('bots/message', collect)
    try {
      await bot.receive({ channel, user: { id: userId }, segments: [{ type: 'text', data: { text } }] }, { source })
    } finally {
      stop()
    }
    return {
      simulated: false,
      text,
      channel,
      user: userId,
      replies: replies.map((reply) => segmentsToText(reply.segments)),
    }
  }

  // ---- plugin runs ----

  /** The installed plugin a context of a bot belongs to: one of the bot's plugins, else an app plugin. */
  private packageIn(botId: string, fiber: Fiber | undefined) {
    if (!fiber) return
    const runtime = this.runtimes.get(botId)
    if (runtime) {
      const owners = new Map<Fiber, string>()
      for (const [name, plugin] of runtime.plugins) owners.set(plugin.ctx.fiber, name)
      for (let current: Fiber | undefined = fiber; current; current = current.parent?.fiber === current ? undefined : current.parent?.fiber) {
        const name = owners.get(current)
        if (name) return name
      }
    }
    return this.home.manager.packageOf(fiber)
  }

  private recordRun(botId: string, report: PluginRunReport, fiber?: Fiber) {
    const run: PluginRun = { id: randomId(8), botId, ...report, plugin: this.packageIn(botId, fiber) ?? report.plugin }
    let buffer = this.runs.get(botId)
    if (!buffer) this.runs.set(botId, buffer = [])
    buffer.push(run)
    if (buffer.length > RUN_BUFFER_SIZE) buffer.splice(0, buffer.length - RUN_BUFFER_SIZE)
    const day = new Date(run.startedAt).toISOString().slice(0, 10)
    this.home.storage.append(`runs/${botId}/${day}`, run).catch(() => {})
    this.home.emit('bots/run', run)
  }

  /**
   * What plugins did with a bot's messages, newest first: each message a plugin replied to, kept from the plugins
   * after it, or failed on. Flow runs are in `flows.history`.
   */
  async pluginRuns(id: string, query: { limit?: number; before?: number; plugin?: string; status?: PluginRun['status'] } = {}) {
    this.get(id)
    let buffer = this.runs.get(id)
    if (!buffer) {
      // Today's runs from the file, with any recorded while it was read.
      const day = new Date().toISOString().slice(0, 10)
      const stored = await this.home.storage.tail<PluginRun>(`runs/${id}/${day}`, RUN_BUFFER_SIZE)
      const current = this.runs.get(id) ?? []
      buffer = [...stored.filter((run) => !current.some((item) => item.id === run.id)), ...current].slice(-RUN_BUFFER_SIZE)
      this.runs.set(id, buffer)
    }
    const limit = query.limit ?? 50
    const matching = buffer.filter((run) => (query.before === undefined || run.startedAt < query.before)
      && (!query.plugin || run.plugin === query.plugin)
      && (!query.status || run.status === query.status))
    return { runs: matching.slice(-limit).reverse(), more: matching.length > limit }
  }

  /** What this plugin knows of what others add: chat commands (app plugins' and bot plugins'), and adapters. */
  private *provided(): Iterable<ProvidedItem> {
    for (const command of this.appCommands) yield { kind: 'command', name: command.def.name, fiber: command.fiber }
    for (const [id, runtime] of this.runtimes) {
      for (const command of runtime.bot?.ownCommandList() ?? []) {
        yield { kind: 'command', name: command.name, package: this.packageIn(id, command.fiber), fiber: command.fiber }
      }
    }
    for (const [id, fiber] of this.adapterFibers) yield { kind: 'adapter', name: id, fiber }
  }

  // ---- logs ----

  /** Finds the bot whose context wrote a log message, by walking up from the writing fiber. */
  private botOf(message: Message) {
    let fiber = message.fiber?.deref()
    while (fiber) {
      const id = this.runtimeFibers.get(fiber)
      if (id) return id
      const parent = fiber.parent?.fiber
      if (!parent || parent === fiber) return
      fiber = parent
    }
  }

  /** True when a log line was written inside a bot; it belongs in that bot's log, not the global one. */
  isBotLog(message: Message) {
    return this.botLogSns.has(message.sn) || !!this.botOf(message)
  }

  private captureLog(message: Message) {
    const botId = this.botOf(message)
    if (!botId) return
    this.botLogSns.add(message.sn)
    // The global log buffer holds 1000 lines; remember a little more than that.
    if (this.botLogSns.size > 2000) this.botLogSns.delete(this.botLogSns.values().next().value!)
    const line: BotLogLine = {
      botId,
      sn: message.sn,
      ts: message.ts,
      type: message.type,
      name: message.name,
      tag: logTag(message.name),
      text: Logger.format(plainExporter, message),
    }
    const handling = usage.current()
    if (handling?.botId === botId) line.message = handling.messageId
    let buffer = this.logs.get(botId)
    if (!buffer) this.logs.set(botId, buffer = [])
    buffer.push(line)
    if (buffer.length > LOG_BUFFER_SIZE) buffer.splice(0, buffer.length - LOG_BUFFER_SIZE)
    this.home.emit('bots/log', line)
    const day = new Date(line.ts).toISOString().slice(0, 10)
    this.home.storage.append(`logs/${botId}/${day}`, line).catch(() => {})
  }

  async logLines(id: string, filter: LogFilter = {}) {
    this.get(id)
    const limit = filter.limit ?? 200
    let lines: BotLogLine[]
    if (filter.since !== undefined || filter.until !== undefined || filter.message) {
      // Older lines are read from the daily files: the days of the time range, or the last three for a message.
      const until = filter.until ?? Date.now()
      const since = filter.since ?? (filter.message ? until - 2 * DAY : until)
      const days: string[] = []
      const first = Date.parse(new Date(Math.max(since, until - 31 * DAY)).toISOString().slice(0, 10))
      for (let at = first; at <= until; at += DAY) days.push(new Date(at).toISOString().slice(0, 10))
      lines = (await Promise.all(days.map((day) => this.home.storage.tail<BotLogLine>(`logs/${id}/${day}`, 100_000)))).flat()
      lines = lines.filter((line) => line.ts >= (filter.since ?? 0) && line.ts <= until).sort(byTime)
    } else {
      let buffer = this.logs.get(id)
      if (!buffer) {
        const day = new Date().toISOString().slice(0, 10)
        buffer = (await this.home.storage.tail<BotLogLine>(`logs/${id}/${day}`, LOG_BUFFER_SIZE)).sort(byTime)
        this.logs.set(id, buffer)
      }
      lines = buffer
    }
    const query = filter.query?.toLowerCase()
    const level = filter.level ? LEVELS.indexOf(filter.level) : -1
    return lines
      // Lines stored before tags existed get one from their logger name.
      .map((line) => (line.tag ? line : { ...line, tag: logTag(line.name) }))
      .filter((line) => (!filter.message || line.message === filter.message)
        && (!query || line.text.toLowerCase().includes(query))
        && (level < 0 || LEVELS.indexOf(line.type) >= level))
      .slice(-limit)
  }

  // ---- messages ----

  /** Messages recorded since Mushin started, for the live conversation. */
  private recent = new WeakSet<MessageRecord>()
  /** What handling each recent message cost, in memory only; see `bots.usage`. */
  private usages = new Map<string, MessageUsage>()

  private usageEntry(botId: string, messageId: string, create = false) {
    const key = `${botId}:${messageId}`
    let entry = this.usages.get(key)
    if (!entry && create) {
      this.usages.set(key, entry = { events: [], replies: [] })
      if (this.usages.size > USAGE_MESSAGES) this.usages.delete(this.usages.keys().next().value!)
    }
    return entry
  }

  /** A message's costs, and for a reply the costs of the message it answered. */
  usage(botId: string, messageId: string) {
    const entry = this.usageEntry(botId, messageId)
    if (!entry) return null
    const cause = entry.cause ? this.usageEntry(botId, entry.cause) : undefined
    return { ...entry, ...(cause ? { causeEvents: cause.events } : {}) }
  }

  private record(partial: Omit<MessageRecord, 'id' | 'type' | 'platforms'>): MessageRecord {
    const record: MessageRecord = {
      ...partial,
      id: randomId(8),
      type: messageType(partial.segments),
      platforms: this.platformsFor(partial.segments),
    }
    let buffer = this.buffers.get(record.botId)
    if (!buffer) this.buffers.set(record.botId, buffer = [])
    buffer.push(record)
    if (buffer.length > BUFFER_SIZE) buffer.splice(0, buffer.length - BUFFER_SIZE)
    const day = new Date(record.timestamp).toISOString().slice(0, 10)
    this.home.storage.append(`messages/${record.botId}/${day}`, record).catch((error) => {
      this.logger.warn('failed to write message log: %s', error)
    })
    this.recent.add(record)
    this.archive?.add(record)
    this.home.emit('bots/message', record)
    return record
  }

  /**
   * Recent messages of a bot, oldest first. With the database plugin, a channel's history and
   * older pages (`before`) come from the database; otherwise from today's log and memory.
   */
  async messages(id: string, options: { limit?: number; channel?: string; before?: number; sinceStart?: boolean } = {}) {
    this.get(id)
    const limit = options.limit ?? 100
    if (options.sinceStart) {
      const list = (this.buffers.get(id) ?? []).filter((record) => this.recent.has(record) && (!options.channel || record.channel.id === options.channel))
      return list.slice(-limit)
    }
    const archive = this.archive?.ready ? this.archive : undefined
    if (archive && (options.channel || options.before)) return archive.query(id, { ...options, limit })
    let buffer = this.buffers.get(id)
    if (!buffer) {
      const day = new Date().toISOString().slice(0, 10)
      buffer = archive
        ? await archive.query(id, { limit: BUFFER_SIZE })
        : await this.home.storage.tail<MessageRecord>(`messages/${id}/${day}`, BUFFER_SIZE)
      // Messages recorded while loading are already in the buffer that `record` made.
      const current = this.buffers.get(id)
      if (current) buffer = [...buffer.filter((item) => !current.some((record) => record.id === item.id)), ...current].slice(-BUFFER_SIZE)
      this.buffers.set(id, buffer)
    }
    if (options.before) buffer = buffer.filter((record) => record.timestamp < options.before!)
    const list = options.channel ? buffer.filter((record) => record.channel.id === options.channel) : buffer
    return list.slice(-limit)
  }

  /** Channels seen recently, newest first, for the live view's channel list. */
  async channels(id: string, options: { sinceStart?: boolean } = {}) {
    const seen = new Map<string, ChannelInfo & { avatar?: string; lastAt: number; lastText: string }>()
    for (const record of await this.messages(id, { limit: BUFFER_SIZE, sinceStart: options.sinceStart })) {
      const key = `${record.channel.type}:${record.channel.id}`
      const text = record.segments.map((s) => (s.type === 'text' ? s.data.text : `[${s.type}]`)).join('')
      const previous = seen.get(key)
      const avatar = record.channel.type === 'private' && record.direction === 'in' ? record.user.avatar : undefined
      seen.set(key, { ...record.channel, name: record.channel.name ?? previous?.name, avatar: avatar ?? previous?.avatar, lastAt: record.timestamp, lastText: text.slice(0, 80) })
    }
    return [...seen.values()].sort((a, b) => b.lastAt - a.lastAt)
  }

  /** How a command reads a message; see the `bots.tryCommand` action. */
  tryCommand(input: { name: string; aliases?: string[]; prefixes?: string[]; args: CommandArg[]; text: string; bot?: string }) {
    const own = input.prefixes?.filter(Boolean) ?? []
    const record = input.bot ? this.records.find((item) => item.id === input.bot) : undefined
    const prefixes = own.length ? own : record?.commands?.prefixes?.filter(Boolean).length ? record.commands.prefixes!.filter(Boolean) : DEFAULT_PREFIXES
    const def = { name: input.name, args: input.args, prefixes }
    const usage = commandUsage(def)
    const parsed = splitCommand(input.text, prefixes)
    if (!parsed) return { matched: false as const, reason: 'prefix' as const, prefixes, usage }
    if (!commandMatches({ name: input.name, aliases: input.aliases }, parsed.name)) return { matched: false as const, reason: 'name' as const, prefixes, usage }
    return { matched: true as const, prefix: parsed.prefix, rest: parsed.rest, usage, ...parseArgs(input.args, parsed.rest) }
  }

  /**
   * People or groups the bots have seen recently, newest first, as `{ value, label, group }`
   * choices: the label is `name (id)`, the group the bot's name. For lists such as a permission
   * node's allow and block lists.
   */
  async seen(kind: 'user' | 'group') {
    const found = new Map<string, { value: string; label: string; group: string; at: number }>()
    for (const record of this.records) {
      for (const message of await this.messages(record.id, { limit: BUFFER_SIZE }).catch(() => [])) {
        const id = kind === 'user' ? (message.direction === 'in' ? message.user.id : '') : message.channel.type === 'group' ? message.channel.id : ''
        if (!id || isSandbox(message.channel)) continue
        const name = kind === 'user' ? message.user.name : message.channel.name
        const previous = found.get(id)
        const label = name || (previous?.label.endsWith(`(${id})`) ? previous.label : '')
        found.set(id, { value: id, label: label && !label.endsWith(`(${id})`) ? `${label} (${id})` : label || id, group: record.name, at: message.timestamp })
      }
    }
    return [...found.values()].sort((a, b) => b.at - a.at).map(({ at: _, ...choice }) => choice)
  }

  /** The account's friends and groups, from the platform; empty when the bot is offline or the adapter cannot tell. */
  async contacts(id: string) {
    const bot = this.bot(id)
    if (!bot || bot.status !== 'online') return []
    return bot.contacts()
  }

  /** The sandbox's test user writes to the bot; see `Bot.sandbox`. */
  sandbox(id: string, text: string) {
    const bot = this.bot(id)
    if (!bot) throw new MushinError('unavailable', 'The bot is not running')
    bot.sandbox(text)
    return { ok: true }
  }

  async sendManual(id: string, channel: ChannelInfo, text: string) {
    const bot = this.bot(id)
    if (!bot) throw new MushinError('unavailable', 'The bot is not running')
    return bot.deliver(channel, text, { source: { kind: 'manual' } })
  }

  /** A fresh address of a message's image, video or file, from the platform. */
  async media(id: string, segment: Segment, options: { channel?: ChannelInfo; inline?: boolean }) {
    const bot = this.bot(id)
    if (!bot) throw new MushinError('unavailable', 'The bot is not running')
    const media = await bot.media(segment, options)
    if (!media) throw new MushinError('not_found', 'The platform no longer has this file')
    return media
  }

  /** The messages of a forwarded chat history, from the platform. */
  async forwarded(id: string, forward: string) {
    const bot = this.bot(id)
    if (!bot) throw new MushinError('unavailable', 'The bot is not running')
    return { messages: await bot.forward(forward) }
  }

  // ---- actions ----

  private *defineActions() {
    const actions = this.home.actions

    yield actions.define({
      name: 'bots.adapters',
      description: 'List loaded adapter types (e.g. "onebot") with their config JSON Schemas.',
      risk: 'read',
      input: z.object({}),
      handler: () => this.adapters(),
    })

    yield actions.define({
      name: 'bots.list',
      description: 'List bots with their connection status, adapter and enabled plugins. Secrets are masked.',
      risk: 'read',
      input: z.object({}),
      handler: () => this.list(),
    })

    yield actions.define({
      name: 'bots.get',
      description: 'Get one bot with its status.',
      risk: 'read',
      input: idInput,
      handler: ({ id }) => this.describe(this.get(id)),
    })

    yield actions.define({
      name: 'bots.create',
      description: 'Create a bot and start it. Pick the adapter type and its config from bots.adapters. With enabled false the bot is saved stopped, and its adapter config may still be incomplete. Returns the bot with its id.',
      risk: 'write',
      input: z.object({
        name: z.string().min(1),
        adapter: adapterInput,
        plugins: z.array(z.object({ package: z.string(), config: z.record(z.string(), z.any()).optional() })).optional()
          .describe('Bot plugins to enable right away, e.g. @mushinjs/bot-plugin-llm-chat'),
        enabled: z.boolean().optional(),
        provider: z.string().optional().describe('Default provider or model profile id for this bot\'s LLM plugins'),
        commands: commandSettingsInput.optional(),
      }),
      handler: (input) => this.create(input),
    })

    yield actions.define({
      name: 'bots.update',
      description: 'Rename a bot, change its adapter connection, default provider or command settings. Restarts the bot if it is enabled and its connection or provider changes.',
      risk: 'write',
      input: idInput.extend({
        name: z.string().min(1).optional(),
        adapter: adapterInput.optional(),
        provider: z.string().nullable().optional(),
        commands: commandSettingsInput.optional().describe('Command prefixes and the built-in /help; changing only these does not restart the bot'),
      }),
      handler: ({ id, ...patch }) => this.update(id, patch),
    })

    yield actions.define({
      name: 'commands.list',
      description: 'List the commands (such as /help, /checkin) each bot answers, with where each comes from: a flow\'s command node, a bot plugin or the built-in help. Also lists names that two sources register on the same bot.',
      risk: 'read',
      input: z.object({ bot: z.string().optional().describe('Bot id from bots.list; all bots when omitted') }),
      handler: ({ bot }) => this.commandList(bot),
    })

    yield actions.define({
      name: 'bots.commands.run',
      description: 'Run a bot command such as /checkin as the bot\'s master. With target "group" (and the group id) or "master" (the master\'s private chat) it runs for real and the bot sends its replies there; without a target it only previews which flow or plugin would answer, and sends nothing.',
      risk: 'write',
      input: z.object({
        bot: z.string().describe('Bot id from bots.list'),
        command: z.string().min(1).describe('The command with its arguments, e.g. "/checkin" or "/score 85"'),
        target: z.enum(['master', 'group']).optional().describe('Where to run it for real; omit to only preview'),
        group: z.string().optional().describe('Group id, with target "group"'),
        user: z.string().optional().describe('Run as this user id instead of the first master'),
      }),
      handler: (input, caller) => this.runCommand(input, caller.kind === 'fairy' && caller.session ? { kind: 'fairy', session: caller.session } : undefined),
    })

    yield actions.define({
      name: 'bots.delete',
      description: 'Delete a bot and its settings. Message logs on disk are kept.',
      risk: 'dangerous',
      input: idInput,
      handler: ({ id }) => this.remove(id),
    })

    yield actions.define({
      name: 'bots.start',
      description: 'Enable and start (or restart) a bot.',
      risk: 'write',
      input: idInput,
      handler: ({ id }) => this.setEnabled(id, true),
    })

    yield actions.define({
      name: 'bots.stop',
      description: 'Stop and disable a bot.',
      risk: 'write',
      input: idInput,
      handler: ({ id }) => this.setEnabled(id, false),
    })

    yield actions.define({
      name: 'bots.plugins.list',
      description: 'List the plugins a bot can turn on, with whether each is on for this bot: every installed bot plugin (kind bot, with its config and status), then each app plugin that adds chat commands (kind app, with its commands). projectOff means it is turned off for the whole project, so it does not run even where it is on.',
      risk: 'read',
      input: idInput,
      handler: ({ id }, caller) => this.plugins(id, caller.kind === 'mcp'),
    })

    yield actions.define({
      name: 'bots.plugins.enable',
      description: 'Turn a plugin on for one bot: a bot plugin, optionally with config, or an app plugin\'s chat commands (an app plugin\'s commands answer only on the bots it is turned on for).',
      risk: 'write',
      input: pluginInput.extend({ config: z.record(z.string(), z.any()).optional() }),
      handler: ({ id, package: name, config }) => this.enablePlugin(id, name, config),
    })

    yield actions.define({
      name: 'bots.plugins.disable',
      description: 'Turn a bot plugin, or an app plugin\'s chat commands, off for one bot. A bot plugin\'s config is kept.',
      risk: 'write',
      input: pluginInput,
      handler: ({ id, package: name }) => this.disablePlugin(id, name),
    })

    yield actions.define({
      name: 'bots.plugins.configure',
      description: 'Replace a bot plugin\'s config on one bot and reload it.',
      risk: 'write',
      input: pluginInput.extend({ config: z.record(z.string(), z.any()) }),
      handler: ({ id, package: name, config }) => this.configurePlugin(id, name, config),
    })

    yield actions.define({
      name: 'bots.plugins.project',
      description: 'The chat plugins across the project: each bot plugin with its project switch (off, it runs on no bot), and each app plugin that adds chat commands. Lists the bots that have each one on.',
      risk: 'read',
      input: z.object({}),
      handler: () => this.projectPlugins(),
    })

    yield actions.define({
      name: 'bots.plugins.setProject',
      description: 'Turn a bot plugin on or off for the whole project. Off, it runs on no bot; each bot keeps its own switch and settings. App plugins are turned on and off with plugins.enable and plugins.disable.',
      risk: 'write',
      input: z.object({ package: z.string().describe('Bot plugin package name'), enabled: z.boolean() }),
      handler: ({ package: name, enabled }) => this.setProjectPlugin(name, enabled),
    })

    yield actions.define({
      name: 'bots.runs',
      description: 'What plugins did with a bot\'s messages, newest first: each message a bot plugin or an app plugin\'s command replied to (replies), kept from the plugins after it (kept), or failed on (status error, with the error). Flow runs are in flows.history. The message field is the record id, for bots.logs and bots.usage.',
      risk: 'read',
      input: idInput.extend({
        limit: z.number().int().min(1).max(RUN_BUFFER_SIZE).optional(),
        before: z.number().optional().describe('Only runs started before this time (ms since 1970), to page back'),
        plugin: z.string().optional().describe('Only this plugin\'s runs: its package name'),
        status: z.enum(['ok', 'error']).optional(),
      }),
      handler: ({ id, ...query }) => this.pluginRuns(id, query),
    })

    yield actions.define({
      name: 'bots.messages',
      description: 'Recent messages of a bot, oldest first, with type, supported platforms and source. Without a channel or `before`, the last 500 the bot saw.',
      risk: 'read',
      input: idInput.extend({
        limit: z.number().int().min(1).max(BUFFER_SIZE).optional(),
        channel: z.string().optional().describe('Group or user id to filter by'),
        before: z.number().optional().describe('Only messages sent before this time (ms since 1970), to page back through older messages; with the database plugin the history goes back to the first message'),
        sinceStart: z.boolean().optional().describe('Only messages received or sent since Mushin started'),
      }),
      handler: ({ id, ...options }) => this.messages(id, options),
    })

    yield actions.define({
      name: 'bots.media',
      description: 'Fetch an image, video, voice or file from a message again, since the address in the message can expire. Returns { url, name?, size? }; with inline, an image comes back as a data URL.',
      risk: 'read',
      input: idInput.extend({
        segment: z.object({ type: z.string(), data: z.record(z.string(), z.any()) }).describe('The segment from the message record'),
        channel: z.object({ type: z.enum(['group', 'private']), id: z.string() }).optional().describe('Where the message was sent; group files need it'),
        inline: z.boolean().optional().describe('Return the bytes as a data URL, for showing an image'),
      }),
      handler: ({ id, segment, channel, inline }) => this.media(id, segment, { channel, inline }),
    })

    yield actions.define({
      name: 'bots.forward',
      description: 'The messages of a forwarded chat history (a forward segment\'s id), oldest first, each with its sender, time and segments.',
      risk: 'read',
      input: idInput.extend({ forward: z.string().min(1).describe('The id in the forward segment') }),
      handler: ({ id, forward }) => this.forwarded(id, forward),
    })

    yield actions.define({
      name: 'bots.logs',
      description: 'Log lines of one bot, oldest first: connection events, adapter errors, plugin warnings, flow lines, and why LLM chat skipped messages. Each line written while handling a message carries its record id (message). Narrow with message (a record id from bots.messages), since and until, query and level. Read this first when a bot misbehaves.',
      risk: 'read',
      input: idInput.extend({
        limit: z.number().int().min(1).max(LOG_BUFFER_SIZE).optional(),
        message: z.string().optional().describe('Only lines written while handling this message: its record id, from bots.messages'),
        since: timeInput.optional().describe('From this time: an ISO date-time or ms since the epoch'),
        until: timeInput.optional().describe('Up to this time: an ISO date-time or ms since the epoch'),
        query: z.string().optional().describe('Only lines containing this text, ignoring case'),
        level: z.enum(['debug', 'info', 'warn', 'error']).optional().describe('Only lines at this level or above'),
      }),
      handler: ({ id, ...filter }) => this.logLines(id, filter),
    })

    yield actions.define({
      name: 'bots.channels',
      description: 'Channels (groups and private chats) a bot has seen recently.',
      risk: 'read',
      input: idInput.extend({ sinceStart: z.boolean().optional().describe('Only channels with messages since Mushin started') }),
      handler: ({ id, sinceStart }) => this.channels(id, { sinceStart }),
    })

    yield actions.define({
      name: 'bots.tryCommand',
      description: 'Check how a message would be read by a command (name, prefixes, arguments) without running anything: whether it matches and the value of each argument, or what is wrong.',
      risk: 'read',
      input: z.object({
        name: z.string(),
        aliases: z.array(z.string()).optional(),
        prefixes: z.array(z.string()).optional().describe('The command\'s own prefixes; empty uses the bot\'s'),
        args: z.array(z.object({
          name: z.string(),
          type: z.enum(['text', 'number', 'boolean', 'user', 'choice']),
          optional: z.boolean().optional(),
          rest: z.boolean().optional(),
          default: z.union([z.string(), z.number(), z.boolean()]).optional(),
          choices: z.array(z.string()).optional(),
        })).default([]),
        text: z.string(),
        bot: z.string().optional().describe('Bot whose prefixes apply when the command has none of its own'),
      }),
      handler: (input) => this.tryCommand(input),
    })

    yield actions.define({
      name: 'bots.userChoices',
      description: 'People the bots have seen recently, as { value: user id, label, group: bot } choices.',
      risk: 'read',
      input: z.object({}),
      handler: () => this.seen('user'),
    })

    yield actions.define({
      name: 'bots.groupChoices',
      description: 'Groups the bots have seen recently, as { value: group id, label, group: bot } choices.',
      risk: 'read',
      input: z.object({}),
      handler: () => this.seen('group'),
    })

    yield actions.define({
      name: 'bots.usage',
      description: 'What one recent message cost, kept in memory since Mushin started: model requests made while handling it (kind chat, vision, decision, embed or a plugin\'s own, with plugin, model, tokens and time), its size in bytes, and for a sent message how long sending took and which message it answered.',
      risk: 'read',
      input: idInput.extend({ message: z.string().describe('Message record id from bots.messages') }),
      handler: ({ id, message }) => this.usage(id, message),
    })

    yield actions.define({
      name: 'bots.contacts',
      description: 'The friends and groups of a bot\'s account, from the platform (OneBot: get_friend_list and get_group_list). Empty when the bot is offline.',
      risk: 'read',
      input: idInput,
      handler: ({ id }) => this.contacts(id),
    })

    yield actions.define({
      name: 'bots.sandbox',
      description: 'Write to a bot as the test user of its sandbox conversation: a private chat that only exists in Mushin. The bot answers through its flows and plugins; nothing reaches the platform. Start with "@" to mention the bot.',
      risk: 'write',
      input: idInput.extend({ text: z.string().min(1) }),
      handler: ({ id, text }) => this.sandbox(id, text),
    })

    yield actions.define({
      name: 'bots.send',
      description: 'Send a text message from a bot to a group or private chat.',
      risk: 'write',
      input: idInput.extend({
        channel: z.object({ type: z.enum(['group', 'private']), id: z.string() }),
        text: z.string().min(1),
      }),
      handler: ({ id, channel, text }) => this.sendManual(id, channel, text),
    })
  }
}
