<script setup lang="ts">
import { Button, Tooltip } from '@mushinjs/ui'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { updates } from '../../updates'

/** At the top of the Plugins page when there are updates: grouped official summary, third-party count, and a button to choose what to install. */
const emit = defineEmits<{ update: [] }>()
const { t } = useI18n()

const info = computed(() => (updates.info?.mode === 'app' ? updates.info : undefined))
const mushin = computed(() => (info.value?.mushin?.available ? info.value.mushin : undefined))
const officialPluginCount = computed(() => info.value?.plugins.filter((plugin) => plugin.official && plugin.available && plugin.compatible).length ?? 0)
const officialTotal = computed(() => (mushin.value ? 1 : 0) + officialPluginCount.value)
const thirdPartyCount = computed(() => info.value?.plugins.filter((plugin) => !plugin.official && plugin.available && plugin.compatible).length ?? 0)
const shown = computed(() => officialTotal.value > 0 || thirdPartyCount.value > 0)
</script>

<template>
  <div v-if="shown && info" class="banner" role="status">
    <span class="i-lucide-circle-arrow-up icon" />
    <div class="text">
      <template v-if="mushin">
        <Tooltip :max-width="440" placement="bottom">
          <template #trigger><strong class="title">{{ t('updates.banner', { version: mushin.available }) }}</strong></template>
          <div class="notes">{{ mushin.notes || t('updates.notesHint') }}</div>
        </Tooltip>
        <span v-if="officialPluginCount" class="sub">{{ t('updates.bannerOfficialMore', officialPluginCount) }}</span>
      </template>
      <strong v-else-if="officialPluginCount" class="title">{{ t('updates.bannerOfficialOnly', officialPluginCount) }}</strong>
      <span v-if="thirdPartyCount" class="sub">{{ t('updates.bannerPlugins', thirdPartyCount) }}</span>
      <template v-if="mushin">
        <span class="sep">·</span>
        <a :href="mushin.notesUrl" target="_blank" rel="noopener" class="link">{{ t('updates.notes') }}</a>
      </template>
    </div>
    <Tooltip :disabled="info.supervised" :max-width="320">
      <template #trigger>
        <span><Button type="primary" size="small" icon="i-lucide-refresh-cw" :disabled="!info.supervised" @click="emit('update')">{{ t('updates.chooseAndApply') }}</Button></span>
      </template>
      {{ t('updates.needsSupervisor') }}
    </Tooltip>
  </div>
</template>

<style scoped>
.banner {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 18px;
  padding: 10px 12px 10px 14px;
  border: 1px solid color-mix(in srgb, var(--primary) 35%, transparent);
  border-radius: var(--radius);
  background: var(--primary-soft);
}

.icon {
  flex: none;
  color: var(--primary);
  font-size: 18px;
}

.text {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px 10px;
  flex: 1;
  min-width: 0;
  font-size: 13.5px;
}

.title {
  color: var(--fg);
  font-weight: 600;
}

.sub {
  color: var(--fg2);
  font-size: 13px;
}

.sep {
  color: var(--fg3);
}

.link {
  color: var(--primary);
  font-size: 13px;
  text-decoration: none;
}

.link:hover {
  text-decoration: underline;
}

.notes {
  white-space: pre-wrap;
  font-size: 12.5px;
  line-height: 1.5;
}
</style>
