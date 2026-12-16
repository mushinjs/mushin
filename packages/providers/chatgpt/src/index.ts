import { type Context, z } from '@mushinjs/core'
import type {} from '@mushinjs/plugin-storage'
import { ChatGptAuth, type Endpoints } from './auth'
import { ChatGptClient } from './client'
import { ModelCatalog } from './models'
import { failure, safeLogger } from './redact'
import { type ChatGptAccountSummary, ChatGptStore } from './store'

export { ChatGptAuth, type LoginStatus } from './auth'
export { ChatGptClient } from './client'
export { type ChatGptModel, ModelCatalog, parseModels } from './models'
export { redactSecrets } from './redact'
export { type ChatGptAccountSummary, ChatGptStore } from './store'
export {
  MAX_TOOL_NAME_LENGTH, MUSHIN_TOOL_NAMESPACE, MUSHIN_TOOL_NAMESPACE_DESCRIPTION, packTools,
  type ToolNamespaceMap, unpackToolCall, UNSUPPORTED_HOSTED_TOOL_TYPES,
} from './tools'

export const name = 'provider-chatgpt'
export const inject = ['llm', 'storage', 'actions']

export const Config = z.object({
  authBaseURL: z.string().optional(),
  apiBaseURL: z.string().optional(),
})
export type Config = z.infer<typeof Config>

function endpoint(value: string) {
  const url = URL.parse(value)
  if (!url || url.username || url.password || url.search || url.hash
    || !(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    throw failure('protocol_error', 'Expected an HTTPS or loopback ChatGPT endpoint')
  }
  return url.href.replace(/\/+$/, '')
}

export function resolveEndpoints(config: Config = {}): Endpoints {
  return {
    authBaseURL: endpoint(config.authBaseURL || process.env.CHATGPT_SIWC_AUTH_BASE_URL || 'https://auth.openai.com'),
    apiBaseURL: endpoint(config.apiBaseURL || process.env.CHATGPT_SIWC_API_BASE_URL || 'https://api.openai.com/v1'),
  }
}

/** Warn when a 30-day refresh token has been idle for 25+ days, not on 1-hour access token expiry. */
const REFRESH_EXPIRING_AFTER = 25 * 24 * 60 * 60_000

export interface ChatGptAccounts {
  activeAccountId?: string
  accounts: ChatGptAccountSummary[]
}

export class ChatGptService {
  private readonly store: ChatGptStore
  readonly auth: ChatGptAuth
  readonly models: ModelCatalog

  constructor(private ctx: Context, config: Config = {}) {
    this.store = new ChatGptStore(ctx.storage)
    this.auth = new ChatGptAuth(this.store, resolveEndpoints(config), (id) => {
      this.models.invalidate(id)
      ctx.emit('providers/changed')
    }, safeLogger(ctx.logger(name)))
    this.models = new ModelCatalog(this.auth)
  }

  client(accountId?: string) {
    return new ChatGptClient(this.auth, this.models, accountId)
  }

  async list(): Promise<ChatGptAccounts> {
    return this.store.locked(({ registry, sessions }) => {
      const accounts: ChatGptAccountSummary[] = []
      for (const { accountId, email, label, createdAt } of registry.accounts) {
        const session = sessions[accountId]
        if (!session) continue
        const { status, statusDetail, quotaResetAt, expiresAt, updatedAt } = session
        accounts.push({
          accountId, email, label, createdAt, updatedAt, statusDetail, quotaResetAt, expiresAt,
          status: status === 'active' && Date.now() - updatedAt >= REFRESH_EXPIRING_AFTER ? 'expiring_soon' : status,
        })
      }
      return { activeAccountId: registry.activeAccountId, accounts }
    })
  }

  async activate(accountId: string) {
    await this.store.locked(({ registry, sessions }) => {
      if (!sessions[accountId] || !registry.accounts.some((item) => item.accountId === accountId)) {
        throw failure('authorization_required', 'Sign in to this ChatGPT account before activating it.')
      }
      registry.activeAccountId = accountId
    })
    this.models.invalidate(accountId)
    try {
      await this.models.list(accountId, undefined, true)
    } catch (error) {
      // The account switch is durable even if the selected account needs attention.
      safeLogger(this.ctx.logger(name)).warn('Could not refresh the ChatGPT model catalog.', error)
    }
    this.ctx.emit('providers/changed')
    return this.list()
  }
}

export function apply(ctx: Context, config: Config = {}) {
  const service = new ChatGptService(ctx, config)
  ctx.effect(() => () => service.auth.dispose(), 'chatgpt.auth')
  ctx.llm.defineType({
    id: 'chatgpt', displayName: 'ChatGPT', billingMode: 'subscription', preserveModelOrder: true,
    config: z.object({ accountId: z.string().default('') }),
    create: ({ accountId }) => service.client(accountId),
  })

  const account = z.object({ accountId: z.string().min(1) })
  const flow = z.object({ flowId: z.string().min(1) })
  ctx.actions.define({
    name: 'chatgpt.accounts.list', description: 'List signed-in ChatGPT accounts and their status.',
    input: z.object({}), risk: 'read', fairy: false, handler: () => service.list(),
  })
  ctx.actions.define({
    name: 'chatgpt.accountChoices', description: 'List ChatGPT account choices for providers.',
    input: z.object({}), risk: 'read', fairy: false,
    handler: async () => (await service.list()).accounts.map(({ accountId, label }) => ({ value: accountId, label })),
  })
  ctx.actions.define({
    name: 'chatgpt.accounts.activate', description: 'Select the active ChatGPT account and reload its models.',
    input: account, risk: 'write', fairy: false, handler: ({ accountId }) => service.activate(accountId),
  })
  ctx.actions.define({
    name: 'chatgpt.auth.start', description: 'Start ChatGPT sign-in for a new or saved registration.',
    input: account.partial(), risk: 'write', fairy: false, handler: ({ accountId }) => service.auth.start(accountId),
  })
  ctx.actions.define({
    name: 'chatgpt.auth.status', description: 'Check the status of a ChatGPT sign-in.',
    input: flow, risk: 'read', fairy: false, handler: ({ flowId }) => service.auth.status(flowId),
  })
  ctx.actions.define({
    name: 'chatgpt.auth.complete', description: 'Complete a ChatGPT sign-in from the pasted callback URL.',
    input: flow.extend({ callbackUrl: z.string().min(1) }), risk: 'write', fairy: false,
    handler: ({ flowId, callbackUrl }) => service.auth.completeFromCallbackUrl(flowId, callbackUrl),
  })
  ctx.actions.define({
    name: 'chatgpt.auth.cancel', description: 'Cancel a pending ChatGPT sign-in.',
    input: flow, risk: 'write', fairy: false, handler: ({ flowId }) => service.auth.cancel(flowId),
  })
  ctx.actions.define({
    name: 'chatgpt.auth.logout', description: 'Revoke the ChatGPT refresh token and remove the local session.',
    input: account, risk: 'dangerous', fairy: false, handler: ({ accountId }) => service.auth.logout(accountId),
  })
}
