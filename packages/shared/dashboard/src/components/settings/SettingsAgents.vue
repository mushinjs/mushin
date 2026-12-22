<script setup lang="ts">
import { Alert, Button, Checkbox, Input, Select, Tag, useConfirm, useToast } from '@mushinjs/ui'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { call, connection, on } from '../../api'
import { useDataStore } from '../../stores/data'

interface Identity { id: string; client: string; device: string }
interface Request extends Identity { expiresAt: number; skills: { name: string; official: boolean }[] }
interface Device extends Identity { botIds: string[]; skillNames?: string[]; allowControl: boolean; createdAt: number; lastUsedAt?: number }
interface Info { base: string; command: string; args: string[]; devices: Device[] }

const { locale, t } = useI18n()
const route = useRoute()
const router = useRouter()
const data = useDataStore()
const toast = useToast()
const dialog = useConfirm()
const info = ref<Info>()
const loadError = ref('')
const busy = ref(false)
const draft = ref('')
const error = ref('')
const pending = ref<Request & { code: string }>()
const claiming = ref<Request>()
const bots = ref<string[]>([])
const skills = ref<string[]>([])
const control = ref(false)
const copied = ref('')
const manual = ref(false)
const fallback = ref('')
const key = (name: string) => t('settings.agents.' + name)
const code = computed(() => draft.value.toUpperCase().replace(/[\s-]/g, ''))
const available = computed(() => data.bots.map(bot => ({ value: bot.id, label: bot.name + ' · ' + bot.id })))
const skillOptions = computed(() => pending.value?.skills.map(({ name }) => ({ value: name, label: name })) ?? [])
const botName = (id: string) => data.bots.find(bot => bot.id === id)?.name ?? id
let copiedTimer: number | undefined
let expiry: number | undefined
let revision = 0
let refreshId = 0

// One public profile ID per setup, separate from the code and the private device credential.
function profile() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
}
const client = ref(profile())
const config = computed(() => {
  if (!info.value) return ''
  const { base, command, args } = info.value
  const server = { command, args: [...args, 'mcp', '--pair', base, '--client', client.value] }
  return JSON.stringify({ mcpServers: { ['mushin-' + client.value.slice(0, 6)]: server } }, null, 2)
})

function newConfig() {
  client.value = profile()
  copied.value = fallback.value = ''
}

async function copy(kind: 'config' | 'prompt') {
  // The authorization link may open in another tab. Do not reuse its profile on the next prompt.
  if (kind === 'prompt') newConfig()
  const text = kind === 'config' ? config.value : key('prompt') + '\n' + config.value
  try {
    await navigator.clipboard.writeText(text)
    fallback.value = ''
    copied.value = kind
    window.clearTimeout(copiedTimer)
    copiedTimer = window.setTimeout(() => { copied.value = '' }, 2000)
  } catch {
    manual.value = true
    fallback.value = text
  }
}

async function refresh() {
  const id = ++refreshId
  try {
    const next = await call<Info>('pairing.list')
    if (id !== refreshId) return
    info.value = next
    loadError.value = ''
    if (claiming.value && info.value.devices.some(device => device.id === claiming.value?.id)) {
      claiming.value = undefined
      toast.success(key('authorized'))
    }
  } catch (e: any) {
    if (id !== refreshId) return
    loadError.value = e.code === 'not_found' ? key('disabled') : e.message
  }
}

async function review() {
  if (busy.value) return
  error.value = ''
  if (!/^[A-Z\d]{8}$/.test(code.value)) {
    error.value = key('badCode')
    return
  }
  const current = ++revision
  const submitted = code.value
  busy.value = true
  try {
    const request = await call<Request>('pairing.review', { code: submitted })
    if (current !== revision) return
    pending.value = { ...request, code: submitted.slice(0, 4) + '-' + submitted.slice(4) }
    bots.value = []
    skills.value = request.skills.filter(skill => skill.official).map(skill => skill.name)
    control.value = false
    window.clearTimeout(expiry)
    expiry = window.setTimeout(() => {
      if (pending.value?.id !== request.id && claiming.value?.id !== request.id) return
      pending.value = claiming.value = undefined
      error.value = key('badCode')
    }, Math.max(0, request.expiresAt - Date.now()))
  } catch (e: any) {
    if (current !== revision) return
    error.value = e.code === 'not_found' ? key('badCode') : e.code === 'unavailable' ? key('tooMany') : e.message
  } finally {
    if (current === revision) busy.value = false
  }
}

async function decide(approve: boolean) {
  if (!pending.value || busy.value) return
  const request = pending.value
  const current = revision
  busy.value = true
  try {
    await call('pairing.decide', {
      id: request.id, approve, skillNames: skills.value, botIds: bots.value, allowControl: bots.value.length > 0 && control.value,
    })
    if (current !== revision) return
    pending.value = undefined
    draft.value = ''
    manual.value = false
    newConfig()
    if (approve) {
      claiming.value = request
      await refresh()
    } else toast.info(key('denied'))
  } catch (e: any) {
    if (current !== revision) return
    if (e.code === 'not_found') pending.value = undefined
    error.value = e.code === 'not_found' ? key('badCode') : e.message
  } finally {
    if (current === revision) busy.value = false
  }
}

function revoke(device: Device) {
  dialog.warning({
    title: t('settings.agents.confirm', { name: device.client + ' · ' + device.device }),
    content: key('detail'), positiveText: key('revoke'), negativeText: t('common.cancel'),
    async onPositiveClick() {
      try {
        await call('pairing.revoke', { id: device.id })
        toast.success(key('revoked'))
      } catch (e: any) {
        toast.error(e.message)
      }
    },
  })
}

const off = on('connected', refresh)
const offChanged = on('pairing/changed', refresh)
onMounted(async () => {
  if (!data.loadedBots) data.refreshBots().catch(() => {})
  await refresh()
})
watch(() => route.hash, hash => {
  if (route.path !== '/settings/agents' || !hash.startsWith('#pair=')) return
  router.replace({ path: route.path, hash: '' })
  ++revision
  window.clearTimeout(expiry)
  busy.value = false
  pending.value = claiming.value = undefined
  draft.value = hash.slice(6)
  review()
}, { immediate: true })
onBeforeUnmount(() => {
  ++revision
  ++refreshId
  offChanged()
  off()
  window.clearTimeout(expiry)
  window.clearTimeout(copiedTimer)
})
</script>

<template>
  <section class="agents">
    <header>
      <h2>{{ key('title') }} <Tag size="small">MCP</Tag></h2>
      <p>{{ key('lead') }}</p>
    </header>
    <Alert v-if="!connection.connected && info" type="warning">{{ key('offline') }}</Alert>
    <div v-else-if="loadError" class="row">
      <p role="alert">{{ loadError }}</p>
      <Button size="small" @click="refresh">{{ key('retry') }}</Button>
    </div>
    <p v-else-if="!info">{{ key('loading') }}</p>
    <template v-else>
      <section v-if="pending" class="review">
        <h3>{{ key('review') }} <code>{{ pending.code }}</code></h3>
        <div class="identity">
          <strong>{{ pending.client }} · {{ pending.device }}</strong>
          <p>{{ info.base }}</p>
        </div>
        <p>{{ key('verify') }}</p>
        <template v-if="skillOptions.length">
          <label>{{ key('skills') }}</label>
          <Select v-model:value="skills" :options="skillOptions" :placeholder="key('pickSkills')" :aria-label="key('skills')"
            multiple filterable clearable />
          <p>{{ key('skillsHint') }}</p>
        </template>
        <template v-if="available.length">
          <label>{{ key('scope') }}</label>
          <Select v-model:value="bots" :options="available" :placeholder="key('select')" :aria-label="key('scope')"
            multiple filterable clearable :max-tag-count="2" />
          <p>{{ key('read') }}</p>
          <Checkbox v-if="bots.length" v-model:checked="control">{{ key('control') }}</Checkbox>
        </template>
        <p v-else-if="!skillOptions.length">{{ key('noBots') }} <RouterLink to="/bots">{{ key('addBot') }}</RouterLink></p>
        <div class="row actions">
          <Button :disabled="busy" @click="decide(false)">{{ key('deny') }}</Button>
          <Button type="primary" :loading="busy" :disabled="!bots.length && !skills.length" @click="decide(true)">{{ key('approve') }}</Button>
        </div>
      </section>
      <Alert v-else-if="claiming" type="info">{{ key('waiting') }}</Alert>
      <div v-else class="steps">
        <div class="step">
          <span class="number">1</span>
          <div>
            <h3>{{ key('stepOne') }}</h3>
            <div class="row">
              <Button type="primary" :icon="copied === 'prompt' ? 'i-lucide-check' : 'i-lucide-copy'" @click="copy('prompt')">
                {{ key(copied === 'prompt' ? 'copied' : 'copy') }}
              </Button>
              <Button text :aria-expanded="manual" :icon="manual ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" @click="manual = !manual">
                {{ key('config') }}
              </Button>
            </div>
            <div v-if="manual" class="manual">
              <p>{{ fallback ? key('copyFailed') : key('manual') }}</p>
              <pre tabindex="0">{{ fallback || config }}</pre>
              <div class="row">
                <Button size="small" icon="i-lucide-copy" @click="copy('config')">{{ key(copied === 'config' ? 'copied' : 'copyConfig') }}</Button>
                <Button size="small" text @click="newConfig">{{ key('newConfig') }}</Button>
              </div>
            </div>
          </div>
        </div>
        <div class="step">
          <span class="number">2</span>
          <form @submit.prevent="review">
            <h3>{{ key('stepTwo') }}</h3>
            <div class="row">
              <Input v-model:value="draft" class="code" placeholder="XXXX-XXXX" autocomplete="off" :aria-label="key('code')" :maxlength="16"
                :disabled="busy" :status="error ? 'error' : undefined" @update:value="error = ''" />
              <Button attr-type="submit" :loading="busy" :disabled="!code">{{ key('check') }}</Button>
            </div>
          </form>
        </div>
      </div>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div class="devices">
        <h3>
          {{ key('devices') }}
          <Button size="small" quaternary icon="i-lucide-refresh-cw" :aria-label="key('refresh')" :title="key('refresh')" @click="refresh" />
        </h3>
        <div v-if="!info.devices.length" class="device">
          <span class="i-lucide-monitor-smartphone" />
          <div><strong>{{ key('empty') }}</strong><p>{{ key('hint') }}</p></div>
        </div>
        <article v-for="item in info.devices" :key="item.id" class="device">
          <span class="i-lucide-monitor" />
          <div>
            <strong>{{ item.client }} · {{ item.device }}</strong>
            <p v-if="item.botIds.length">{{ key(item.allowControl ? 'controlled' : 'readonly') }} · {{ item.botIds.map(botName).join(', ') }}</p>
            <p v-if="item.skillNames?.length">{{ key('skills') }} · {{ item.skillNames.join(', ') }}</p>
            <p>{{ item.lastUsedAt ? t('settings.agents.last', { time: new Date(item.lastUsedAt).toLocaleString(locale) }) : key('unused') }}</p>
          </div>
          <Button size="small" type="error" quaternary @click="revoke(item)">{{ key('revoke') }}</Button>
        </article>
      </div>
    </template>
  </section>
</template>

<style scoped>
.agents {
  max-width: 680px;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 20px;
  overflow-wrap: anywhere;
}
h2, h3, .row, .device { display: flex; align-items: center; gap: 10px; }
h2, h3, p { margin: 0; }
h2 { font-size: 18px; font-weight: 650; }
h3, strong, label { font-size: 14px; font-weight: 600; }
h3, .row { flex-wrap: wrap; }
p { font-size: 13px; color: var(--fg2); line-height: 1.6; }
header p { margin-top: 6px; }
.steps, .review { background: var(--s1); border: 1px solid var(--line); border-radius: var(--radius); }
.step { padding: 20px; display: grid; grid-template-columns: 24px minmax(0, 1fr); gap: 12px; }
.step + .step { border-top: 1px solid var(--line); }
.step h3 { margin: 2px 0 12px; }
.number { display: grid; place-items: center; height: 24px; background: var(--primary-soft); border-radius: 50%; font-size: 13px; font-weight: 650; color: var(--primary); }
.manual { margin-top: 14px; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.6 var(--mono); border-radius: var(--radius-sm); background: var(--s2); padding: 12px; user-select: all; }
.code { max-width: 200px; flex: 1 1 130px; }
.code :deep(input), code { font: 15px var(--mono); letter-spacing: .09em; text-transform: uppercase; }
.review { display: flex; flex-direction: column; gap: 10px; padding: 20px; }
.review code { color: var(--primary); margin-left: auto; }
.review label, .identity { margin-top: 6px; }
.identity { padding-bottom: 10px; border-bottom: 1px solid var(--line); }
.identity p { margin-top: 2px; }
.actions { justify-content: flex-end; padding-top: 8px; }
.error { color: var(--bad); }
.devices h3 { justify-content: space-between; padding-bottom: 6px; border-bottom: 1px solid var(--line); }
.device { padding: 14px 0; }
.device + .device { border-top: 1px solid var(--line); }
.device > span { color: var(--fg2); font-size: 20px; flex: none; }
.device > div { flex: 1; min-width: 0; }
.device p { margin-top: 3px; }
@media (max-width: 520px) {
  .step, .review { padding: 14px; }
  .step { gap: 9px; }
  .number { height: 22px; width: 22px; }
  .code { flex-basis: 122px; }
  .device { display: grid; grid-template-columns: 20px minmax(0, 1fr) auto; align-items: start; }
  .device > div { display: contents; }
  .device strong { align-self: center; }
  .device p { grid-column: 2 / -1; margin: 0; }
  .device > span { align-self: center; }
  .device > :last-child { grid-area: 1 / 3; }
  .review .actions > * { flex: 1; }
}
</style>
