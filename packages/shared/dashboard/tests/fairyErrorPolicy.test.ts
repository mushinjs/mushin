import { describe, expect, it } from 'vitest'
import { CHATGPT_USAGE_URL, classifyFairyError } from '../src/fairyErrorPolicy'
import en from '../src/locales/en'
import zhCN from '../src/locales/zh-CN'
import type { FairyErrorDetail } from '../src/types'

describe('Fairy error cards', () => {
  const cases: [FairyErrorDetail, string, boolean, boolean, boolean][] = [
    // Only authorization errors take their kind from the upstream code.
    [{ providerCode: 'quota_exhausted', upstreamCode: 'access_scope_denied' }, 'quota_exhausted', true, false, true],
    [{ providerCode: 'authorization_required', upstreamCode: 'invalid_user' }, 'reauth_required', false, true, true],
    [{ providerCode: 'authorization_required', upstreamCode: 'plan_usage_disabled' }, 'plan_usage_disabled', true, true, true],
    [{ providerCode: 'authorization_required', upstreamCode: 'access_scope_denied' }, 'access_scope_denied', false, true, false],
    [{ providerCode: 'account_ineligible' }, 'account_ineligible', false, true, false],
    [{ providerCode: 'unsupported_capability' }, 'unsupported_capability', false, false, true],
    [{ providerCode: 'temporarily_unavailable' }, 'generic', false, false, true],
    [{ providerCode: 'protocol_error', upstreamCode: 'plan_usage_disabled' }, 'generic', false, false, true],
  ]

  it.each(cases)('classifies %j as %s with localized guidance and recovery actions', (detail, kind, showUsageLink, showProvidersAction, showRetry) => {
    const card = classifyFairyError({ ...detail, billingMode: 'subscription', retryable: false })
    expect(card).toMatchObject({
      kind, showUsageLink, showProvidersAction, showRetry, showBillingIsolated: true, retryable: false,
      titleKey: `fairyErrors.titles.${kind}`,
      descriptionKey: kind === 'generic' ? undefined : `fairyErrors.descriptions.${kind}`,
    })
    for (const locale of [en, zhCN]) {
      expect(locale.fairyErrors.titles[card.kind]).toBeTruthy()
      if (card.kind !== 'generic') expect(locale.fairyErrors.descriptions[card.kind]).toBeTruthy()
    }
  })

  it('keeps the exact parameter and request ID without inferring subscription billing', () => {
    const card = classifyFairyError({ providerCode: 'unsupported_capability', billingMode: 'api', param: 'tools.web_search', requestId: 'req-42' })
    expect(card).toMatchObject({ param: 'tools.web_search', requestId: 'req-42', showBillingIsolated: false })
    expect(CHATGPT_USAGE_URL).toBe('https://chatgpt.com/settings/usage')
  })

  it('keeps plain errors retryable without subscription notices or account actions', () => {
    expect(classifyFairyError()).toMatchObject({
      kind: 'generic', showBillingIsolated: false, showUsageLink: false, showProvidersAction: false, showRetry: true,
    })
  })
})
