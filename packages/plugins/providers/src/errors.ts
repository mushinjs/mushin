import { type BillingMode, type ProviderAccessScope, ProviderError, type ProviderErrorCode } from './types'

export const SUBSCRIPTION_HARD_STOP_CODES: ReadonlySet<ProviderErrorCode> = new Set([
  'quota_exhausted', 'authorization_required', 'account_ineligible',
])

export function defaultAccessScope(billingMode: BillingMode): ProviderAccessScope {
  return {
    allowAsGlobalDefault: billingMode !== 'subscription',
    allowCrossBillingFallback: billingMode !== 'subscription',
    allowFairy: true,
    allowedBotIds: [],
    allowedUserIds: [],
  }
}

export function normalizeAccessScope(billingMode: BillingMode, input?: Partial<ProviderAccessScope>): ProviderAccessScope {
  const defaults = defaultAccessScope(billingMode)
  // Older stored scopes may be incomplete or contain values that bypassed the action schema.
  const ids = (values: unknown): string[] => Array.isArray(values)
    ? values.filter((id): id is string => typeof id === 'string').map((id) => id.trim()).filter(Boolean)
    : []
  return {
    allowAsGlobalDefault: defaults.allowAsGlobalDefault && (input?.allowAsGlobalDefault ?? true) === true,
    allowCrossBillingFallback: typeof input?.allowCrossBillingFallback === 'boolean' ? input.allowCrossBillingFallback : defaults.allowCrossBillingFallback,
    allowFairy: typeof input?.allowFairy === 'boolean' ? input.allowFairy : defaults.allowFairy,
    allowedBotIds: ids(input?.allowedBotIds),
    allowedUserIds: ids(input?.allowedUserIds),
  }
}

export function isProviderError(error: unknown): error is ProviderError {
  return error instanceof ProviderError
}

const unsupported = /unsupported|(?:not|n't) (?:support|accept|allow)|cannot (?:use|accept|process|read|handle)|not (?:available|compatible|enabled|permitted)|incompatible|reject(?:s|ed)?|不支持|不允许|无法处理/i
const image = /image|(?:^|[^a-z])vision|multi[-_ ]?modal|图片|图像|视觉|多模态/i
const nonImageParam = /^(?:tools?|tool_choice|functions?|reasoning(?:_effort)?|temperature|max_(?:completion_|output_)?tokens|top_p|response_format|stream|stop|seed)(?:$|[.\[])/i

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function string(value: unknown) {
  return typeof value === 'string' ? value : undefined
}

export function classifyProviderError(error: unknown, context: { provider?: string; billingMode?: BillingMode } = {}): ProviderError | undefined {
  if (isProviderError(error)) {
    if ((error.provider || !context.provider) && (error.billingMode || !context.billingMode)) return error
    return new ProviderError({
      ...error, message: error.message, cause: error.cause,
      provider: error.provider ?? context.provider, billingMode: error.billingMode ?? context.billingMode,
    })
  }

  const outer = fields(error)
  const inner = fields(outer.error)
  const status = typeof outer.status === 'number' ? outer.status : typeof inner.status === 'number' ? inner.status : undefined
  const upstreamCode = string(outer.code) ?? string(inner.code) ?? string(outer.type) ?? string(inner.type)
  const param = string(outer.param ?? inner.param)
  const requestId = string(outer.requestID ?? outer.request_id)
  const message = string(outer.message) ?? string(inner.message) ?? string(error) ?? upstreamCode
    ?? (status === undefined ? 'Provider request failed' : `Provider request failed (${status})`)
  const code = upstreamCode?.toLowerCase() ?? ''
  const result = (code: ProviderErrorCode) => new ProviderError({
    ...context, code, message, status, upstreamCode, param, requestId, cause: error,
  })

  if (['subscription_sharing_usage_limit_exceeded', 'insufficient_quota', 'billing_hard_limit_reached', 'quota_exceeded', 'quota_exhausted'].includes(code)
    || (status === 429 && (/insufficient_quota/i.test(message)
      || (context.billingMode === 'subscription' && /quota|usage|limit|subscription/i.test(`${code} ${message}`))))) {
    return result('quota_exhausted')
  }
  if (code.includes('not_eligible') || code === 'account_ineligible') return result('account_ineligible')
  if (status === 401 || status === 403 || ['invalid_api_key', 'authentication_error', 'token_expired', 'invalid_grant', 'unauthorized', 'authorization_required'].includes(code)) {
    return result('authorization_required')
  }
  if (['subscription_sharing_unsupported_capability', 'unsupported_capability', 'invalid_image', 'image_parse_error'].includes(code)
    || ((status === 400 || status === 422) && unsupported.test(message))) {
    return result('unsupported_capability')
  }
  const connection = /APIConnection(?:Timeout)?Error|ECONNRESET|ETIMEDOUT|ECONNREFUSED|fetch failed/i
  if (status === 408 || status === 429 || (status !== undefined && status >= 500)
    || (status === undefined && connection.test(`${outer.constructor?.name} ${outer.name} ${code} ${message} ${fields(outer.cause).code}`))) {
    return result('temporarily_unavailable')
  }
  if (code === 'protocol_error' || /stream ended without (?:a result|response\.completed)|malformed (?:server-sent|SSE|response) event/i.test(message)) {
    return result('protocol_error')
  }
}

/** Only remove images for a vision-specific rejection, never for a billing or tool error. */
export function isImageCapabilityError(error: unknown): boolean {
  if (isProviderError(error)) {
    return error.code === 'unsupported_capability' && !nonImageParam.test(error.param ?? '')
      && (image.test(error.param ?? '') || image.test(error.message))
  }
  if (!(error instanceof Error)) return false
  const { status, param } = fields(error)
  if (status !== undefined && status !== 400 && status !== 422) return false
  return !nonImageParam.test(string(param) ?? '') && unsupported.test(error.message) && image.test(error.message)
}
