<script setup lang="ts">
import { Button, Tag } from '@mushinjs/ui'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { CHATGPT_USAGE_URL, classifyFairyError } from '../../fairyErrorPolicy'
import type { FairyErrorDetail } from '../../types'

const props = defineProps<{ text: string; detail?: FairyErrorDetail; canAct: boolean }>()
defineEmits<{ retry: []; 'change-model': [] }>()
const { t } = useI18n()
const router = useRouter()
const card = computed(() => classifyFairyError(props.detail))
const title = computed(() => t(card.value.titleKey))
const guidance = computed(() => card.value.descriptionKey ? t(card.value.descriptionKey) : '')
const showMessage = computed(() => props.text && props.text !== title.value && props.text !== guidance.value
  && !(card.value.kind === 'plan_usage_disabled' && props.text.includes(CHATGPT_USAGE_URL)))
</script>

<template>
  <section class="error-card" role="alert">
    <header>
      <span class="i-lucide-circle-alert" aria-hidden="true" />
      <strong>{{ title }}</strong>
      <Tag v-if="card.showBillingIsolated" size="tiny" type="info">{{ t('fairyErrors.billingIsolatedBadge') }}</Tag>
    </header>
    <p v-if="guidance">{{ guidance }}</p>
    <p v-if="showMessage" class="message">{{ text }}</p>
    <p v-if="card.param" class="param">{{ t('fairyErrors.param') }} <code>{{ card.param }}</code></p>
    <p v-if="card.requestId" class="request">{{ t('fairyErrors.requestId') }} <code>{{ card.requestId }}</code></p>
    <p v-if="card.showBillingIsolated" class="billing">
      <span class="i-lucide-shield-check" aria-hidden="true" />
      {{ t('fairyErrors.billingIsolated') }}
    </p>
    <a v-if="card.showUsageLink" :href="CHATGPT_USAGE_URL" target="_blank" rel="noopener noreferrer">
      {{ t('chatgpt.usage') }} <span class="i-lucide-external-link" aria-hidden="true" />
    </a>
    <div v-if="card.showProvidersAction || canAct" class="actions">
      <Button v-if="card.showProvidersAction" size="tiny" type="primary" secondary @click="router.push('/providers')">{{ t('fairyErrors.providers') }}</Button>
      <template v-if="canAct">
        <Button v-if="card.showRetry" size="tiny" secondary icon="i-lucide-rotate-ccw" @click="$emit('retry')">{{ t('fairy.retry') }}</Button>
        <Button size="tiny" secondary icon="i-lucide-replace" @click="$emit('change-model')">{{ t('fairy.changeModel') }}</Button>
      </template>
    </div>
  </section>
</template>

<style scoped>
.error-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  align-self: stretch;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--s1);
  color: var(--fg);
  font-size: 13px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

header, .actions, .billing {
  display: flex;
  align-items: center;
  gap: 6px;
}

header, .actions { flex-wrap: wrap; }
header { color: var(--bad); }
p { margin: 0; }
.message { white-space: pre-wrap; color: var(--fg2); }
.request { font-size: 12px; color: var(--fg3); }
code { font-family: ui-monospace, monospace; }
.param code {
  padding: 2px 5px;
  border-radius: var(--radius-sm);
  background: var(--warn-soft);
  color: var(--warn);
}
.billing { color: var(--fg2); }
.billing span { flex: none; color: var(--info); }
a { justify-self: start; color: var(--primary); text-decoration: underline; text-underline-offset: 3px; }
.actions { margin-top: 4px; }
</style>
