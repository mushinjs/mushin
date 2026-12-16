import { isDeepStrictEqual } from 'node:util'
import { Context, envReference, isMasked, mask, MushinError, randomId, Service, toJsonSchema, usage, z } from '@mushinjs/core'
import type {} from '@mushinjs/plugin-storage'
import { classifyProviderError, normalizeAccessScope, SUBSCRIPTION_HARD_STOP_CODES } from './errors'
import { ProviderError } from './types'
import type {
  BillingMode, LlmCallerContext, ProviderAccessScope,
  ChatRequest, DecisionQuestion, LlmChatOptions, LlmMessage, LlmDecideOptions, LlmDecideResult, LlmEmbedOptions, LlmEmbedResult, LlmResult, ModelProfile,
  ProviderCapability, ProviderClient, ProviderRecord, ProviderTest, ProviderType, StreamEvent,
} from './types'

export * from './types'
export * from './errors'

declare module '@mushinjs/core' {
  interface Context {
    llm: LlmService
  }

  interface Events {
    'providers/changed'(): void
    'llm/called'(call: LlmCall): void
  }
}

/** One finished model request, for usage statistics. */
export interface LlmCall {
  provider: string
  providerName: string
  model: string
  ok: boolean
  inputTokens?: number
  outputTokens?: number
  latencyMs: number
}

const STORAGE_KEY = 'providers'

/** A chat request that shows the model an image is counted as reading it. */
function chatKind(request: { messages: LlmMessage[] }) {
  return request.messages.some((message) => message.role === 'user' && Array.isArray(message.content) && message.content.some((part) => part.type === 'image')) ? 'vision' : 'chat'
}

/** Most texts sent in one embedding request. */
export const EMBED_BATCH = 64

interface StoredProviders {
  providers: ProviderRecord[]
  profiles?: ModelProfile[]
}

/** A provider and model to send a request to; a profile resolves to several, tried in order. */
interface Target {
  record: ProviderRecord
  model: string
}

/** Keep the policy of the original request even if its provider is edited in flight. */
interface BillingPolicy {
  billingMode: BillingMode
  accessScope: ProviderAccessScope
}

const providerInput = z.object({
  name: z.string().min(1).describe('Display name, such as "DeepSeek"'),
  type: z.string().describe('Provider type id from providers.types, such as "openai" or "anthropic"'),
  config: z.record(z.string(), z.any()).describe('Config matching the type\'s schema from providers.types'),
  models: z.array(z.string()).optional().describe('Models offered by this provider'),
  defaultModel: z.string().optional().describe('Model used when a request names none; any name the provider accepts, listed or not. Empty clears it'),
  isDefault: z.boolean().optional().describe('Make this the default provider'),
  accessScope: z.object({
    allowAsGlobalDefault: z.boolean(),
    allowCrossBillingFallback: z.boolean(),
    allowFairy: z.boolean(),
    allowedBotIds: z.array(z.string()),
    allowedUserIds: z.array(z.string()),
  }).partial().optional(),
})

const profileInput = z.object({
  name: z.string().trim().min(1).describe('Display name, such as "Chat with fallbacks"'),
  models: z.array(z.object({
    provider: z.string().describe('Provider id from providers.list'),
    model: z.string().trim().min(1).describe('Model name; any name the provider accepts, listed or not'),
  })).min(1).describe('The first model answers; each later one is tried when the one before it fails'),
})

const decisionText = z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown()), z.null()])

const questionInput = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('noul'),
    instructions: decisionText.optional(),
    criteria: z.object({ true: decisionText.optional(), false: decisionText.optional() }).optional().describe('What true and false mean'),
  }),
  z.object({
    type: z.literal('choice'),
    instructions: decisionText.optional(),
    criteria: z.record(z.string(), decisionText)
      .refine((value) => { const count = Object.keys(value).length; return count >= 1 && count <= 255 }, 'Give 1 to 255 options')
      .describe('Option name to description (1 to 255 options; null to go by the name alone)'),
  }),
  z.object({
    type: z.literal('score'),
    instructions: decisionText.optional(),
    criteria: z.array(decisionText).min(1).max(10).describe('1 to 10 ordered levels; the index is the score'),
  }),
  z.object({ type: z.literal('box'), instructions: decisionText.optional() }),
]) satisfies z.ZodType<DecisionQuestion>

const decideInput = z.object({
  provider: z.string().optional().describe('Provider id of a decision provider; the default decision provider when omitted'),
  model: z.string().optional().describe('Model name; the provider default model when omitted'),
  state: z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())]).describe('What to decide about: text or any JSON value'),
  questions: z.record(z.string(), questionInput).describe('Questions by name; each answer comes back under the same name'),
  assets: z.record(z.string(), z.object({
    type: z.literal('image'),
    format: z.enum(['png', 'jpg', 'jpeg']),
    data: z.string().describe('Base64 image data'),
  })).optional().describe('Images the state refers to by placeholder name'),
})

/** The question a decision-only provider answers in its connection test. */
const TEST_DECISION = {
  state: 'The sky on a clear day is blue.',
  questions: { ok: { type: 'noul', instructions: 'Is the statement true?' } },
} satisfies Omit<LlmDecideOptions, 'provider' | 'model'>

/**
 * Owns provider records and exposes one `chat` entry point.
 * Provider types (OpenAI-compatible, Anthropic, ...) are registered by other plugins.
 */
/**
 * Names of models that do not answer chat requests with tools, or that a service keeps only as an alias for its
 * own app: embeddings, speech, images, moderation, completion-only models, `…-chat-latest` and the like.
 */
const NOT_FOR_CHAT = /embed|rerank|tts|whisper|transcri|speech|audio|realtime|dall-e|image|sora|moderation|omni-moderation|search|instruct|babbage|davinci|computer-use|chat-latest|^chatgpt-|codex|deep-research|ocr/i

/** A model list with the models that look usable for chat first, each part in its own order; the default is the first. */
export function chatModelsFirst(models: string[]) {
  return [...models.filter((model) => !NOT_FOR_CHAT.test(model)), ...models.filter((model) => NOT_FOR_CHAT.test(model))]
}

export class LlmService extends Service {
  static inject = ['storage', 'actions']

  private home: Context
  private typeStore = new Map<string, ProviderType>()
  private records: ProviderRecord[] = []
  private profileRecords: ModelProfile[] = []
  private clients = new Map<string, { key: string; client: ProviderClient }>()

  constructor(ctx: Context) {
    super(ctx, 'llm')
    this.home = ctx
  }

  /** Provider lifecycle lines, tagged `provider` in the dashboard. Never includes config values. */
  private get logger() {
    return this.home.logger('provider')
  }

  async *[Service.init]() {
    const stored = await this.home.storage.get<StoredProviders>(STORAGE_KEY)
    this.records = stored?.providers ?? []
    this.profileRecords = stored?.profiles ?? []
    let changed = false
    for (const record of this.records) {
      if (this.normalizeRecord(record)) changed = true
    }
    if (changed) await this.save()
    this.logger.info('loaded %d provider(s)', this.records.length)
    yield* this.defineActions()
  }

  /** Registers a provider type. It is removed when the calling plugin unloads. */
  defineType<C>(type: ProviderType<C>) {
    const ctx = this.ctx
    return ctx.effect(() => {
      if (this.typeStore.has(type.id)) throw new Error(`provider type "${type.id}" is already defined`)
      this.typeStore.set(type.id, type)
      this.logger.info('provider type %s is available', type.id)
      this.refreshRecords(type).catch((error) => this.logger.warn('could not refresh %s providers: %s', type.id, error))
      ctx.emit('providers/changed')
      return () => {
        this.typeStore.delete(type.id)
        this.logger.info('provider type %s was removed', type.id)
        for (const record of this.records) {
          if (record.type === type.id) this.clients.delete(record.id)
        }
        ctx.emit('providers/changed')
      }
    }, `llm.defineType(${type.id})`)
  }

  types() {
    return [...this.typeStore.values()].map((type) => ({
      id: type.id,
      billingMode: typeof type.billingMode === 'function' ? 'dynamic' as const : (type.billingMode ?? 'api'),
      displayName: type.displayName,
      configSchema: toJsonSchema(type.config),
      secrets: type.secrets ?? [],
      presets: type.presets ?? [],
      capabilities: type.capabilities ?? ['chat'],
    }))
  }

  list() {
    return this.records.map((record) => this.redact(record))
  }

  get(id: string) {
    const record = this.records.find((item) => item.id === id)
    if (!record) throw new MushinError('not_found', `No provider with id "${id}"`)
    return record
  }

  /** What a saved provider can do. A record whose type is not loaded counts as a chat provider. */
  capabilities(record: ProviderRecord): ProviderCapability[] {
    return this.typeStore.get(record.type)?.capabilities ?? ['chat']
  }

  supports(record: ProviderRecord, capability: ProviderCapability) {
    return this.capabilities(record).includes(capability)
  }

  private configuredMode(type: ProviderType, config: ProviderRecord['config']): BillingMode {
    return typeof type.billingMode === 'function' ? type.billingMode(this.liveConfig(type, config)) : (type.billingMode ?? 'api')
  }

  billingMode(recordOrId: ProviderRecord | string): BillingMode {
    const record = typeof recordOrId === 'string' ? this.get(recordOrId) : recordOrId
    const type = this.typeStore.get(record.type)
    return type ? this.configuredMode(type, record.config) : (record.billingMode ?? 'api')
  }

  private billingPolicy(record: ProviderRecord): BillingPolicy {
    const billingMode = this.billingMode(record)
    return { billingMode, accessScope: normalizeAccessScope(billingMode, record.accessScope) }
  }

  accessScope(recordOrId: ProviderRecord | string): ProviderAccessScope {
    return this.billingPolicy(typeof recordOrId === 'string' ? this.get(recordOrId) : recordOrId).accessScope
  }

  canBeGlobalDefault(record: ProviderRecord): boolean {
    const { billingMode, accessScope } = this.billingPolicy(record)
    return billingMode !== 'subscription' && accessScope.allowAsGlobalDefault
  }

  private primaryProvider(id?: string) {
    if (!id) return this.defaultProvider('chat')
    const profile = this.profileRecords.find((item) => item.id === id)
    if (!profile) return this.records.find((record) => record.id === id)
    for (const model of profile.models) {
      const record = this.records.find((item) => item.id === model.provider)
      if (record) return record
    }
  }

  resolveBillingMode(providerOrProfileId?: string): BillingMode | undefined {
    const record = this.primaryProvider(providerOrProfileId)
    return record && this.billingMode(record)
  }

  isSubscriptionOnly(providerOrProfileId?: string): boolean {
    const record = this.primaryProvider(providerOrProfileId)
    if (!record) return false
    const { billingMode, accessScope } = this.billingPolicy(record)
    return billingMode === 'subscription' && !accessScope.allowCrossBillingFallback
  }

  /** The default provider that can do `capability`, or the first such one if none is marked default. */
  defaultProvider(capability: ProviderCapability = 'chat') {
    const able = this.records.filter((record) => this.supports(record, capability) && this.canBeGlobalDefault(record))
    return able.find((record) => record.isDefault) ?? able[0]
  }

  /** True when at least one chat provider has passed its connection test. */
  isReady() {
    return this.records.some((record) => record.lastTest?.ok && this.supports(record, 'chat'))
  }

  /** Repair persisted policy even when the provider plugin has not loaded yet. */
  private normalizeRecord(record: ProviderRecord) {
    const mode = this.billingMode(record)
    const scope = this.updatedScope(mode, {}, record)
    let changed = record.billingMode !== mode || !isDeepStrictEqual(record.accessScope, scope)
    record.billingMode = mode
    record.accessScope = scope
    if (!this.canBeGlobalDefault(record) && record.isDefault !== false) {
      record.isDefault = false
      changed = true
    }
    return changed
  }

  /** Refresh all billing markers before yielding to secret migration or plugin unload. */
  private async refreshRecords(type: ProviderType) {
    const records = this.records.filter((record) => record.type === type.id)
    let changed = false
    for (const record of records) {
      if (this.normalizeRecord(record)) changed = true
    }
    let moved = 0
    for (const record of records) {
      const result = await this.secureConfig(type, record, record.config)
      record.config = result.config
      moved += result.moved.length
    }
    if (changed || moved) await this.save()
    if (moved) this.logger.info('moved %d %s provider key(s) to .env', moved, type.id)
  }

  /** Puts the secrets of a provider's config into .env and returns the config with `${NAME}` references. */
  private secureConfig(type: ProviderType, record: Pick<ProviderRecord, 'id' | 'name'> & { config?: Record<string, any> }, config: Record<string, any>) {
    const owner = /[A-Za-z0-9]/.test(record.name) ? record.name : `provider_${record.id}`
    return this.home.storage.secrets.moveIn(config, { keys: type.secrets ?? [], name: [owner], previous: record.config })
  }

  /** The config a provider client gets: references replaced by the values in .env. */
  private liveConfig(type: ProviderType, config: Record<string, any>) {
    return this.home.storage.secrets.resolveAll(config, type.secrets ?? [])
  }

  private redact(record: ProviderRecord) {
    const secrets = this.typeStore.get(record.type)?.secrets ?? []
    const config = { ...record.config }
    for (const key of secrets) {
      // A `${NAME}` reference is not a secret: it shows where the key is.
      if (typeof config[key] === 'string' && envReference(config[key]) === undefined) config[key] = mask(config[key])
    }
    return {
      ...record, config, typeAvailable: this.typeStore.has(record.type), capabilities: this.capabilities(record),
      ...this.billingPolicy(record),
      isDefault: this.canBeGlobalDefault(record) && Boolean(record.isDefault),
    }
  }

  private requireType(id: string) {
    const type = this.typeStore.get(id)
    if (!type) {
      const known = [...this.typeStore.keys()].join(', ') || 'none'
      throw new MushinError('invalid_input', `Unknown provider type "${id}". Available types: ${known}`)
    }
    return type
  }

  private validateConfig(type: ProviderType, config: unknown) {
    const result = type.config.safeParse(config)
    if (!result.success) throw new MushinError('invalid_input', z.prettifyError(result.error), result.error.issues)
    return result.data as Record<string, any>
  }

  private async save() {
    await this.home.storage.set(STORAGE_KEY, { providers: this.records, profiles: this.profileRecords } satisfies StoredProviders)
    this.home.emit('providers/changed')
  }

  private updatedScope(mode: BillingMode, input: Partial<z.infer<typeof providerInput>>, previous?: ProviderRecord) {
    if (mode === 'subscription' && (input.isDefault || input.accessScope?.allowAsGlobalDefault)) {
      throw new MushinError('invalid_input', 'A subscription provider cannot be the global default')
    }
    // Never inherit an API provider's permissive fallback default when switching to a subscription.
    const scope = normalizeAccessScope(mode, {
      ...previous?.accessScope,
      ...(mode === 'subscription' && previous?.billingMode !== mode ? { allowCrossBillingFallback: false } : {}),
      ...input.accessScope,
    })
    if (input.isDefault && !scope.allowAsGlobalDefault) throw new MushinError('invalid_input', 'This provider cannot be the global default')
    return scope
  }

  async create(input: z.infer<typeof providerInput>) {
    const type = this.requireType(input.type)
    const config = this.validateConfig(type, input.config)
    const billingMode = this.configuredMode(type, config)
    const accessScope = this.updatedScope(billingMode, input)
    const id = randomId()
    const record: ProviderRecord = {
      id,
      name: input.name,
      type: input.type,
      config: (await this.secureConfig(type, { id, name: input.name }, config)).config,
      billingMode,
      accessScope,
      isDefault: false,
      models: input.models ?? [],
      defaultModel: input.defaultModel || (type.preserveModelOrder ? input.models?.[0] : chatModelsFirst(input.models ?? [])[0]),
      createdAt: Date.now(),
    }
    // The first chat provider becomes the default; a decision-only one never takes it on its own.
    const chat = type.capabilities?.includes('chat') ?? true
    if (this.canBeGlobalDefault(record) && (input.isDefault || (chat && !this.defaultProvider('chat')))) this.markDefault(record)
    this.records.push(record)
    await this.save()
    this.logger.info('created provider %s', this.label(record))
    return this.redact(record)
  }

  async update(id: string, patch: Partial<z.infer<typeof providerInput>>) {
    const record = this.get(id)
    const type = this.requireType(patch.type ?? record.type)
    let config = record.config
    if (patch.config) {
      // Masked values come back unchanged from the dashboard; keep the stored secret.
      const merged = { ...patch.config }
      for (const key of type.secrets ?? []) {
        if (isMasked(merged[key])) merged[key] = record.config[key]
      }
      config = this.validateConfig(type, merged)
    }
    const mode = this.configuredMode(type, config)
    const scope = this.updatedScope(mode, patch, record)
    if (patch.config) record.config = (await this.secureConfig(type, { ...record, name: patch.name ?? record.name }, config)).config
    record.billingMode = mode
    record.accessScope = scope
    if (patch.name !== undefined) record.name = patch.name
    if (patch.type !== undefined) record.type = patch.type
    if (patch.models !== undefined) record.models = patch.models
    if (patch.defaultModel !== undefined) record.defaultModel = patch.defaultModel || undefined
    if (!this.canBeGlobalDefault(record)) record.isDefault = false
    else if (patch.isDefault) this.markDefault(record)
    record.lastTest = undefined
    this.clients.delete(id)
    await this.save()
    this.logger.info('updated provider %s', this.label(record))
    return this.redact(record)
  }

  async delete(id: string) {
    const record = this.get(id)
    this.records = this.records.filter((item) => item !== record)
    const next = this.defaultProvider('chat') ?? this.records.find((item) => this.canBeGlobalDefault(item))
    if (record.isDefault && next) this.markDefault(next)
    this.clients.delete(id)
    // Profiles keep their other models; a profile left with none stays so its users see why it fails.
    for (const profile of this.profileRecords) profile.models = profile.models.filter((item) => item.provider !== id)
    await this.save()
    this.logger.info('deleted provider %s', this.label(record))
    return { deleted: id }
  }

  private markDefault(record: ProviderRecord) {
    if (!this.canBeGlobalDefault(record)) throw new MushinError('invalid_input', 'This provider cannot be the global default')
    for (const item of this.records) item.isDefault = false
    record.isDefault = true
  }

  /** Log lines name a provider by its id; the dashboard links it to the provider. */
  private label(record: ProviderRecord) {
    return record.id
  }

  async setDefault(id: string) {
    this.markDefault(this.get(id))
    await this.save()
    this.logger.info('default provider is now %s', this.label(this.get(id)))
    return this.redact(this.get(id))
  }

  profiles() {
    return this.profileRecords
  }

  getProfile(id: string) {
    const profile = this.profileRecords.find((item) => item.id === id)
    if (!profile) throw new MushinError('not_found', `No profile with id "${id}"`)
    return profile
  }

  isProfile(id: string) {
    return this.profileRecords.some((item) => item.id === id)
  }

  private checkProfileModels(models: z.infer<typeof profileInput>['models']) {
    for (const item of models) {
      const record = this.get(item.provider)
      if (!this.supports(record, 'chat')) throw new MushinError('invalid_input', `Provider "${record.name}" does not chat, so it cannot be in a profile`)
    }
    return models.map((item) => ({ provider: item.provider, model: item.model.trim() }))
  }

  async createProfile(input: z.infer<typeof profileInput>) {
    const profile: ModelProfile = { id: randomId(), name: input.name, models: this.checkProfileModels(input.models), createdAt: Date.now() }
    this.profileRecords.push(profile)
    await this.save()
    this.logger.info('created profile %s with %d model(s)', profile.id, profile.models.length)
    return profile
  }

  async updateProfile(id: string, patch: Partial<z.infer<typeof profileInput>>) {
    const profile = this.getProfile(id)
    if (patch.name !== undefined) profile.name = patch.name
    if (patch.models !== undefined) profile.models = this.checkProfileModels(patch.models)
    await this.save()
    this.logger.info('updated profile %s', profile.id)
    return profile
  }

  async deleteProfile(id: string) {
    const profile = this.getProfile(id)
    this.profileRecords = this.profileRecords.filter((item) => item !== profile)
    await this.save()
    this.logger.info('deleted profile %s', profile.id)
    return { deleted: id }
  }

  /** Providers and profiles as `{ value, label }`, for fields that take either. */
  choices() {
    return [
      ...this.records.filter((record) => this.supports(record, 'chat')).map((record) => ({ value: record.id, label: record.name, group: 'providers' })),
      ...this.profileRecords.map((profile) => ({ value: profile.id, label: profile.name, group: 'profiles' })),
    ]
  }

  client(record: ProviderRecord) {
    const type = this.typeStore.get(record.type)
    if (!type) throw new MushinError('unavailable', `Provider type "${record.type}" is not loaded; enable its plugin`)
    const config = this.liveConfig(type, record.config)
    const key = JSON.stringify(config)
    const cached = this.clients.get(record.id)
    if (cached?.key === key) return cached.client
    const client = type.create(config)
    this.logger.debug('created a client for provider %s', this.label(record))
    this.clients.set(record.id, { key, client })
    return client
  }

  private resolve(options: { provider?: string; model?: string }, capability: ProviderCapability = 'chat') {
    const record = options.provider ? this.get(options.provider) : this.defaultProvider(capability)
    if (!record) {
      throw new MushinError('unavailable', capability === 'chat'
        ? 'No LLM provider is configured. Add one in Providers first.'
        : 'No decision provider is configured. Add one in Providers first.')
    }
    if (!this.supports(record, capability)) {
      throw new MushinError('invalid_input', capability === 'chat'
        ? `Provider "${record.name}" only answers decisions; use providers.decide`
        : `Provider "${record.name}" cannot answer decisions`)
    }
    const model = options.model ?? record.defaultModel ?? record.models[0]
    if (!model) throw new MushinError('invalid_input', `Provider "${record.name}" has no model set`)
    return { record, model }
  }

  private assertAccessScope(record: ProviderRecord, policy: BillingPolicy, caller?: LlmCallerContext) {
    const { accessScope: scope, billingMode } = policy
    const fairy = caller?.source === 'fairy'
    const deniedBot = !fairy && scope.allowedBotIds.length > 0 && (!caller?.botId || !scope.allowedBotIds.includes(caller.botId))
    const deniedUser = scope.allowedUserIds.length > 0 && (!caller?.userId || !scope.allowedUserIds.includes(caller.userId))
    const deniedFairy = fairy && !scope.allowFairy
    if (deniedFairy || deniedBot || deniedUser) {
      throw new ProviderError({
        code: 'authorization_required', provider: record.id, billingMode,
        upstreamCode: 'access_scope_denied',
        param: deniedFairy ? 'accessScope.allowFairy' : deniedBot ? 'accessScope.allowedBotIds' : 'accessScope.allowedUserIds',
        message: `Provider "${record.name}" does not allow this caller`,
      })
    }
  }

  /** Where a request goes: one provider and model, or a profile's models in order. */
  private targets(options: { provider?: string; model?: string }): Target[] {
    const profile = options.provider ? this.profileRecords.find((item) => item.id === options.provider) : undefined
    if (!profile) return [this.resolve(options)]
    const targets = profile.models.flatMap((item) => {
      const record = this.records.find((provider) => provider.id === item.provider)
      return record ? [{ record, model: item.model }] : []
    })
    if (!targets.length) throw new MushinError('invalid_input', `Profile "${profile.name}" has no models whose provider still exists`)
    return targets
  }

  /** Rethrows the classified failure unless the next model is an allowed fallback. */
  private fallBack(targets: Target[], index: number, error: unknown, policy: BillingPolicy, signal?: AbortSignal, streamed = false) {
    const { record, model } = targets[index]
    const next = targets[index + 1]
    const { billingMode, accessScope } = policy
    const classified = classifyProviderError(error, { provider: record.id, billingMode })
    if (!next || signal?.aborted || streamed
      || (billingMode === 'subscription' && classified && SUBSCRIPTION_HARD_STOP_CODES.has(classified.code))
      || (!accessScope.allowCrossBillingFallback && billingMode !== this.billingMode(next.record))) {
      throw classified ?? error
    }
    this.logger.warn('falling back from %s (%s) to %s (%s): %s', record.id, model, next.record.id, next.model, error instanceof Error ? error.message : error)
  }

  /** Counts a request against the message being handled, if any; see `usage` in core. */
  private report(kind: string, record: ProviderRecord, model: string, latencyMs: number, used?: { inputTokens?: number; outputTokens?: number }, ok = true) {
    usage.report({
      kind,
      plugin: this.ctx.fiber.name,
      provider: record.name,
      model,
      latencyMs,
      ok,
      ...(used?.inputTokens !== undefined ? { inputTokens: used.inputTokens } : {}),
      ...(used?.outputTokens !== undefined ? { outputTokens: used.outputTokens } : {}),
    })
  }

  private result(record: ProviderRecord, model: string, start: number, response: Awaited<ReturnType<ProviderClient['chat']>>, request: { messages: LlmMessage[] }): LlmResult {
    const latencyMs = Date.now() - start
    const tokens = response.usage ? response.usage.inputTokens + response.usage.outputTokens : undefined
    this.report(chatKind(request), record, model, latencyMs, response.usage)
    this.home.emit('llm/called', {
      provider: record.id,
      providerName: record.name,
      model,
      ok: true,
      inputTokens: response.usage?.inputTokens,
      outputTokens: response.usage?.outputTokens,
      latencyMs,
    })
    return {
      ...response,
      provider: record.id,
      providerName: record.name,
      model,
      latencyMs,
      source: { kind: 'llm', provider: record.name, model, latencyMs, tokens },
    }
  }

  /** Runs one chat completion through the chosen (or default) provider. */
  async chat(options: LlmChatOptions): Promise<LlmResult> {
    const targets = this.targets(options)
    const { caller, ...request } = options
    for (let index = 0; ; index++) {
      const { record, model } = targets[index]
      const policy = this.billingPolicy(record)
      const start = Date.now()
      try {
        this.assertAccessScope(record, policy, caller)
        const response = await this.client(record).chat({ ...request, model })
        return this.result(record, model, start, response, options)
      } catch (error) {
        this.logRequestError(record, model, error, start, chatKind(options))
        this.fallBack(targets, index, error, policy, options.signal)
      }
    }
  }

  /** Streams text and reasoning deltas, then yields the final result. Uses `chat` for clients without streaming. */
  async *stream(options: LlmChatOptions): AsyncGenerator<StreamEvent | { type: 'result'; result: LlmResult }> {
    const targets = this.targets(options)
    const { caller, ...params } = options
    for (let index = 0; ; index++) {
      const { record, model } = targets[index]
      const policy = this.billingPolicy(record)
      const start = Date.now()
      const request: ChatRequest = { ...params, model }
      // Once text has reached the caller, a fallback would repeat it, so only a silent failure falls back.
      let streamed = false
      try {
        this.assertAccessScope(record, policy, caller)
        const client = this.client(record)
        if (!client.stream) {
          const response = await client.chat(request)
          if (response.text) {
            streamed = true
            yield { type: 'delta', text: response.text }
          }
          yield { type: 'result', result: this.result(record, model, start, response, request) }
          return
        }
        for await (const event of client.stream(request)) {
          if (event.type === 'delta' || event.type === 'reasoning') {
            streamed = true
            yield event
          } else if (event.type === 'done') {
            yield { type: 'result', result: this.result(record, model, start, event.response, request) }
          }
        }
        return
      } catch (error) {
        this.logRequestError(record, model, error, start, chatKind(request))
        this.fallBack(targets, index, error, policy, options.signal, streamed)
      }
    }
  }

  /** Whether a provider can embed text, for pickers. */
  canEmbed(id: string) {
    try {
      return !!this.client(this.get(id)).embed
    } catch {
      return false
    }
  }

  /** Only transient failures outside subscriptions may retry a batch once. */
  async embed(options: LlmEmbedOptions): Promise<LlmEmbedResult> {
    const record = options.provider ? this.get(options.provider) : this.defaultProvider('chat')
    if (!record) throw new MushinError('unavailable', 'No LLM provider is configured. Add one in Providers first.')
    const policy = this.billingPolicy(record)
    this.assertAccessScope(record, policy, options.caller)
    const { billingMode } = policy
    const client = this.client(record)
    if (!client.embed) throw new MushinError('unavailable', `Provider "${record.name}" cannot embed text`)
    const vectors: number[][] = []
    let tokens = 0
    const start = Date.now()
    for (let index = 0; index < options.texts.length; index += EMBED_BATCH) {
      const input = options.texts.slice(index, index + EMBED_BATCH)
      let response
      for (let attempt = 0; ; attempt++) {
        try {
          response = await client.embed({ model: options.model, input, signal: options.signal })
          break
        } catch (error) {
          const classified = classifyProviderError(error, { provider: record.id, billingMode })
          if (!attempt && !options.signal?.aborted && billingMode !== 'subscription'
            && classified?.code === 'temporarily_unavailable' && classified.retryable) continue
          this.logRequestError(record, options.model, error, start, 'embed')
          throw classified ?? error
        }
      }
      if (response.vectors.length !== input.length) throw new MushinError('unavailable', `Provider "${record.name}" returned ${response.vectors.length} vectors for ${input.length} texts`)
      vectors.push(...response.vectors)
      tokens += response.usage?.inputTokens ?? 0
    }
    this.home.emit('llm/called', { provider: record.id, providerName: record.name, model: options.model, ok: true, inputTokens: tokens || undefined, latencyMs: Date.now() - start })
    this.report('embed', record, options.model, Date.now() - start, tokens ? { inputTokens: tokens } : undefined)
    return { vectors, provider: record.id, model: options.model, dimension: vectors[0]?.length ?? 0, ...(tokens ? { tokens } : {}) }
  }

  /** Asks a decision provider structured questions about a state. */
  async decide(options: LlmDecideOptions): Promise<LlmDecideResult> {
    const { record, model } = this.resolve(options, 'decision')
    const policy = this.billingPolicy(record)
    this.assertAccessScope(record, policy, options.caller)
    const client = this.client(record)
    if (!client.decide) throw new MushinError('unavailable', `Provider "${record.name}" cannot answer decisions`)
    const start = Date.now()
    let response
    try {
      response = await client.decide({ model, state: options.state, questions: options.questions, assets: options.assets, signal: options.signal })
    } catch (error) {
      this.logRequestError(record, model, error, start, 'decision')
      throw classifyProviderError(error, { provider: record.id, billingMode: policy.billingMode }) ?? error
    }
    const latencyMs = Date.now() - start
    this.report('decision', record, model, latencyMs, response.usage)
    this.home.emit('llm/called', {
      provider: record.id,
      providerName: record.name,
      model,
      ok: true,
      inputTokens: response.usage?.inputTokens,
      outputTokens: response.usage?.outputTokens,
      latencyMs,
    })
    return { ...response, provider: record.id, providerName: record.name, model, latencyMs }
  }

  private logRequestError(record: ProviderRecord, model: string, error: unknown, start: number, kind: string) {
    // A caller that gave up (timeout, user stop) is not the provider's fault.
    if (error instanceof Error && error.name === 'AbortError') return
    this.report(kind, record, model, Date.now() - start, undefined, false)
    this.home.emit('llm/called', { provider: record.id, providerName: record.name, model, ok: false, latencyMs: Date.now() - start })
    this.logger.error('request to %s (%s) failed: %s', this.label(record), model, error instanceof Error ? error.message : error)
  }

  async test(id: string): Promise<ProviderTest> {
    const record = this.get(id)
    const start = Date.now()
    let test: ProviderTest
    try {
      // A decision-only provider answers a small true-or-false question instead of chatting.
      const capability = this.supports(record, 'chat') ? 'chat' : 'decision'
      const { model } = this.resolve({ provider: id }, capability)
      const client = this.client(record)
      const signal = AbortSignal.timeout(60_000)
      if (capability === 'chat') {
        await client.chat({ model, messages: [{ role: 'user', content: 'Reply with OK.' }], maxTokens: 256, signal })
      } else {
        if (!client.decide) throw new MushinError('unavailable', `Provider "${record.name}" cannot answer decisions`)
        const response = await client.decide({ model, ...TEST_DECISION, signal })
        if (response.answers.ok?.type !== 'noul') throw new MushinError('unavailable', 'The provider did not answer the test question')
      }
      test = { ok: true, at: Date.now(), latencyMs: Date.now() - start, model }
    } catch (error) {
      test = { ok: false, at: Date.now(), error: error instanceof Error ? error.message : String(error) }
    }
    record.lastTest = test
    await this.save()
    if (test.ok) this.logger.info('provider %s passed its test in %d ms', this.label(record), test.latencyMs)
    else this.logger.warn('provider %s failed its test: %s', this.label(record), test.error)
    return test
  }

  async models(input: { provider?: string; type?: string; config?: Record<string, any> }) {
    let client: ProviderClient
    let type: ProviderType
    if (input.provider) {
      const record = this.get(input.provider)
      client = this.client(record)
      type = this.requireType(record.type)
    } else if (input.type && input.config) {
      type = this.requireType(input.type)
      client = type.create(this.liveConfig(type, input.config))
    } else {
      throw new MushinError('invalid_input', 'Pass a provider id, or a type with its config')
    }
    if (!client.listModels) throw new MushinError('unavailable', 'This provider type cannot list models')
    const models = await client.listModels(AbortSignal.timeout(15_000))
    return type.preserveModelOrder ? models : chatModelsFirst(models)
  }

  private *defineActions() {
    const actions = this.home.actions
    const idInput = z.object({ id: z.string().describe('Provider id from providers.list') })

    yield actions.define({
      name: 'providers.types',
      description: 'List provider types with their config JSON Schemas and presets (base URLs for DeepSeek, Moonshot, Qwen and others).',
      risk: 'read',
      input: z.object({}),
      handler: () => this.types(),
    })

    yield actions.define({
      name: 'providers.list',
      description: 'List configured LLM providers and model profiles. Secrets are masked. Also reports whether Fairy is ready (a provider passed its test).',
      risk: 'read',
      input: z.object({}),
      handler: () => ({ providers: this.list(), profiles: this.profiles(), ready: this.isReady() }),
    })

    yield actions.define({
      name: 'providers.choices',
      description: 'Providers and model profiles as ids and names, for fields that take a provider id. A profile id works wherever a provider id does.',
      risk: 'read',
      input: z.object({}),
      handler: () => this.choices(),
    })

    yield actions.define({
      name: 'providers.createProfile',
      description: 'Add a model profile: a primary model and fallbacks, each a provider id and a model name. Requests through the profile try them in order until one answers. Use the profile id wherever a provider id is taken.',
      risk: 'write',
      input: profileInput,
      handler: (input) => this.createProfile(input),
    })

    yield actions.define({
      name: 'providers.updateProfile',
      description: 'Rename a model profile or replace its ordered model list.',
      risk: 'write',
      input: z.object({ id: z.string().describe('Profile id from providers.list') }).extend(profileInput.partial().shape),
      handler: ({ id, ...patch }) => this.updateProfile(id, patch),
    })

    yield actions.define({
      name: 'providers.deleteProfile',
      description: 'Delete a model profile. Places that used it fall back to the default provider.',
      risk: 'dangerous',
      input: z.object({ id: z.string().describe('Profile id from providers.list') }),
      handler: ({ id }) => this.deleteProfile(id),
    })

    yield actions.define({
      name: 'providers.create',
      description: 'Add an LLM provider. Run providers.test afterwards to check it works.',
      risk: 'write',
      input: providerInput,
      handler: (input) => this.create(input),
    })

    yield actions.define({
      name: 'providers.update',
      description: 'Change a provider. Masked secret values are kept as they are.',
      risk: 'write',
      input: idInput.extend(providerInput.partial().shape),
      handler: ({ id, ...patch }) => this.update(id, patch),
    })

    yield actions.define({
      name: 'providers.delete',
      description: 'Delete a provider.',
      risk: 'dangerous',
      input: idInput,
      handler: ({ id }) => this.delete(id),
    })

    yield actions.define({
      name: 'providers.test',
      description: 'Send a tiny request through a provider and report latency or the error.',
      risk: 'write',
      input: idInput,
      handler: ({ id }) => this.test(id),
    })

    yield actions.define({
      name: 'providers.setDefault',
      description: 'Make a provider the default for Fairy and bot plugins.',
      risk: 'write',
      input: idInput,
      handler: ({ id }) => this.setDefault(id),
    })

    yield actions.define({
      name: 'providers.decide',
      description: 'Ask a decision provider (such as TypeSafe Jev) structured questions about a state: noul (probability a statement holds), choice (pick a named option), score (grade on an ordered scale) or box (locate something in an image asset; edges come back as 0-1 fractions of the image). Instructions and criteria may be text or JSON. Returns one answer per question name.',
      risk: 'read',
      input: decideInput,
      handler: (input) => this.decide(input),
    })

    yield actions.define({
      name: 'providers.decideChoices',
      description: 'Providers that answer decisions, as ids and names.',
      risk: 'read',
      input: z.object({}),
      handler: () => this.records.filter((record) => this.supports(record, 'decision')).map((record) => ({ value: record.id, label: record.name })),
    })

    yield actions.define({
      name: 'providers.embedChoices',
      description: 'Providers that can embed text (for knowledge bases), as ids and names.',
      risk: 'read',
      input: z.object({}),
      handler: () => this.records.filter((record) => this.canEmbed(record.id)).map((record) => ({ value: record.id, label: record.name })),
    })

    yield actions.define({
      name: 'providers.models',
      description: 'Fetch the live model list from a saved provider, or from an unsaved type and config. Models that look usable for chat come first.',
      risk: 'read',
      input: z.object({
        provider: z.string().optional(),
        type: z.string().optional(),
        config: z.record(z.string(), z.any()).optional(),
      }),
      handler: (input) => this.models(input),
    })
  }
}

export default LlmService
