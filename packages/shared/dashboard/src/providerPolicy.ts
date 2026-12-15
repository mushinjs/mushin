import type { ProviderDraft, ProviderType } from './types'

type Policy = Pick<ProviderDraft, 'billingMode' | 'accessScope'>

export function canMakeDefault(policy: Policy) {
  return policy.billingMode !== 'subscription' && policy.accessScope?.allowAsGlobalDefault !== false
}

/** The server resolves dynamic types. Never carry an API's permissive defaults into a subscription. */
export function providerPolicy(type: Pick<ProviderType, 'billingMode'> | undefined, previous?: Policy): Policy {
  const billingMode = type?.billingMode && type.billingMode !== 'dynamic' ? type.billingMode : previous?.billingMode
  const scope = previous?.accessScope
  if (billingMode !== 'subscription') return { billingMode, accessScope: scope }
  return {
    billingMode,
    accessScope: {
      allowAsGlobalDefault: false,
      allowCrossBillingFallback: previous?.billingMode === 'subscription' && (scope?.allowCrossBillingFallback ?? false),
      allowFairy: scope?.allowFairy ?? true,
      allowedBotIds: [...(scope?.allowedBotIds ?? [])],
      allowedUserIds: [...(scope?.allowedUserIds ?? [])],
    },
  }
}

/** Billing mode is resolved by the provider plugin, never by the submitted form. */
export function providerInput(draft: ProviderDraft, type?: ProviderType) {
  const { name, config, models, defaultModel } = draft
  const { accessScope } = providerPolicy(type, draft)
  return { name, type: draft.type, config, models, defaultModel: defaultModel?.trim() ?? '', accessScope }
}
