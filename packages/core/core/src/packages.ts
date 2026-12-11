/**
 * The npm packages of a Mushin.js app: which ones it has, the commands that install them, and which newer versions
 * the registry offers. Only Node built-ins are used here, so the supervisor (which must not load any plugin) can
 * import this file on its own through `@mushinjs/core/system`.
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DEPRECATED_OFFICIAL_PACKAGES, isDeprecatedOfficialPackage } from './manifest'
import { proxyLabel, updateNetwork, updateRegistries } from './network'
import { compareVersions, parseVersion, satisfies } from './semver'

/** Core Mushin.js packages that share one version and always update together. */
export const CORE_PACKAGES = ['@mushinjs/cli', '@mushinjs/core'] as const

export type PackageManager = 'npm' | 'pnpm'

/** The registry npm uses when the app does not name another. */
export const DEFAULT_REGISTRY = 'https://registry.npmjs.org/'

/** Where the release notes of a Mushin.js version live. */
export const RELEASES_URL = 'https://github.com/mushinjs/mushin/releases'
export const CHANGELOG_URL = 'https://github.com/mushinjs/mushin/blob/main/packages/core/cli/CHANGELOG.md'

/** How often the registry is asked again. */
export const UPDATE_CHECK_INTERVAL = 6 * 60 * 60 * 1000

interface AppPackageJson {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

function readJsonSync<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return undefined
  }
}

/** The package manager an app uses, from its lock file. */
export function appPackageManager(baseDir: string): PackageManager {
  return existsSync(join(baseDir, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm'
}

/** The lock file of an app, if it has one. */
export function appLockFile(baseDir: string) {
  return ['pnpm-lock.yaml', 'package-lock.json'].map((name) => join(baseDir, name)).find((file) => existsSync(file))
}

/** Every package an app depends on, by name, with its range. */
export function appDependencies(baseDir: string): Record<string, string> | undefined {
  const pkg = readJsonSync<AppPackageJson>(join(baseDir, 'package.json'))
  return pkg ? { ...pkg.devDependencies, ...pkg.dependencies } : undefined
}

/** The `@mushinjs/*` packages an app depends on, excluding deprecated official packages. */
export async function appPackages(baseDir: string) {
  const deps = appDependencies(baseDir)
  if (!deps) return undefined
  return Object.keys(deps).filter((name) => name.startsWith('@mushinjs/') && !isDeprecatedOfficialPackage(name)).sort()
}

/** The dist-tag upgrades follow (always `latest`). */
export function upgradeTag(_version?: string) {
  return 'latest' as const
}

/** The command that installs `specs`, such as `@mushinjs/cli@0.4.0`. */
export function installCommand(packageManager: PackageManager, specs: string[]) {
  // Exact versions in package.json: an update or install is a decision, not a range for later installs to move.
  return packageManager === 'pnpm' ? ['pnpm', ['add', '--save-exact', ...specs]] as const : ['npm', ['install', '--save-exact', ...specs]] as const
}

/** The command that removes `names` from the app. */
export function uninstallCommand(packageManager: PackageManager, names: string[]) {
  return packageManager === 'pnpm' ? ['pnpm', ['remove', ...names]] as const : ['npm', ['uninstall', ...names]] as const
}

/** What `npm install` would do, from its dry run: packages it adds, changes and removes in node_modules. */
export interface InstallChanges {
  added: string[]
  changed: string[]
  removed: string[]
}

/**
 * Asks npm what an install or uninstall would change, without changing anything. Undefined for pnpm, or when
 * npm does not say: the caller then takes the careful way.
 */
export function previewInstall(baseDir: string, args: string[]): Promise<InstallChanges | undefined> {
  if (appPackageManager(baseDir) !== 'npm') return Promise.resolve(undefined)
  return new Promise((resolve) => {
    execFile('npm', [...args, '--dry-run', '--json', '--no-audit', '--no-fund'], { cwd: baseDir, shell: process.platform === 'win32', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      try {
        // npm prints a summary line ("add x 1.0.0") before the JSON; the lists are `add`, `change` and `remove`.
        const text = String(stdout)
        const result = JSON.parse(text.slice(text.indexOf('{')))
        type Item = { name?: string; from?: { name?: string }; to?: { name?: string } }
        const names = (list: unknown) => (Array.isArray(list) ? list.map((item: Item) => item?.name ?? item?.to?.name ?? item?.from?.name).filter((name): name is string => !!name) : [])
        if (!Array.isArray(result.add) && !Array.isArray(result.change) && !Array.isArray(result.remove)) return resolve(undefined)
        resolve({ added: names(result.add), changed: names(result.change), removed: names(result.remove) })
      } catch {
        resolve(undefined)
      }
      void error
    })
  })
}

/** The command that installs what package.json and the lock file say, after they were put back. */
export function reinstallCommand(packageManager: PackageManager) {
  return packageManager === 'pnpm' ? ['pnpm', ['install']] as const : ['npm', ['install']] as const
}

/** The command that installs `packages` at `tag`. */
export function upgradeCommand(packageManager: PackageManager, packages: string[], tag: string) {
  return installCommand(packageManager, packages.map((name) => `${name}@${tag}`))
}

export interface RunOptions {
  /** Called with each piece of output; without it the output goes to this terminal. */
  output?: (chunk: string) => void
}

export function run(command: string, args: readonly string[], cwd: string, options: RunOptions = {}) {
  return new Promise<void>((done, reject) => {
    // npm and pnpm are .cmd files on Windows, which only start through a shell.
    const child = spawn(command, args, {
      cwd,
      stdio: options.output ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      shell: process.platform === 'win32' && command !== process.execPath,
    })
    child.stdout?.on('data', (chunk: Buffer) => options.output!(chunk.toString()))
    child.stderr?.on('data', (chunk: Buffer) => options.output!(chunk.toString()))
    child.on('error', reject)
    child.on('exit', (code) => (code ? reject(new Error(`${command} ${args.join(' ')} exited with ${code}`)) : done()))
  })
}

// ---- the registry ----

const registries = new Map<string, Promise<string>>()

/** Forgets the registry asked before, after the app's .npmrc changed. */
export function forgetRegistry(baseDir: string) {
  registries.delete(baseDir)
}

/** The registry npm uses in the app's folder (its .npmrc, the user's, or the default), asked once per folder. */
export function registryUrl(baseDir: string): Promise<string> {
  let found = registries.get(baseDir)
  if (!found) {
    found = new Promise<string>((resolve) => {
      execFile('npm', ['config', 'get', 'registry'], { cwd: baseDir, shell: process.platform === 'win32', timeout: 15_000 }, (error, stdout) => {
        const value = String(stdout ?? '').trim()
        resolve(!error && /^https?:\/\//.test(value) ? value : DEFAULT_REGISTRY)
      })
    })
    registries.set(baseDir, found)
  }
  return found
}

export type Fetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>

const packageUrl = (registry: string, name: string, version?: string) =>
  `${registry.replace(/\/?$/, '/')}${name.replace('/', '%2F')}${version ? `/${encodeURIComponent(version)}` : ''}`

async function getJson(fetcher: Fetch, url: string, accept = 'application/json') {
  const response = await fetcher(url, { headers: { accept }, signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  return response.json()
}

/** A package's dist-tags and versions, from the abbreviated document npm itself installs from. */
export async function fetchDistTags(name: string, options: { registry: string; fetch?: Fetch }) {
  const doc = await getJson(options.fetch ?? (fetch as Fetch), packageUrl(options.registry, name), 'application/vnd.npm.install-v1+json')
  return { tags: (doc['dist-tags'] ?? {}) as Record<string, string>, versions: Object.keys(doc.versions ?? {}) }
}

/** The package.json of one published version, for its `mushin` manifest. */
export async function fetchVersion(name: string, version: string, options: { registry: string; fetch?: Fetch }) {
  return getJson(options.fetch ?? (fetch as Fetch), packageUrl(options.registry, name, version)) as Promise<{ version: string; mushin?: { requires?: { mushin?: string } } }>
}

/**
 * Compares two versions with their prerelease tags, as npm does: `0.4.0-next.2` < `0.4.0-next.10` < `0.4.0`.
 * (semver.ts ignores prerelease tags, which is right for dependency ranges but not for updates.)
 */
export function compareFullVersions(a: string, b: string) {
  const [coreA, preA] = splitVersion(a)
  const [coreB, preB] = splitVersion(b)
  const base = compareVersions(coreA, coreB)
  if (base || preA === preB) return base
  if (!preA) return 1
  if (!preB) return -1
  const partsA = preA.split('.')
  const partsB = preB.split('.')
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
    const x = partsA[i]
    const y = partsB[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const numeric = /^\d+$/.test(x) && /^\d+$/.test(y)
    return numeric ? (Number(x) < Number(y) ? -1 : 1) : x < y ? -1 : 1
  }
  return 0
}

function splitVersion(text: string) {
  const pre = /^[^-+]*-([^+]*)/.exec(text.trim())?.[1] ?? ''
  return [parseVersion(text)!, pre] as const
}

/** Whether `next` is a newer version than `current`. */
export function isNewer(next: string | undefined, current: string | undefined) {
  if (!next || !current || !parseVersion(next) || !parseVersion(current)) return false
  return compareFullVersions(next, current) > 0
}

// ---- checking for updates ----

export interface MushinUpdate {
  current: string
  /** The newer version on `latest`, when there is one. */
  available?: string
  /** The core packages the app lists (`@mushinjs/cli`, `@mushinjs/core`); they share one version. */
  packages: string[]
  notesUrl: string
  /** The start of the release notes, when the release has them. */
  notes?: string
}

export interface PluginUpdate {
  package: string
  current: string
  available?: string
  /** True for official `@mushinjs/*` plugins; false for third-party plugins. */
  official: boolean
  /** Whether the newer version runs on this Mushin.js version (or the available Mushin.js version when upgrading together). */
  compatible: boolean
  /** Its `mushin.requires.mushin` range. */
  requires?: string
  error?: string
}

export interface DeprecatedPackageInfo {
  package: string
  replacement: string | null
}

export interface UpdateReport {
  checkedAt: number
  /** `development`: the app does not install Mushin.js from npm (this repository), so nothing updates from here. */
  mode: 'app' | 'development'
  /** The registry that answered. */
  registry?: string
  /** The proxy the check went through, as host:port, and where it was found. */
  proxy?: { host: string; source: 'env' | 'npm' | 'system' }
  mushin?: MushinUpdate
  plugins: PluginUpdate[]
  /** Deprecated official packages still listed in package.json (e.g. `@mushinjs/plugin-agent`), skipped from updates. */
  deprecated?: DeprecatedPackageInfo[]
  error?: string
}

export interface CheckOptions {
  baseDir: string
  /** The running Mushin.js version. */
  version: string
  /** Installed plugins to check besides the app's dependencies, such as entries in the config. */
  extraPackages?: string[]
  fetch?: Fetch
  /** The one registry to ask. Without it: the app's npm registry if it names its own, then npmmirror and npm's. */
  registry?: string
  /** The registries to try in turn, instead of `registry`. */
  registries?: string[]
  /** Release notes of a version, when they can be had. */
  notes?: (version: string, fetch: Fetch) => Promise<string | undefined>
  now?: () => number
}

/** The installed version and manifest of a package in the app's node_modules. */
function installed(baseDir: string, name: string) {
  return readJsonSync<{ version?: string; mushin?: unknown }>(join(baseDir, 'node_modules', name, 'package.json'))
}

/**
 * Which newer versions the registry has: one for Mushin.js core (`@mushinjs/cli` + `@mushinjs/core`, which share
 * one version) and one per installed plugin (both official `@mushinjs/*` plugins and third-party plugins), with
 * whether each runs on this Mushin.js version. Deprecated official packages such as `@mushinjs/plugin-agent` are
 * skipped from update checks and reported under `deprecated`.
 */
export async function checkUpdates(options: CheckOptions): Promise<UpdateReport> {
  const now = options.now ?? Date.now
  const deps = appDependencies(options.baseDir) ?? {}
  const coreSet = new Set<string>(CORE_PACKAGES)
  const officialCore = Object.keys(deps).filter((name) => coreSet.has(name)).sort()
  if (!officialCore.length) return { checkedAt: now(), mode: 'development', plugins: [] }

  let fetcher = options.fetch
  let proxy: UpdateReport['proxy']
  if (!fetcher) {
    const network = await updateNetwork(options.baseDir)
    fetcher = network.fetch
    if (network.proxy) proxy = { host: proxyLabel(network.proxy.url), source: network.proxy.source }
  }
  const candidates = options.registries ?? (options.registry ? [options.registry] : updateRegistries(await registryUrl(options.baseDir)))
  const report: UpdateReport = { checkedAt: now(), mode: 'app', registry: candidates[0], plugins: [] }
  if (proxy) report.proxy = proxy

  // Record deprecated official packages still present in package.json so they never break update checks.
  const deprecated = Object.keys(deps)
    .filter((name) => isDeprecatedOfficialPackage(name))
    .sort()
    .map((name) => ({ package: name, replacement: DEPRECATED_OFFICIAL_PACKAGES[name] ?? null }))
  if (deprecated.length) report.deprecated = deprecated

  // The first registry that answers for @mushinjs/cli answers for the plugins too.
  let tags: Record<string, string> | undefined
  const failures: string[] = []
  for (const candidate of candidates) {
    try {
      tags = (await fetchDistTags('@mushinjs/cli', { registry: candidate, fetch: fetcher })).tags
      report.registry = candidate
      break
    } catch (error) {
      failures.push(candidates.length > 1 ? `${hostOf(candidate)}: ${(error as Error).message}` : (error as Error).message)
    }
  }
  const registry = report.registry!

  if (!tags) {
    report.error = failures.join('; ')
    // No registry answered: asking each again for every plugin would only wait out the same timeouts.
    return report
  }
  {
    const available = tags.latest
    const update: MushinUpdate = {
      current: options.version,
      packages: officialCore,
      notesUrl: CHANGELOG_URL,
    }
    if (isNewer(available, options.version)) {
      update.available = available
      if (!available!.includes('-')) update.notesUrl = `${RELEASES_URL}/tag/v${available}`
      update.notes = await options.notes?.(available!, fetcher).catch(() => undefined)
    }
    report.mushin = update
  }

  const pluginNames = new Set(
    [...Object.keys(deps), ...(options.extraPackages ?? [])].filter(
      (name) => !coreSet.has(name) && !name.startsWith('@cordisjs/') && !isDeprecatedOfficialPackage(name),
    ),
  )
  for (const name of [...pluginNames].sort()) {
    const pkg = installed(options.baseDir, name)
    if (!pkg?.mushin || !pkg.version) continue
    const entry: PluginUpdate = { package: name, current: pkg.version, official: name.startsWith('@mushinjs/'), compatible: true }
    try {
      const { tags } = await fetchDistTags(name, { registry, fetch: fetcher })
      if (isNewer(tags.latest, pkg.version)) {
        entry.available = tags.latest
        const doc = await fetchVersion(name, tags.latest!, { registry, fetch: fetcher })
        entry.requires = doc.mushin?.requires?.mushin
        entry.compatible = !entry.requires || satisfies(options.version, entry.requires)
      }
    } catch (error) {
      entry.error = (error as Error).message
    }
    report.plugins.push(entry)
  }
  return report
}

function hostOf(url: string) {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** How many updates a report offers: Mushin.js counts once. */
export function updateCount(report: UpdateReport | undefined) {
  if (!report || report.mode !== 'app') return 0
  return (report.mushin?.available ? 1 : 0) + report.plugins.filter((plugin) => plugin.available && plugin.compatible).length
}

// ---- the files of an update ----

/** What the app asks the supervisor to install, written before it stops. */
export interface UpgradePlan {
  /** `name@version` to install. */
  packages: string[]
  /** Package names to uninstall, before installing. */
  remove?: string[]
  /** What it is for the people reading the result: an update (the default), an install or an uninstall. */
  kind?: 'update' | 'install' | 'uninstall'
  from: string
  to?: string
  time: number
  /** The app's data folder, so a data migration of the new version can be undone. */
  dataDir: string
  logsDir: string
}

/** How the last update went, written by the supervisor and read by the app when it starts. */
export interface UpgradeResult {
  ok: boolean
  kind?: 'update' | 'install' | 'uninstall'
  remove?: string[]
  from: string
  to?: string
  /** The version that runs now. */
  version?: string
  packages: string[]
  error?: string
  log?: string
  time: number
  /** Set once the dashboard showed it. */
  seen?: boolean
}

/** The folder of update plans and results, inside the data folder. */
export const upgradeDir = (dataDir: string) => join(dataDir, '.upgrade')

export async function writeJsonFile(file: string, value: unknown) {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n')
  await rename(temp, file)
}

export async function readJsonFile<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch {
    return undefined
  }
}
