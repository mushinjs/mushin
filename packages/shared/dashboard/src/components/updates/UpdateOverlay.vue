<script setup lang="ts">
import { Button } from '@mushinjs/ui'
import { computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { dismissResult, initUpdates, updates } from '../../updates'

/** Covers the page while Mushin.js restarts or updates, then says how it went. */
const { t } = useI18n()
// The first signed-in page loads what there is to update, for the sidebar's count and the Plugins page.
onMounted(initUpdates)

const pending = computed(() => updates.pending)
const result = computed(() => updates.result)
const value = computed(() => result.value?.value)
const officialTo = computed(() => (value.value?.to && value.value.to !== value.value.from ? value.value.to : undefined))
const pluginsOnly = computed(() => (value.value?.packages ?? []).filter((spec) => !spec.startsWith('@mushinjs/')))

const list = (names: string[]) => names.join(t('plugins.listSeparator'))
/** Package names without their versions. */
const names = (specs: string[]) => specs.map((spec) => spec.replace(/(.)@[^@]*$/, '$1'))

function parseSpec(spec: string): { name: string; version?: string } {
  const at = spec.lastIndexOf('@')
  if (at > 0) return { name: spec.slice(0, at), version: spec.slice(at + 1) }
  return { name: spec }
}

const pendingPackages = computed(() => (pending.value?.packages ?? []).map(parseSpec))

/** When every package in the batch targets the same version, show it once in the list header. */
const sharedVersion = computed(() => {
  const items = pendingPackages.value
  if (!items.length) return undefined
  const first = items[0]?.version
  if (!first) return undefined
  return items.every((item) => item.version === first) ? first : undefined
})

const pendingListLabel = computed(() => {
  const count = pendingPackages.value.length
  if (!count) return ''
  return pending.value?.kind === 'uninstall'
    ? t('market.removingPackages', count)
    : t('updates.installingPackages', count)
})

const pendingTitle = computed(() => ({
  update: t('updates.updating'),
  restart: t('updates.restarting'),
  install: t('market.installing'),
  uninstall: t('market.uninstalling'),
})[pending.value!.kind])

const pendingHint = computed(() => {
  const kind = pending.value!.kind
  if (kind === 'restart') return t('updates.restartingHint')
  if (kind === 'update') return t('updates.updatingHint')
  return t(kind === 'install' ? 'market.installingHint' : 'market.uninstallingHint')
})

const doneTitle = computed(() => {
  const kind = result.value?.kind
  if (kind === 'install') return t('market.installed', { list: list(names(pluginsOnly.value)) })
  if (kind === 'uninstall') return t('market.uninstalled', { list: list(value.value?.remove ?? []) })
  return officialTo.value ? t('updates.done', { version: officialTo.value }) : t('updates.donePlugins', { list: list(pluginsOnly.value) })
})

const failedTitle = computed(() => ({
  install: t('market.installFailed'),
  uninstall: t('market.uninstallFailed'),
} as Record<string, string>)[result.value?.kind ?? ''] ?? t('updates.failed'))

function reload() {
  dismissResult()
  location.reload()
}
</script>

<template>
  <Teleport to="body">
    <div v-if="pending || result" class="overlay" role="dialog" aria-modal="true" :aria-busy="!!pending">
      <div class="card">
        <div v-if="pending" class="progress-track" aria-hidden="true">
          <div class="progress-bar" />
        </div>

        <div class="body">
          <template v-if="pending">
            <div class="icon-badge is-primary">
              <span class="i-lucide-loader-circle spin" />
            </div>
            <h2>{{ pendingTitle }}</h2>
            <p class="lead">{{ pendingHint }}</p>

            <div v-if="pendingPackages.length" class="pkg-box">
              <div class="pkg-head">
                <span class="pkg-label">{{ pendingListLabel }}</span>
                <span v-if="sharedVersion" class="ver-pill mono">{{ sharedVersion }}</span>
              </div>
              <ul class="pkg-list">
                <li v-for="pkg in pendingPackages" :key="pkg.name" class="pkg-row">
                  <span class="i-lucide-package pkg-icon" aria-hidden="true" />
                  <span class="pkg-name mono" :title="pkg.name">{{ pkg.name }}</span>
                  <span v-if="pkg.version && !sharedVersion" class="pkg-ver mono">{{ pkg.version }}</span>
                </li>
              </ul>
            </div>
          </template>

          <template v-else-if="result?.kind === 'restart'">
            <div class="icon-badge is-ok">
              <span class="i-lucide-circle-check" />
            </div>
            <h2>{{ t('updates.restarted') }}</h2>
            <div class="actions">
              <Button type="primary" @click="dismissResult">{{ t('updates.close') }}</Button>
            </div>
          </template>

          <template v-else-if="value?.ok">
            <div class="icon-badge is-ok">
              <span class="i-lucide-circle-check" />
            </div>
            <h2>{{ doneTitle }}</h2>
            <p class="lead">{{ result?.kind === 'install' ? t('market.installedHint') : t('updates.doneHint') }}</p>
            <div class="actions">
              <Button @click="dismissResult">{{ t('updates.close') }}</Button>
              <Button type="primary" @click="reload">{{ t('updates.reload') }}</Button>
            </div>
          </template>

          <template v-else-if="value">
            <div class="icon-badge is-bad">
              <span class="i-lucide-circle-x" />
            </div>
            <h2>{{ failedTitle }}</h2>
            <div v-if="value.error" class="callout-bad">
              {{ t('updates.failedReason', { error: value.error }) }}
            </div>
            <div v-if="value.log" class="log-box">
              <span class="i-lucide-file-text log-icon" aria-hidden="true" />
              <span class="mono log-path">{{ t('updates.log', { path: value.log }) }}</span>
            </div>
            <div class="actions">
              <Button type="primary" @click="dismissResult">{{ t('updates.close') }}</Button>
            </div>
          </template>

          <template v-else>
            <div class="icon-badge is-warn">
              <span class="i-lucide-circle-help" />
            </div>
            <h2>{{ t('updates.unknown') }}</h2>
            <p class="lead">{{ t('updates.unknownHint') }}</p>
            <div class="actions">
              <Button type="primary" @click="dismissResult">{{ t('updates.close') }}</Button>
            </div>
          </template>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 4000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: var(--overlay);
  backdrop-filter: blur(8px);
  animation: overlay-in 0.18s ease-out;
}

.card {
  position: relative;
  width: min(460px, 100%);
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--s1);
  box-shadow: var(--shadow-pop);
  overflow: hidden;
  animation: card-in 0.2s cubic-bezier(0.16, 1, 0.3, 1);
}

.progress-track {
  position: relative;
  height: 3px;
  width: 100%;
  background: var(--primary-soft);
  overflow: hidden;
}

.progress-bar {
  position: absolute;
  inset: 0 auto 0 0;
  width: 40%;
  border-radius: 999px;
  background: var(--primary);
  animation: progress-slide 1.5s ease-in-out infinite;
}

.body {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 28px 26px 24px;
  text-align: center;
}

.icon-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 52px;
  height: 52px;
  border-radius: 14px;
  font-size: 26px;
  margin-bottom: 2px;
}

.icon-badge.is-primary {
  background: var(--primary-soft);
  color: var(--primary);
}

.icon-badge.is-ok {
  background: var(--ok-soft);
  color: var(--ok);
}

.icon-badge.is-bad {
  background: var(--bad-soft);
  color: var(--bad);
}

.icon-badge.is-warn {
  background: var(--warn-soft);
  color: var(--warn);
}

h2 {
  margin: 2px 0 0;
  font-size: 18px;
  font-weight: 650;
  line-height: 1.35;
  color: var(--fg);
  overflow-wrap: anywhere;
  text-wrap: balance;
}

.lead {
  margin: 0;
  max-width: 36ch;
  font-size: 13.5px;
  line-height: 1.6;
  color: var(--fg2);
  text-wrap: balance;
}

.pkg-box {
  width: 100%;
  margin-top: 8px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--s2);
  text-align: left;
  overflow: hidden;
}

.pkg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--line);
}

.pkg-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--fg2);
  white-space: nowrap;
}

.ver-pill {
  max-width: 65%;
  padding: 2px 7px;
  border-radius: 5px;
  background: var(--primary-soft);
  color: var(--primary);
  font-size: 11.5px;
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pkg-list {
  list-style: none;
  margin: 0;
  padding: 6px;
  max-height: 196px;
  overflow-y: auto;
  scrollbar-gutter: stable;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.pkg-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 8px;
  border-radius: 6px;
  min-width: 0;
}

.pkg-icon {
  flex: none;
  font-size: 13px;
  color: var(--fg3);
}

.pkg-name {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  color: var(--fg);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pkg-ver {
  flex: none;
  max-width: 45%;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--s3);
  color: var(--fg2);
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.callout-bad {
  width: 100%;
  box-sizing: border-box;
  margin-top: 4px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--bad-soft);
  color: var(--bad);
  font-size: 13px;
  line-height: 1.55;
  text-align: left;
  overflow-wrap: anywhere;
}

.log-box {
  width: 100%;
  box-sizing: border-box;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 9px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--s2);
  text-align: left;
}

.log-icon {
  flex: none;
  margin-top: 2px;
  font-size: 14px;
  color: var(--fg3);
}

.log-path {
  font-size: 12px;
  line-height: 1.5;
  color: var(--fg2);
  overflow-wrap: anywhere;
}

.spin {
  animation: spin 1s linear infinite;
}

.actions {
  display: flex;
  justify-content: center;
  gap: 8px;
  margin-top: 10px;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

@keyframes progress-slide {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(350%); }
}

@keyframes overlay-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes card-in {
  from {
    opacity: 0;
    transform: translateY(6px) scale(0.98);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}
</style>
