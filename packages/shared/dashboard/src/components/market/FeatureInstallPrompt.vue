<script setup lang="ts">
import { Alert, Button, useToast } from '@mushinjs/ui'
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { call } from '../../api'
import { featureState, refreshPluginRegistry } from '../../features'
import { installBlocker, loadMarket, market, marketEntry, type MarketItem } from '../../market'
import InstallDialog from './InstallDialog.vue'

/**
 * Shown when a user opens a feature whose official plugin is not installed (or disabled):
 * tells them which package is needed and offers a one-click install or enable action.
 */
const props = defineProps<{
  package: string
  title?: string
  description?: string
  icon?: string
  compact?: boolean
}>()
const emit = defineEmits<{ ready: [] }>()

const { t } = useI18n()
const message = useToast()

const enabling = ref(false)
const installOpen = ref(false)
const installTarget = ref<MarketItem>()

const state = computed(() => featureState(props.package))
const entry = computed(() => marketEntry(props.package))
const blocker = computed(() => installBlocker(market.listing))

onMounted(() => {
  void refreshPluginRegistry()
  void loadMarket()
})

async function enablePlugin() {
  enabling.value = true
  try {
    await call('plugins.enable', { package: props.package, cascade: true })
    await refreshPluginRegistry()
    message.success(t('featurePrompt.enabled', { pkg: props.package }))
    emit('ready')
  } catch (error) {
    message.error((error as Error).message)
  } finally {
    enabling.value = false
  }
}

async function openInstall() {
  if (!market.listing) await loadMarket()
  const found = marketEntry(props.package)
  if (!found) {
    message.warning(t('featurePrompt.notFoundInMarket', { pkg: props.package }))
    return
  }
  installTarget.value = found
  installOpen.value = true
}

async function onInstalled(_name: string, enable: boolean) {
  if (enable) {
    await call('plugins.enable', { package: props.package, cascade: true }).catch(() => {})
  }
  await refreshPluginRegistry()
  emit('ready')
}
</script>

<template>
  <div v-if="compact" class="compact">
    <Alert type="info" :title="title || t('featurePrompt.needsInstallTitle')">
      <p class="desc">
        {{ state === 'disabled' ? t('featurePrompt.needsEnable', { pkg: props.package }) : t('featurePrompt.needsInstall', { pkg: props.package }) }}
      </p>
      <div class="actions">
        <Button v-if="state === 'disabled'" type="primary" size="small" :loading="enabling" @click="enablePlugin">
          {{ t('featurePrompt.enableNow') }}
        </Button>
        <template v-else>
          <Button type="primary" size="small" icon="i-lucide-download" :loading="market.loading" :disabled="!!blocker" @click="openInstall">
            {{ t('featurePrompt.installNow') }}
          </Button>
          <RouterLink :to="`/plugins/market?open=${encodeURIComponent(props.package)}`" class="market-link">
            {{ t('featurePrompt.openMarket') }}
          </RouterLink>
        </template>
      </div>
      <p v-if="state !== 'disabled' && blocker" class="blocker">
        {{ blocker === 'development' ? t('updates.development') : t('updates.needsSupervisor') }}
      </p>
    </Alert>
    <InstallDialog v-model:show="installOpen" :entry="installTarget" @installed="onInstalled" />
  </div>

  <div v-else class="card">
    <span class="badge-icon" :class="icon || 'i-lucide-puzzle'" />
    <h3>{{ title || (state === 'disabled' ? t('featurePrompt.needsEnableTitle') : t('featurePrompt.needsInstallTitle')) }}</h3>
    <p class="desc">
      {{ description || (state === 'disabled' ? t('featurePrompt.needsEnable', { pkg: props.package }) : t('featurePrompt.needsInstall', { pkg: props.package })) }}
    </p>
    <code class="pkg mono">{{ props.package }}</code>
    <div class="actions">
      <Button v-if="state === 'disabled'" type="primary" :loading="enabling" @click="enablePlugin">
        {{ t('featurePrompt.enableNow') }}
      </Button>
      <template v-else>
        <Button type="primary" icon="i-lucide-download" :loading="market.loading" :disabled="!!blocker" @click="openInstall">
          {{ t('featurePrompt.installNow') }}
        </Button>
        <RouterLink :to="`/plugins/market?open=${encodeURIComponent(props.package)}`">
          <Button>{{ t('featurePrompt.openMarket') }}</Button>
        </RouterLink>
      </template>
    </div>
    <p v-if="state !== 'disabled' && blocker" class="blocker">
      {{ blocker === 'development' ? t('updates.development') : t('updates.needsSupervisor') }}
    </p>
    <p v-else-if="state !== 'disabled' && !market.loading && !entry && market.error" class="blocker">
      {{ t('market.loadFailed', { error: market.error }) }}
    </p>
    <InstallDialog v-model:show="installOpen" :entry="installTarget" @installed="onInstalled" />
  </div>
</template>

<style scoped>
.card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  max-width: 520px;
  margin: 48px auto;
  padding: 32px 24px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--s1);
  text-align: center;
}

.badge-icon {
  font-size: 32px;
  color: var(--primary);
}

.card h3 {
  margin: 4px 0 0;
  font-size: 16px;
  font-weight: 600;
}

.desc {
  margin: 0;
  color: var(--fg2);
  font-size: 13.5px;
  line-height: 1.6;
}

.pkg {
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--s2);
  color: var(--fg2);
  font-size: 12.5px;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin-top: 6px;
}

.compact .actions {
  justify-content: flex-start;
  margin-top: 8px;
}

.market-link {
  color: var(--primary);
  font-size: 12.5px;
  text-decoration: none;
}

.market-link:hover {
  text-decoration: underline;
}

.blocker {
  margin: 6px 0 0;
  color: var(--fg3);
  font-size: 12px;
}
</style>
