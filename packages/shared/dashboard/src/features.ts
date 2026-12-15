/**
 * Reactive status of installed plugins and the catalog of official optional adapters/providers,
 * so any dashboard page or wizard can guide the user to install or enable a missing feature in one click.
 */
import { reactive } from 'vue'
import { call, on } from './api'
import type { AppPlugin, LocalizedText } from './types'

export interface OfficialOption {
  id: string
  package: string
  displayName: LocalizedText
  description: LocalizedText
}

export const OFFICIAL_ADAPTERS: readonly OfficialOption[] = [
  {
    id: 'onebot',
    package: '@mushinjs/plugin-adapter-onebot',
    displayName: { en: 'OneBot 11 (QQ)', 'zh-CN': 'OneBot 11（QQ）' },
    description: { en: 'Connect NapCat, LLOneBot or other OneBot v11 implementations', 'zh-CN': '连接 NapCat、LLOneBot 等 OneBot v11 实现' },
  },
  {
    id: 'qq',
    package: '@mushinjs/plugin-adapter-qq',
    displayName: { en: 'QQ Official', 'zh-CN': 'QQ 官方机器人' },
    description: { en: 'Connect bots registered on the QQ Open Platform', 'zh-CN': '连接在 QQ 开放平台注册的官方机器人' },
  },
  {
    id: 'telegram',
    package: '@mushinjs/plugin-adapter-telegram',
    displayName: { en: 'Telegram', 'zh-CN': 'Telegram' },
    description: { en: 'Connect Telegram Bot API bots via polling or webhook', 'zh-CN': '通过长轮询或 Webhook 连接 Telegram 机器人' },
  },
  {
    id: 'discord',
    package: '@mushinjs/plugin-adapter-discord',
    displayName: { en: 'Discord', 'zh-CN': 'Discord' },
    description: { en: 'Connect Discord bots over Gateway', 'zh-CN': '通过 Gateway 连接 Discord 机器人' },
  },
  {
    id: 'kook',
    package: '@mushinjs/plugin-adapter-kook',
    displayName: { en: 'KOOK', 'zh-CN': 'KOOK（开黑啦）' },
    description: { en: 'Connect KOOK bots via WebSocket or webhook', 'zh-CN': '通过 WebSocket 或 Webhook 连接 KOOK 机器人' },
  },
]

export const OFFICIAL_PROVIDERS: readonly OfficialOption[] = [
  {
    id: 'chatgpt',
    package: '@mushinjs/plugin-provider-chatgpt',
    displayName: { en: 'ChatGPT subscription', 'zh-CN': 'ChatGPT 订阅' },
    description: { en: 'Sign in with ChatGPT to use your subscription', 'zh-CN': '登录 ChatGPT 账号并使用订阅额度' },
  },
  {
    id: 'openai',
    package: '@mushinjs/plugin-provider-openai',
    displayName: { en: 'OpenAI & Compatible', 'zh-CN': 'OpenAI 及兼容接口' },
    description: { en: 'OpenAI, DeepSeek, OpenRouter, Ollama, Azure OpenAI and more', 'zh-CN': 'OpenAI、DeepSeek、OpenRouter、Ollama、Azure OpenAI 等' },
  },
  {
    id: 'anthropic',
    package: '@mushinjs/plugin-provider-anthropic',
    displayName: { en: 'Anthropic Claude', 'zh-CN': 'Anthropic Claude' },
    description: { en: 'Claude Messages API and Anthropic-compatible endpoints', 'zh-CN': 'Claude 官方及兼容接口' },
  },
  {
    id: 'gemini',
    package: '@mushinjs/plugin-provider-gemini',
    displayName: { en: 'Google Gemini', 'zh-CN': 'Google Gemini' },
    description: { en: 'Native Google Gemini API (chat, tools, images, embeddings)', 'zh-CN': '原生 Google Gemini 接口' },
  },
  {
    id: 'typesafe',
    package: '@mushinjs/plugin-provider-typesafe',
    displayName: { en: 'TypeSafe', 'zh-CN': 'TypeSafe' },
    description: { en: 'TypeSafe Jev structured decision provider', 'zh-CN': 'TypeSafe 结构化决策模型接口' },
  },
]

export const pluginRegistry = reactive({
  plugins: [] as AppPlugin[],
  loaded: false,
})

let bound = false
let inflight: Promise<void> | undefined

export function refreshPluginRegistry() {
  if (!bound) {
    bound = true
    on('manager/changed', () => void refreshPluginRegistry())
  }
  inflight ??= call<AppPlugin[]>('plugins.list')
    .then((list) => {
      pluginRegistry.plugins = list
      pluginRegistry.loaded = true
    })
    .catch(() => {})
    .finally(() => (inflight = undefined))
  return inflight
}

export type FeatureState = 'loading' | 'active' | 'disabled' | 'not-installed'

export function featureState(pkg: string): FeatureState {
  if (!pluginRegistry.loaded) return 'loading'
  const found = pluginRegistry.plugins.find((item) => item.package === pkg)
  if (!found) return 'not-installed'
  return found.status === 'active' ? 'active' : 'disabled'
}
