import { copyFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  appDependencies, appLockFile, checkUpdates, type Context, CORE_PACKAGES, type Fetch, isDeprecatedOfficialPackage,
  MUSHIN_VERSION, MushinError, readJsonFile, supervisor, UPDATE_CHECK_INTERVAL, type UpdateReport, upgradeDir,
  type UpgradePlan, type UpgradeResult, writeJsonFile, z,
} from '@mushinjs/core'
import type {} from '@mushinjs/plugin-storage'
import { defineMarket } from './market'

export const name = 'market'
export const inject = ['actions', 'storage']

interface Settings {
  /** Whether Mushin.js asks the registry by itself; checking from the dashboard works either way. */
  autoCheck: boolean
}

/** MUSHIN_UPDATE_CHECK=0 (or off, false, no) turns automatic checks off whatever the setting says, for CI and offline machines. */
export const autoCheckOffByEnv = (env: Record<string, string | undefined> = process.env) => /^(0|off|false|no)$/i.test(env.MUSHIN_UPDATE_CHECK?.trim() ?? '')

/** How long to wait after a check that could not reach any registry: sooner at first, then as usual. */
const RETRY_DELAYS = [5 * 60_000, 15 * 60_000, 60 * 60_000]

/** When the next automatic check is due after `report`, the `failures`-th failure in a row. */
export function nextCheckAt(report: UpdateReport | undefined, failures: number) {
  if (!report?.checkedAt) return 0
  const delay = report.error && !report.mushin ? RETRY_DELAYS[Math.min(Math.max(failures, 1), RETRY_DELAYS.length) - 1] ?? UPDATE_CHECK_INTERVAL : UPDATE_CHECK_INTERVAL
  return report.checkedAt + Math.min(delay, UPDATE_CHECK_INTERVAL)
}

const NO_SUPERVISOR = 'Restarting and updating from the dashboard need Mushin.js started with "mushin start" (without --no-supervisor), which keeps a small supervisor that installs while the app is stopped. Stop Mushin.js and start it again with "mushin start", or update by hand: stop it and run "mushin upgrade".'

/** The start of a release's notes on GitHub, for the update banner, through the same proxy as the check. */
async function releaseNotes(version: string, fetcher: Fetch) {
  const response = await fetcher(`https://api.github.com/repos/mushinjs/mushin/releases/tags/v${version}`, {
    headers: { accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) return undefined
  const body = String(((await response.json()) as { body?: string }).body ?? '').trim()
  return body.length > 1200 ? `${body.slice(0, 1200)}…` : body || undefined
}

export interface MarketOptions {
  /** For tests: the registry check, instead of asking npm. */
  check?: typeof checkUpdates
  /** For tests: the supervisor link. */
  link?: () => ReturnType<typeof supervisor>
  /** For tests: the app folder whose package.json is backed up. */
  baseDir?: string
  /** For tests: requests to the registry and the market index. */
  fetch?: Fetch
}

export function apply(ctx: Context, _config: unknown, options: MarketOptions = {}) {
  const logger = ctx.logger('market')
  const baseDir = options.baseDir ?? ctx.baseDir ?? process.cwd()
  const dirs = ctx.storage.dirs
  const dir = upgradeDir(dirs.data)
  const cacheFile = join(dirs.data, 'updates.json')
  const settingsFile = join(dirs.data, 'update-settings.json')
  const check = options.check ?? checkUpdates
  const link = options.link ?? supervisor

  let report: UpdateReport | undefined
  let checking: Promise<UpdateReport> | undefined
  /** Checks in a row that reached no registry, for retrying sooner. */
  let failures = 0
  /** What the log already said, so each new version is said once. */
  let announced = ''

  const settings = async (): Promise<Settings> => {
    const saved = await readJsonFile<{ autoCheck?: boolean }>(settingsFile)
    return { autoCheck: saved?.autoCheck ?? true }
  }
  const autoCheck = async () => !autoCheckOffByEnv() && (await settings()).autoCheck

  const coreSet = new Set<string>(CORE_PACKAGES)
  /** Configured plugins besides the app's own dependencies (excludes core and deprecated packages). */
  const configured = () => (ctx.get('manager')?.entries ?? [])
    .map((entry) => entry.package)
    .filter((pkg) => !coreSet.has(pkg) && !isDeprecatedOfficialPackage(pkg))

  /** One line in the terminal when there is something new to install. */
  function announce(value: UpdateReport) {
    if (value.mode !== 'app') return
    const mushin = value.mushin?.available
    const plugins = value.plugins.filter((plugin) => plugin.available && plugin.compatible).map((plugin) => `${plugin.package}@${plugin.available}`)
    const key = [mushin, ...plugins].join(' ')
    if (!key.trim() || key === announced) return
    announced = key
    const where = link() ? 'Update from the dashboard (Settings, Updates and restart)' : 'Stop Mushin.js and run "mushin upgrade"'
    if (mushin) logger.info('Mushin.js %s is available (this is %s). %s. Release notes: %s', mushin, MUSHIN_VERSION, where, value.mushin!.notesUrl)
    if (plugins.length) logger.info('Plugin updates are available: %s. Update them on the Plugins page of the dashboard.', plugins.join(', '))
  }

  async function refresh() {
    checking ??= (async () => {
      const next = await check({
        baseDir,
        version: MUSHIN_VERSION,
        extraPackages: configured(),
        notes: releaseNotes,
      })
      report = next
      failures = next.error && !next.mushin ? failures + 1 : 0
      await writeJsonFile(cacheFile, next).catch(() => {})
      if (next.error) logger.warn('could not check for updates: %s', next.error)
      announce(next)
      return next
    })().finally(() => (checking = undefined))
    return checking
  }

  /** Whether the app installs Mushin.js from npm, without asking the registry. */
  const mode = () => (Object.keys(appDependencies(baseDir) ?? {}).some((name) => name.startsWith('@mushinjs/')) ? 'app' : 'development')

  /**
   * The last report while it is recent enough, else a new one. With automatic checks off, only `force` asks the
   * registry; `retry` asks again now when the last check reached no registry (the network may be back).
   */
  async function current(force = false, retry = false) {
    report ??= await readJsonFile<UpdateReport>(cacheFile)
    if (force) return refresh()
    if (!await autoCheck()) return report ?? { checkedAt: 0, mode: mode(), plugins: [] } satisfies UpdateReport
    const failed = !!report?.error && !report.mushin
    if (report && Date.now() < nextCheckAt(report, failures) && !(retry && failed)) {
      announce(report)
      return report
    }
    return refresh()
  }

  /**
   * Hands an install, update or uninstall to the supervisor: writes the plan, backs up package.json and the lock
   * file for going back, and asks it to stop the app and do it.
   */
  async function startPlan(input: Pick<UpgradePlan, 'kind' | 'packages' | 'remove' | 'to'>) {
    const line = link()
    if (!line) throw new MushinError('unavailable', NO_SUPERVISOR)
    const plan: UpgradePlan = { ...input, from: MUSHIN_VERSION, to: input.to ?? MUSHIN_VERSION, time: Date.now(), dataDir: dirs.data, logsDir: dirs.logs }
    await mkdir(join(dir, 'backup'), { recursive: true })
    await copyFile(join(baseDir, 'package.json'), join(dir, 'backup', 'package.json'))
    const lock = appLockFile(baseDir)
    if (lock) await copyFile(lock, join(dir, 'backup', lock.endsWith('pnpm-lock.yaml') ? 'pnpm-lock.yaml' : 'package-lock.json'))
    await writeJsonFile(join(dir, 'plan.json'), plan)
    logger.info('%s: %s', plan.kind ?? 'update', [...plan.packages, ...(plan.remove ?? []).map((name) => `-${name}`)].join(' '))
    // Answer first, so the dashboard hears it before the app stops.
    setTimeout(() => line.send({ type: 'update', packages: plan.packages, dir }).catch((error) => logger.error('could not reach the supervisor: %s', error)), 300)
    return plan
  }

  defineMarket(ctx, { baseDir, dataDir: dirs.data, logsDir: dirs.logs, link, startPlan, afterChange: () => refresh().catch(() => {}), fetch: options.fetch })

  // At start (after the plugins settle), then every six hours. A minute's tick rather than a six-hour timer, so a
  // check that is due runs soon after the computer wakes, and one that failed is tried again sooner.
  ctx.effect(() => {
    const tick = () => current().catch((error) => logger.warn('update check failed: %s', error))
    const first = setTimeout(tick, 15_000)
    const timer = setInterval(tick, 60_000)
    first.unref?.()
    timer.unref?.()
    return () => {
      clearTimeout(first)
      clearInterval(timer)
    }
  })

  ctx.actions.define({
    name: 'plugins.updates',
    description: 'Newer versions of Mushin.js core (@mushinjs/cli + @mushinjs/core) and each installed plugin (official and third-party), with whether each runs on this version. Checked every six hours unless automatic checks are off; refresh asks the registry now. mode "development" means this copy runs from source and updates with git instead.',
    risk: 'read',
    input: z.object({
      refresh: z.boolean().optional().describe('Ask the registry now instead of using the last check'),
      retry: z.boolean().optional().describe('Ask again now if the last check could not reach the registry, such as when the network is back'),
    }),
    handler: async ({ refresh: force, retry }) => {
      const value = await current(!!force, !!retry)
      const { autoCheck: auto } = await settings()
      return { ...value, version: MUSHIN_VERSION, supervised: !!link(), autoCheck: auto && !autoCheckOffByEnv(), autoCheckEnv: autoCheckOffByEnv() }
    },
  })

  ctx.actions.define({
    name: 'system.updateChannel',
    description: 'Read or set the update settings: autoCheck controls whether Mushin.js checks for updates automatically every six hours.',
    risk: 'write',
    input: z.object({
      autoCheck: z.boolean().optional().describe('Check for updates by itself; off, it checks only when asked'),
    }),
    handler: async ({ autoCheck: auto }) => {
      if (auto !== undefined) {
        const before = await settings()
        await writeJsonFile(settingsFile, { autoCheck: auto })
        if (auto && !before.autoCheck) await current(false).catch(() => {})
      }
      return { ...await settings(), autoCheckEnv: autoCheckOffByEnv() }
    },
  })

  ctx.actions.define({
    name: 'plugins.applyUpdates',
    description: 'Install the selected updates and restart Mushin.js. Naming a core package (@mushinjs/cli or @mushinjs/core) updates Mushin.js core; each plugin package updates independently to its newest version. The app stops while it installs (bots go offline); if the new version does not start, everything goes back to how it was. system.updateResult says how it went.',
    risk: 'dangerous',
    input: z.object({ packages: z.array(z.string()).min(1).describe('Package names from plugins.updates') }),
    handler: async ({ packages }) => {
      const line = link()
      if (!line) throw new MushinError('unavailable', NO_SUPERVISOR)
      const value = await current()
      if (value.mode !== 'app') throw new MushinError('conflict', 'This copy of Mushin.js runs from source: update it with git pull, not from here.')
      const specs: string[] = []
      const remove: string[] = []
      let to = MUSHIN_VERSION
      if (packages.some((pkg) => coreSet.has(pkg))) {
        const available = value.mushin?.available
        if (!available) throw new MushinError('conflict', `Mushin.js ${MUSHIN_VERSION} is already the newest version`)
        specs.push(...value.mushin!.packages.map((pkg) => `${pkg}@${available}`))
        to = available
        // Clean up any deprecated official packages (such as @mushinjs/plugin-agent) alongside a core upgrade.
        for (const dep of value.deprecated ?? []) remove.push(dep.package)
      }
      for (const pkg of packages.filter((item) => !coreSet.has(item))) {
        if (isDeprecatedOfficialPackage(pkg)) continue
        const plugin = value.plugins.find((item) => item.package === pkg)
        if (!plugin?.available) throw new MushinError('invalid_input', `${pkg} has no update`)
        specs.push(`${pkg}@${plugin.available}`)
      }
      if (!specs.length && !remove.length) throw new MushinError('invalid_input', 'No valid updates selected')
      const plan = await startPlan({ kind: 'update', packages: specs, ...(remove.length ? { remove } : {}), to })
      return { started: true, time: plan.time, packages: specs, from: plan.from, to }
    },
  })

  ctx.actions.define({
    name: 'system.restart',
    description: 'Restart Mushin.js: every plugin and bot stops and starts again, on the same version. Bots are offline for a moment.',
    risk: 'dangerous',
    input: z.object({}),
    handler: async () => {
      const line = link()
      if (!line) throw new MushinError('unavailable', NO_SUPERVISOR)
      logger.info('restarting')
      setTimeout(() => line.send({ type: 'restart' }).catch((error) => logger.error('could not reach the supervisor: %s', error)), 300)
      return { restarting: true, time: Date.now() }
    },
  })

  ctx.actions.define({
    name: 'system.updateResult',
    description: 'How the last update went: whether it worked, the versions, the error and the log file. seen marks it as shown.',
    risk: 'read',
    input: z.object({ seen: z.boolean().optional() }),
    handler: async ({ seen }) => {
      const file = join(dir, 'result.json')
      const result = await readJsonFile<UpgradeResult>(file)
      if (result && seen && !result.seen) await writeJsonFile(file, { ...result, seen: true })
      return { result: result ?? null, version: MUSHIN_VERSION, startedAt: Date.now() - Math.round(process.uptime() * 1000) }
    },
  })
}
