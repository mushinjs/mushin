<script setup lang="ts">
import { Alert, Button, Input, Tag, useConfirm, useToast } from '@mushinjs/ui'
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { call, on } from '../api'
import { presetIcon } from '../presetIcons'
import { useDataStore } from '../stores/data'
import type { ChatGptAccounts, ChatGptAccountSummary } from '../types'
import ChatGptStatusTag from './ChatGptStatusTag.vue'

interface LoginFlow {
  flowId: string
  authorizeUrl: string
  expiresAt: number
}

interface LoginStatus {
  status: 'pending' | 'completed' | 'failed' | 'cancelled' | 'expired'
  message?: string
}

defineProps<{ showProviderHint?: boolean }>()
const emit = defineEmits<{ accounts: [value: ChatGptAccounts]; createProvider: [] }>()
const { t } = useI18n()
const data = useDataStore()
const confirm = useConfirm()
const toast = useToast()
const usage = 'https://chatgpt.com/settings/usage'
const list = ref<ChatGptAccounts>({ accounts: [] })
const busy = ref(false)
const flow = ref<LoginFlow>()
const callback = ref('')
const error = ref('')
const expired = ref(false)
const revokeWarning = ref(false)
let timer: ReturnType<typeof setTimeout> | undefined
let stopped = false
let revision = 0

async function refresh() {
  const current = ++revision
  try {
    const result = await call<ChatGptAccounts>('chatgpt.accounts.list')
    if (stopped || current !== revision) return
    list.value = result
    emit('accounts', result)
  } catch (cause) {
    if (!stopped && current === revision) toast.error((cause as Error).message)
  }
}

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  expired.value = false
  error.value = ''
  try {
    await action()
  } catch (cause) {
    error.value = (cause as Error).message
  } finally {
    busy.value = false
  }
}

async function settle(flowId: string, result: LoginStatus) {
  if (stopped || flow.value?.flowId !== flowId || result.status === 'pending') return
  clearTimeout(timer)
  flow.value = undefined
  callback.value = ''
  error.value = ''
  expired.value = result.status === 'expired'
  if (result.status === 'completed') {
    await Promise.all([refresh(), data.refreshProviders().catch((cause) => toast.error(cause.message))])
  } else if (result.status === 'failed') {
    error.value = result.message || t('chatgpt.failed')
  }
}

function poll(login: LoginFlow) {
  timer = setTimeout(async () => {
    const { flowId } = login
    try {
      await settle(flowId, await call<LoginStatus>('chatgpt.auth.status', { flowId }))
    } catch {
      // A temporary disconnect must not consume an otherwise valid callback.
      if (Date.now() >= login.expiresAt) await settle(flowId, { status: 'expired' })
    }
    if (!stopped && flow.value?.flowId === flowId) poll(login)
  }, 1500)
}

function start(accountId?: string) {
  return run(async () => {
    const login = await call<LoginFlow>('chatgpt.auth.start', accountId ? { accountId } : {})
    if (stopped) {
      await call('chatgpt.auth.cancel', { flowId: login.flowId })
      return
    }
    revokeWarning.value = false
    flow.value = login
    clearTimeout(timer)
    poll(login)
  })
}

function finish(action: 'complete' | 'cancel') {
  if (!flow.value) return
  const { flowId } = flow.value
  return run(async () => {
    const result = action === 'complete'
      ? await call<LoginStatus>('chatgpt.auth.complete', { flowId, callbackUrl: callback.value.trim() })
      : await call<LoginStatus>('chatgpt.auth.cancel', { flowId })
    await settle(flowId, result)
  })
}

async function copyUrl() {
  if (!flow.value) return
  try {
    await navigator.clipboard.writeText(flow.value.authorizeUrl)
    toast.success(t('chatgpt.copied'))
  } catch {
    toast.warning(t('chatgpt.copyHint'))
  }
}

function activate(accountId: string) {
  return run(async () => {
    await call('chatgpt.accounts.activate', { accountId })
    revokeWarning.value = false
    await refresh()
  })
}

function logout(account: ChatGptAccountSummary) {
  expired.value = false
  confirm.warning({
    title: t('chatgpt.logout'),
    content: t('chatgpt.confirm', { name: account.label || account.email }),
    negativeText: t('common.cancel'),
    positiveText: t('chatgpt.logout'),
    onPositiveClick: () => run(async () => {
      const result = await call<{ revokedRemote: boolean }>('chatgpt.auth.logout', { accountId: account.accountId })
      revokeWarning.value = !result.revokedRemote
      await refresh()
    }),
  })
}

const off = on('providers/changed', refresh)
const offReconnect = on('connected', refresh)
onMounted(refresh)
onBeforeUnmount(() => {
  stopped = true
  clearTimeout(timer)
  off()
  offReconnect()
  if (flow.value) void call('chatgpt.auth.cancel', { flowId: flow.value.flowId }).catch(() => {})
})
</script>

<template>
  <section class="panel">
    <header>
      <h2><span :class="presetIcon('chatgpt', 'chatgpt')" aria-hidden="true" />{{ t('chatgpt.title') }}</h2>
      <a :href="usage" target="_blank" rel="noopener noreferrer">{{ t('chatgpt.usage') }} <span class="i-lucide-external-link" /></a>
      <Button v-if="!flow" type="primary" :disabled="busy" @click="start()">
        {{ list.accounts.length ? t('chatgpt.add') : t('chatgpt.continue') }}
      </Button>
    </header>
    <p v-if="!list.accounts.length">{{ t('chatgpt.empty') }}</p>

    <div v-if="flow" class="pending">
      <div class="actions">
        <a :href="flow.authorizeUrl" target="_blank" rel="noopener noreferrer">{{ t('chatgpt.open') }} <span class="i-lucide-external-link" /></a>
        <Button size="small" icon="i-lucide-copy" @click="copyUrl">{{ t('chatgpt.copy') }}</Button>
        <Button size="small" :disabled="busy" @click="finish('cancel')">{{ t('common.cancel') }}</Button>
      </div>
      <p>{{ t('chatgpt.manual') }}</p>
      <div class="actions">
        <Input
          v-model:value="callback" class="callback" autocomplete="off" spellcheck="false"
          :aria-label="t('chatgpt.callback')" :placeholder="t('chatgpt.callback')" :disabled="busy"
          @keydown.enter.prevent="callback.trim() && finish('complete')"
        />
        <Button type="primary" :disabled="busy || !callback.trim()" @click="finish('complete')">{{ t('chatgpt.complete') }}</Button>
      </div>
    </div>
    <Alert v-if="error" type="error" closable @close="error = ''">{{ error }}</Alert>
    <Alert v-if="expired" type="warning" closable @close="expired = false">{{ t('chatgpt.expired') }}</Alert>
    <Alert v-if="revokeWarning" type="warning" closable @close="revokeWarning = false">
      {{ t('chatgpt.revokeFailed') }} <a :href="usage" target="_blank" rel="noopener noreferrer">{{ t('chatgpt.usage') }}</a>
    </Alert>
    <Alert v-if="showProviderHint && list.accounts.length > 0 && !data.providers.some((p) => p.type === 'chatgpt')" type="info">
      <div class="actions">
        <span>{{ t('chatgpt.noProviderHint') }}</span>
        <Button size="small" type="primary" secondary @click="emit('createProvider')">{{ t('chatgpt.addProvider') }}</Button>
      </div>
    </Alert>

    <article v-for="account in list.accounts" :key="account.accountId">
      <div class="account">
        <div class="identity">
          <div class="actions">
            <strong>{{ account.email || account.label }}</strong>
            <Tag v-if="account.accountId === list.activeAccountId" type="primary" size="small">{{ t('chatgpt.current') }}</Tag>
            <ChatGptStatusTag :status="account.status" />
          </div>
          <p>
            <template v-if="account.email && account.label !== `${account.email} (${account.accountId.slice(0, 8)})`">{{ account.label }} · </template>
            <span class="mono">{{ account.accountId.slice(0, 8) }}</span>
          </p>
        </div>
        <div class="actions">
          <Button v-if="account.accountId !== list.activeAccountId" size="small" :disabled="busy || !!flow" @click="activate(account.accountId)">
            {{ t('chatgpt.activate') }}
          </Button>
          <Button size="small" :disabled="busy || !!flow" @click="start(account.accountId)">{{ t('chatgpt.reauth') }}</Button>
          <Button size="small" type="error" quaternary :disabled="busy || !!flow" @click="logout(account)">{{ t('chatgpt.logout') }}</Button>
        </div>
      </div>
      <Alert v-if="account.status === 'plan_usage_disabled' || account.status === 'quota_exhausted'" :type="account.status === 'plan_usage_disabled' ? 'warning' : 'error'">
        {{ account.status === 'plan_usage_disabled' ? t('chatgpt.scope') : t('chatgpt.quota') }}
        <a :href="usage" target="_blank" rel="noopener noreferrer">{{ t('chatgpt.usage') }}</a>
      </Alert>
      <Alert v-else-if="account.status === 'account_ineligible'" type="error">
        {{ account.statusDetail || t('chatgpt.ineligible') }}
      </Alert>
    </article>
  </section>
</template>

<style scoped>
.panel, article, .pending {
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow-wrap: anywhere;
}
.panel {
  padding: 16px;
  margin-bottom: 18px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--s1);
}
header, h2, .account, .actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
header, .account { gap: 12px; }
h2 { margin: 0 auto 0 0; font-size: 16px; font-weight: 600; }
h2 span { font-size: 22px; }
a { color: var(--primary); font-size: 13px; text-decoration: underline; text-underline-offset: 3px; }
p { margin: 0; color: var(--fg2); font-size: 13px; line-height: 1.55; }
article { border-top: 1px solid var(--line); padding-top: 12px; }
.identity { flex: 1 1 290px; min-width: 0; }
.identity p { margin-top: 3px; }
.pending { padding: 12px; border-radius: var(--radius-sm); background: var(--s2); }
.callback { flex: 1 1 250px; min-width: 0; }
</style>
