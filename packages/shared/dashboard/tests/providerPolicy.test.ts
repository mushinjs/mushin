import { describe, expect, it } from 'vitest'
import { canMakeDefault, providerInput, providerPolicy } from '../src/providerPolicy'
import type { ProviderAccessScope } from '../src/types'

const apiScope: ProviderAccessScope = {
  allowAsGlobalDefault: true, allowCrossBillingFallback: true, allowFairy: false,
  allowedBotIds: ['alpha'], allowedUserIds: ['42'],
}

describe('dashboard provider billing policy', () => {
  it('keeps Quick Setup and the provider menu from promoting subscriptions or restricted APIs', () => {
    const policy = providerPolicy({ billingMode: 'subscription' })
    expect(canMakeDefault(policy)).toBe(false)
    expect(policy.accessScope).toEqual({
      allowAsGlobalDefault: false, allowCrossBillingFallback: false, allowFairy: true,
      allowedBotIds: [], allowedUserIds: [],
    })
    expect(canMakeDefault({ billingMode: 'api', accessScope: { ...apiScope, allowAsGlobalDefault: false } })).toBe(false)
    expect(canMakeDefault({ billingMode: 'api' })).toBe(true)
    expect(canMakeDefault({ billingMode: 'subscription', accessScope: apiScope })).toBe(false)
  })

  it('does not inherit paid fallback when selecting a subscription after an API', () => {
    const policy = providerPolicy({ billingMode: 'subscription' }, { billingMode: 'api', accessScope: apiScope })
    expect(policy.accessScope?.allowCrossBillingFallback).toBe(false)
    expect(policy.accessScope?.allowAsGlobalDefault).toBe(false)
  })

  it('preserves explicit subscription overrides without editing the stored lists or submitting billingMode', () => {
    const policy = providerPolicy({ billingMode: 'dynamic' }, { billingMode: 'subscription', accessScope: apiScope })
    policy.accessScope!.allowedBotIds.push('beta')
    expect(apiScope.allowedBotIds).toEqual(['alpha'])
    const body = providerInput({ ...policy, name: 'ChatGPT', type: 'chatgpt', config: { accountId: '' }, models: [] })
    expect(body).not.toHaveProperty('billingMode')
    expect(body.accessScope).toEqual({ ...apiScope, allowAsGlobalDefault: false, allowedBotIds: ['alpha', 'beta'] })
  })
})
