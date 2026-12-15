<script setup lang="ts">
import { Tag, type Tone } from '@mushinjs/ui'
import { useI18n } from 'vue-i18n'
import type { ChatGptAccountStatus } from '../types'

defineProps<{ status?: ChatGptAccountStatus }>()
const { t } = useI18n()
const tones: Record<ChatGptAccountStatus, Tone> = {
  active: 'success',
  expiring_soon: 'warning',
  plan_usage_disabled: 'warning',
  reauth_required: 'error',
  quota_exhausted: 'error',
  account_ineligible: 'error',
}
</script>

<template>
  <Tag size="small" round :type="status ? tones[status] : 'default'">
    {{ status ? t(`chatgpt.status.${status}`) : t('chatgpt.signedOut') }}
  </Tag>
</template>
