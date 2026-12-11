<script setup lang="ts">
import { Alert, Button, Checkbox, Modal, useToast } from '@mushinjs/ui'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { applyUpdates, updates } from '../../updates'

/**
 * Lets the user choose exactly which updates to install before restarting:
 * - Official updates (Mushin.js core + installed official plugins) are grouped under one collapsible section
 *   with both a group toggle and individual checkboxes per package.
 * - Third-party plugins are listed individually with their own checkboxes.
 */
const props = defineProps<{
  /** Ticked when it opens: `mushin` for Mushin.js core, or specific plugin package names. */
  preset?: string[]
}>()
const show = defineModel<boolean>('show', { required: true })
const { t } = useI18n()
const message = useToast()

const info = computed(() => updates.info)
const mushin = computed(() => (info.value?.mushin?.available ? info.value.mushin : undefined))
const officialPlugins = computed(() => (info.value?.plugins ?? []).filter((plugin) => plugin.official && plugin.available))
const thirdPartyPlugins = computed(() => (info.value?.plugins ?? []).filter((plugin) => !plugin.official && plugin.available))

const withMushin = ref(true)
const chosen = ref(new Set<string>())
const officialExpanded = ref(false)
const busy = ref(false)

const officialSelectable = computed(() => [
  ...(mushin.value ? ['mushin'] : []),
  ...officialPlugins.value.filter((plugin) => plugin.compatible).map((plugin) => plugin.package),
])
const officialTotal = computed(() => (mushin.value ? 1 : 0) + officialPlugins.value.length)
const officialSelectedCount = computed(() =>
  (withMushin.value && mushin.value ? 1 : 0) + officialPlugins.value.filter((plugin) => chosen.value.has(plugin.package)).length,
)
const allOfficialSelected = computed(() =>
  officialSelectable.value.length > 0 && officialSelectedCount.value === officialSelectable.value.length,
)

watch(show, (open) => {
  if (!open) return
  const preset = props.preset
  withMushin.value = !!mushin.value && (!preset || preset.includes('mushin'))
  const allPlugins = [...officialPlugins.value, ...thirdPartyPlugins.value]
  chosen.value = new Set(allPlugins.filter((plugin) => plugin.compatible && (!preset || preset.includes(plugin.package))).map((plugin) => plugin.package))
  // Auto-expand the official group when opened for a specific single official package so the user sees what is selected.
  officialExpanded.value = !!(preset && preset.some((name) => name !== 'mushin' && officialPlugins.value.some((p) => p.package === name)))
})

function toggleOfficialGroup(on: boolean) {
  withMushin.value = on && !!mushin.value
  const next = new Set(chosen.value)
  for (const plugin of officialPlugins.value) {
    if (!plugin.compatible) continue
    if (on) next.add(plugin.package)
    else next.delete(plugin.package)
  }
  chosen.value = next
}

function tick(pkg: string, on: boolean) {
  const next = new Set(chosen.value)
  if (on) next.add(pkg)
  else next.delete(pkg)
  chosen.value = next
}

const packages = computed(() => [...(withMushin.value && mushin.value ? mushin.value.packages : []), ...chosen.value])
const selectedCount = computed(() => (withMushin.value && mushin.value ? 1 : 0) + chosen.value.size)

async function start() {
  busy.value = true
  try {
    await applyUpdates(packages.value)
    show.value = false
  } catch (error) {
    message.error((error as Error).message)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Modal v-model:show="show" :title="t('updates.dialogTitle')" :width="560">
    <div class="body">
      <div v-if="officialTotal" class="group">
        <div class="group-head">
          <label class="group-check">
            <Checkbox :checked="allOfficialSelected" :disabled="!officialSelectable.length" @update:checked="toggleOfficialGroup" />
            <span class="text">
              <strong>{{ t('updates.officialGroup', { selected: officialSelectedCount, total: officialTotal }) }}</strong>
              <small v-if="mushin && !officialPlugins.length">{{ t('updates.versionChange', { from: mushin.current, to: mushin.available }) }}</small>
              <small v-else>{{ t('updates.officialGroupHint') }}</small>
            </span>
          </label>
          <button type="button" class="expand-btn" @click="officialExpanded = !officialExpanded">
            <span :class="officialExpanded ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" />
            {{ officialExpanded ? t('updates.collapseDetails') : t('updates.expandDetails') }}
          </button>
        </div>

        <div v-if="officialExpanded" class="group-items">
          <label v-if="mushin" class="choice nested">
            <Checkbox :checked="withMushin" @update:checked="(on) => (withMushin = on)" />
            <span class="text">
              <span>
                <strong>{{ t('updates.coreName') }}</strong>
                <span class="chip mono">{{ mushin.current }} → {{ mushin.available }}</span>
              </span>
              <small class="mono">{{ mushin.packages.join(t('plugins.listSeparator')) }}</small>
            </span>
          </label>
          <label v-for="plugin in officialPlugins" :key="plugin.package" class="choice nested" :class="{ off: !plugin.compatible }">
            <Checkbox :checked="chosen.has(plugin.package)" :disabled="!plugin.compatible" @update:checked="(on) => tick(plugin.package, on)" />
            <span class="text">
              <span><span class="mono">{{ plugin.package }}</span> <span class="chip mono">{{ plugin.current }} → {{ plugin.available }}</span></span>
              <small v-if="!plugin.compatible" class="bad">{{ t('updates.incompatible', { range: plugin.requires }) }}</small>
            </span>
          </label>
        </div>
      </div>

      <template v-if="thirdPartyPlugins.length">
        <h4>{{ t('updates.thirdPartyTitle') }}</h4>
        <label v-for="plugin in thirdPartyPlugins" :key="plugin.package" class="choice" :class="{ off: !plugin.compatible }">
          <Checkbox :checked="chosen.has(plugin.package)" :disabled="!plugin.compatible" @update:checked="(on) => tick(plugin.package, on)" />
          <span class="text">
            <span><span class="mono">{{ plugin.package }}</span> <span class="chip mono">{{ plugin.current }} → {{ plugin.available }}</span></span>
            <small v-if="!plugin.compatible" class="bad">{{ t('updates.incompatible', { range: plugin.requires }) }}</small>
          </span>
        </label>
      </template>

      <Alert type="warning" class="notes">
        <ul>
          <li>{{ t('updates.offline') }}</li>
          <li>{{ t('updates.rollback') }}</li>
        </ul>
      </Alert>
      <p v-if="!packages.length" class="faint">{{ t('updates.nothing') }}</p>
    </div>
    <template #footer>
      <Button @click="show = false">{{ t('common.cancel') }}</Button>
      <Button type="primary" :loading="busy" :disabled="!packages.length" @click="start">
        {{ selectedCount ? t('updates.applySelected', { count: selectedCount }) : t('updates.apply') }}
      </Button>
    </template>
  </Modal>
</template>

<style scoped>
.body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

h4 {
  margin: 6px 0 0;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--fg3);
}

.group {
  border: 1px solid var(--primary);
  border-radius: 8px;
  background: var(--primary-soft);
  overflow: hidden;
}

.group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
}

.group-check {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  flex: 1;
  min-width: 0;
  cursor: pointer;
}

.expand-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding: 4px 8px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--s1);
  color: var(--fg2);
  font-size: 12px;
  cursor: pointer;
}

.expand-btn:hover {
  color: var(--fg);
  border-color: var(--line2);
}

.group-items {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 12px 12px;
  border-top: 1px solid color-mix(in srgb, var(--primary) 22%, transparent);
  background: var(--s1);
}

.choice {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  cursor: pointer;
}

.choice.nested {
  padding: 8px 10px;
}

.choice.off {
  opacity: 0.7;
  cursor: default;
}

.text {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  font-size: 13.5px;
}

.text small {
  color: var(--fg2);
  font-size: 12px;
  line-height: 1.5;
}

.text small.bad {
  color: var(--bad);
}

.chip {
  margin-left: 6px;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--s2);
  font-size: 11.5px;
}

.notes ul {
  margin: 0;
  padding-left: 18px;
  font-size: 13px;
  line-height: 1.7;
}

.faint {
  margin: 0;
  font-size: 12.5px;
  color: var(--fg3);
}
</style>
