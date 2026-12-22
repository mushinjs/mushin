<script setup lang="ts">
import { Button, useToast } from '@mushinjs/ui'
import { useI18n } from 'vue-i18n'

const props = defineProps<{ source: string; action: string; target: string; parameters?: string }>()
const { t } = useI18n()
const toast = useToast()

async function copy() {
  try {
    await navigator.clipboard.writeText(props.parameters!)
    toast.success(t('settings.agents.copied'))
  } catch {
    toast.info(t('settings.agents.copyFailed'))
  }
}
</script>

<template>
  <div class="approval">
    <div>{{ source }}</div>
    <strong>{{ action }}</strong>
    <div v-if="target && target !== action">{{ target }}</div>
    <details v-if="parameters && parameters !== '{}'">
      <summary>{{ t('settings.agents.parameters') }}</summary>
      <Button size="small" icon="i-lucide-copy" @click="copy">{{ t('settings.agents.copyParams') }}</Button>
      <pre tabindex="0">{{ parameters }}</pre>
    </details>
  </div>
</template>

<style scoped>
.approval { max-height: 54dvh; overflow: auto; overflow-wrap: anywhere; white-space: normal; }
strong { display: block; margin-top: 8px; font: 600 14px/1.6 var(--mono); color: var(--fg); }
details { margin-top: 12px; }
summary { color: var(--primary); cursor: pointer; margin-bottom: 8px; }
pre { margin: 8px 0 0; padding: 10px; max-height: 30dvh; overflow: auto; border-radius: var(--radius-sm); background: var(--s2); font: 12px/1.6 var(--mono); white-space: pre-wrap; user-select: text; }
</style>
