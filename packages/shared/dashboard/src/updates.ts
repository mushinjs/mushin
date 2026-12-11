/**
 * Updates of Mushin.js and its plugins, shared by the sidebar, the Plugins page, the settings and the overlay shown
 * while the app restarts. The Updates plugin (plugin-market) does the work; without it there are none.
 */
import { computed, reactive } from 'vue'
import { call } from './api'

export interface PluginUpdateInfo {
  package: string
  current: string
  available?: string
  official?: boolean
  compatible: boolean
  requires?: string
  error?: string
}

export interface UpdatesInfo {
  checkedAt: number
  mode: 'app' | 'development'
  /** The registry that answered the last check. */
  registry?: string
  /** The proxy the check went through, and where it was found. */
  proxy?: { host: string; source: 'env' | 'npm' | 'system' }
  mushin?: { current: string; available?: string; packages: string[]; notesUrl: string; notes?: string }
  plugins: PluginUpdateInfo[]
  deprecated?: { package: string; replacement: string | null }[]
  error?: string
  /** The running version. */
  version: string
  /** Started by `mushin start`, so it can restart and update itself. */
  supervised: boolean
  /** Mushin.js checks by itself every six hours. */
  autoCheck?: boolean
  /** MUSHIN_UPDATE_CHECK=0 turned automatic checks off, so the setting cannot turn them on. */
  autoCheckEnv?: boolean
}

export interface UpgradeResultInfo {
  ok: boolean
  kind?: 'update' | 'install' | 'uninstall'
  remove?: string[]
  from: string
  to?: string
  version?: string
  packages: string[]
  error?: string
  log?: string
  time: number
  seen?: boolean
}

/** A restart or update in progress, from the moment it was asked for. */
export type ChangeKind = 'update' | 'restart' | 'install' | 'uninstall'

interface Pending {
  kind: ChangeKind
  time: number
  to?: string
  packages?: string[]
}

export const updates = reactive({
  info: undefined as UpdatesInfo | undefined,
  /** The Updates plugin answered, so updates can be shown at all. */
  available: false,
  checking: false,
  pending: undefined as Pending | undefined,
  /** What to show when the app is back, or an earlier result not seen yet. */
  result: undefined as { kind: ChangeKind; value?: UpgradeResultInfo } | undefined,
})

/** How many updates there are: Mushin.js counts once, each plugin once. */
export const updateCount = computed(() => {
  const info = updates.info
  if (!info || info.mode !== 'app') return 0
  return (info.mushin?.available ? 1 : 0) + info.plugins.filter((plugin) => plugin.available && plugin.compatible).length
})

export const pluginUpdate = (pkg: string) => updates.info?.plugins.find((plugin) => plugin.package === pkg)
/** A newer version of a plugin that runs on this Mushin.js; an incompatible one is shown only in its panel. */
export const usableUpdate = (pkg: string) => {
  const found = pluginUpdate(pkg)
  return found?.available && found.compatible ? found : undefined
}

export async function loadUpdates(refresh = false, retry = false) {
  updates.checking = refresh
  try {
    updates.info = await call<UpdatesInfo>('plugins.updates', retry ? { retry } : { refresh })
    updates.available = true
  } catch {
    updates.available = false
  } finally {
    updates.checking = false
  }
}

/** At most this often when the page comes back into view; the app asks the registry only when a check is due. */
const LOOK_AGAIN = 5 * 60_000
let lastLook = 0

/** Looks again when the page comes back into view, and right away when the network is back after a failed check. */
function watchPage() {
  const look = () => {
    if (document.visibilityState !== 'visible' || updates.pending || Date.now() - lastLook < LOOK_AGAIN) return
    lastLook = Date.now()
    void loadUpdates()
  }
  document.addEventListener('visibilitychange', look)
  window.addEventListener('focus', look)
  window.addEventListener('online', () => {
    if (updates.pending) return
    lastLook = Date.now()
    void loadUpdates(false, true)
  })
}

let loaded = false
/** Loads once per page load, and shows a result the app left from an update that finished while nobody looked. */
export function initUpdates() {
  if (loaded) return
  loaded = true
  lastLook = Date.now()
  watchPage()
  void loadUpdates()
  call<{ result: UpgradeResultInfo | null }>('system.updateResult')
    .then(({ result }) => {
      if (result && !result.seen && !updates.pending) updates.result = { kind: result.kind ?? 'update', value: result }
    })
    .catch(() => {})
}

export async function applyUpdates(packages: string[]) {
  const started = await call<{ time: number; to: string; packages: string[] }>('plugins.applyUpdates', { packages })
  updates.result = undefined
  updates.pending = { kind: 'update', time: started.time, to: started.to, packages: started.packages }
  void waitForApp()
}

export async function restartApp() {
  const started = await call<{ time: number }>('system.restart')
  updates.result = undefined
  updates.pending = { kind: 'restart', time: started.time }
  void waitForApp()
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Asks the app every two seconds until it is back: for an update, until it reports a result of this update (the
 * old app answers with an older one until it stops); for a restart, until it started after the request.
 */
export async function waitForApp() {
  const pending = updates.pending
  if (!pending) return
  const deadline = Date.now() + 15 * 60_000
  await sleep(1500)
  while (updates.pending === pending && Date.now() < deadline) {
    try {
      const answer = await call<{ result: UpgradeResultInfo | null; startedAt: number }>('system.updateResult')
      if (pending.kind === 'restart' && answer.startedAt > pending.time) break
      if (pending.kind !== 'restart' && answer.result && answer.result.time >= pending.time && answer.startedAt > pending.time) {
        updates.result = { kind: pending.kind, value: answer.result }
        break
      }
    } catch {}
    await sleep(2000)
  }
  if (updates.pending !== pending) return
  // A restart is done when the app is back; an update that never reported back says so.
  if (pending.kind === 'restart' || !updates.result) updates.result = { kind: pending.kind }
  updates.pending = undefined
}

/** Closes the result, and marks it seen so it does not show again. */
export function dismissResult() {
  updates.result = undefined
  call('system.updateResult', { seen: true }).catch(() => {})
  void loadUpdates()
}
