import type { FairyErrorDetail } from './types'

export const CHATGPT_USAGE_URL = 'https://chatgpt.com/settings/usage'

type ErrorKind = 'quota_exhausted' | 'plan_usage_disabled' | 'access_scope_denied' | 'reauth_required'
  | 'account_ineligible' | 'unsupported_capability' | 'generic'

function errorKind(detail?: FairyErrorDetail): ErrorKind {
  switch (detail?.providerCode) {
    case 'quota_exhausted':
    case 'account_ineligible':
    case 'unsupported_capability':
      return detail.providerCode
    case 'authorization_required':
      if (detail.upstreamCode === 'plan_usage_disabled' || detail.upstreamCode === 'access_scope_denied') return detail.upstreamCode
      return 'reauth_required'
    default:
      return 'generic'
  }
}

export function classifyFairyError(detail?: FairyErrorDetail) {
  const kind = errorKind(detail)
  return {
    kind,
    titleKey: `fairyErrors.titles.${kind}` as const,
    descriptionKey: kind === 'generic' ? undefined : `fairyErrors.descriptions.${kind}` as const,
    showBillingIsolated: detail?.billingMode === 'subscription',
    showUsageLink: kind === 'quota_exhausted' || kind === 'plan_usage_disabled',
    showProvidersAction: kind === 'reauth_required' || kind === 'plan_usage_disabled' || kind === 'access_scope_denied' || kind === 'account_ineligible',
    // A manual retry can succeed after signing in or waiting for quota, even if automatic retries cannot.
    showRetry: kind !== 'access_scope_denied' && kind !== 'account_ineligible',
    retryable: detail?.retryable,
    param: detail?.param,
    requestId: detail?.requestId,
  }
}
