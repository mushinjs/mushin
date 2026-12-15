import { z } from '@mushinjs/core'
import type { ChatGptAuth } from './auth'
import { requestApi } from './client'
import { failure } from './redact'

const effort = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh'])
const levels = z.array(z.union([z.string(), z.object({ effort: z.string() })]))
const entry = z.object({
  slug: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  display_name: z.string().nullish(),
  visibility: z.string().nullish(),
  supported_reasoning_levels: levels.nullish(),
  reasoning_efforts: levels.nullish(),
  supported_reasoning_efforts: levels.nullish(),
})
const catalog = z.object({ models: z.array(entry).optional(), data: z.array(entry).optional() })

export interface ChatGptModel {
  id: string
  displayName: string
  reasoningEfforts?: z.infer<typeof effort>[]
}

export function parseModels(input: unknown): ChatGptModel[] {
  const result = catalog.safeParse(input)
  const items = result.data?.models ?? result.data?.data
  if (!items) throw failure('protocol_error', 'Invalid ChatGPT model catalog')
  return items.flatMap((item) => {
    if (item.visibility !== undefined && item.visibility !== 'list') return []
    const id = item.slug ?? item.id
    if (!id) throw failure('protocol_error', 'Missing ChatGPT model identifier')
    const levels = item.supported_reasoning_levels ?? item.reasoning_efforts ?? item.supported_reasoning_efforts
    const reasoningEfforts = levels?.flatMap((level) => {
      const parsed = effort.safeParse(typeof level === 'string' ? level : level.effort)
      return parsed.success ? [parsed.data] : []
    })
    return [{ id, displayName: item.display_name ?? id, reasoningEfforts }]
  })
}

export class ModelCatalog {
  private cache = new Map<string, { models: ChatGptModel[]; until: number }>()

  constructor(private auth: ChatGptAuth) {}

  invalidate(accountId: string) {
    this.cache.delete(accountId)
  }

  reasoningEffort(accountId: string, model: string, requested: string) {
    const value = effort.safeParse(requested === 'max' ? 'xhigh' : requested).data
    const supported = this.cache.get(accountId)?.models.find((item) => item.id === model)?.reasoningEfforts
    return value && (!supported || supported.includes(value)) ? value : undefined
  }

  async list(accountId?: string, signal?: AbortSignal, force = false) {
    const authorized = await this.auth.ensureFreshSession(accountId)
    const id = authorized.accountId
    const cached = this.cache.get(id)
    if (!force && cached && cached.until > Date.now()) return cached.models
    const response = await requestApi(this.auth, authorized, '/models', signal ?? AbortSignal.timeout(15_000))
    const models = parseModels(await response.json().catch(() => null))
    this.cache.set(id, { models, until: Date.now() + 5 * 60_000 })
    return models
  }
}
