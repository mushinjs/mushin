import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'

/** The version of this package (used as offline fallback when the registry cannot be reached). */
export const VERSION: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

export type PackageManager = 'npm' | 'pnpm'

/** The package manager that ran `npm create` / `pnpm create`, from the user agent it sets. */
export function detectPackageManager(userAgent = process.env.npm_config_user_agent ?? ''): PackageManager {
  return userAgent.startsWith('pnpm') ? 'pnpm' : 'npm'
}

/** Caret ranges accept patch updates within each 0.x minor. */
export function dependencyRange(version = VERSION) {
  return version.startsWith('^') || version.startsWith('~') ? version : `^${version}`
}

/** The registry the package manager that ran this installs from, which npm and pnpm pass on in the environment. */
export function registryUrl(env: NodeJS.ProcessEnv = process.env) {
  return (env.npm_config_registry || 'https://registry.npmjs.org/').replace(/\/?$/, '/')
}

/** The versions of a package and its dist-tags, from the abbreviated document npm installs from. */
export type Packument = { tags: Record<string, string>; versions: string[] }

export async function fetchPackument(name: string, registry = registryUrl()): Promise<Packument> {
  const response = await fetch(registry + name.replace('/', '%2F'), {
    headers: { accept: 'application/vnd.npm.install-v1+json' },
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`${registry} answered ${response.status} for ${name}`)
  const doc = (await response.json()) as { 'dist-tags'?: Record<string, string>; versions?: Record<string, unknown> }
  return { tags: doc['dist-tags'] ?? {}, versions: Object.keys(doc.versions ?? {}) }
}

/** Orders two semver versions. */
export function compareVersions(a: string, b: string) {
  const parse = (version: string) => {
    const [core = '', pre] = version.split(/-(.*)/s)
    return { core: core.split('.').map(Number), pre: pre?.split('.') }
  }
  const x = parse(a)
  const y = parse(b)
  for (let i = 0; i < 3; i++) if ((x.core[i] ?? 0) !== (y.core[i] ?? 0)) return (x.core[i] ?? 0) - (y.core[i] ?? 0)
  if (!x.pre || !y.pre) return x.pre ? -1 : y.pre ? 1 : 0
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i]
    const q = y.pre[i]
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1
    if (p === q) continue
    const numeric = /^\d+$/.test(p) && /^\d+$/.test(q)
    return numeric ? (BigInt(p) > BigInt(q) ? 1 : -1) : p < q ? -1 : 1
  }
  return 0
}

/** Core packages that share one version and must both exist at the resolved version. */
export const APP_PACKAGES = ['@mushinjs/cli', '@mushinjs/core'] as const

/**
 * Minimal official plugins pre-installed in a new app: just enough to boot the dashboard and
 * install every other feature, adapter or provider on demand from the market.
 */
export const DEFAULT_PLUGINS = [
  '@mushinjs/plugin-storage',
  '@mushinjs/plugin-console',
  '@mushinjs/plugin-market',
] as const

// Plugins have independent versions. A new CLI release does not imply a new storage or market release.
const pluginFloor = '0.4.0'

/**
 * Resolves the latest published versions of the core packages (`@mushinjs/cli` + `@mushinjs/core`, which share
 * a version) and each minimal default plugin independently. When offline, use the CLI fallback
 * and the first compatible release of the default plugins.
 */
export async function resolveVersions(options: { version?: string; packument?: (name: string) => Promise<Packument> } = {}) {
  const fallback = options.version ?? VERSION
  // Older 1.x releases sort above the active 0.x line. A stale mirror must not mix the two.
  const onActiveLine = (v: string) => !fallback.startsWith('0.') ||
    (v.startsWith('0.') && compareVersions(v, pluginFloor) >= 0)
  const newest = (versions: string[]) => versions.filter((v) => !v.includes('-') && onActiveLine(v)).sort(compareVersions).at(-1)
  const lookup = options.packument ?? ((name: string) => fetchPackument(name))
  const warnings: string[] = []
  let coreDocs: Packument[]
  try {
    coreDocs = await Promise.all(APP_PACKAGES.map((name) => lookup(name)))
  } catch (error) {
    return {
      version: fallback,
      plugins: Object.fromEntries(DEFAULT_PLUGINS.map((name) => [name, pluginFloor])),
      warning: `Could not check the versions on the registry (${(error as Error).message}); using ${fallback}.`,
    }
  }
  const everywhere = (candidate?: string) => !!candidate && onActiveLine(candidate) && coreDocs.every((doc) => doc.versions.includes(candidate))
  const cliLatest = coreDocs[0]!.tags.latest
  let coreVersion: string | undefined
  if (everywhere(cliLatest)) coreVersion = cliLatest
  else if (everywhere(fallback)) {
    coreVersion = fallback
    if (cliLatest && cliLatest !== fallback) {
      warnings.push(`Mushin.js ${cliLatest} is not fully published on the registry; using ${fallback} instead.`)
    }
  } else {
    // Pick the newest version present in both core packages.
    coreVersion = newest(coreDocs[0]!.versions.filter(everywhere))
    if (coreVersion) {
      warnings.push(`Mushin.js ${cliLatest ?? fallback} is not fully published on the registry; using ${coreVersion} instead.`)
    }
  }
  if (!coreVersion) {
    throw new Error(`No published version of ${APP_PACKAGES.join(' and ')} was found on the registry.`)
  }

  const plugins: Record<string, string> = {}
  await Promise.all(DEFAULT_PLUGINS.map(async (name) => {
    try {
      const doc = await lookup(name)
      const latest = doc.tags.latest
      plugins[name] = latest && onActiveLine(latest) ? latest : newest(doc.versions) ?? pluginFloor
    } catch {
      plugins[name] = pluginFloor
    }
  }))
  return { version: coreVersion, plugins, ...(warnings.length ? { warning: warnings.join(' ') } : {}) }
}

/** Resolves the Mushin.js core version from the registry (`latest` tag). */
export async function resolveVersion(options: { version?: string; packument?: (name: string) => Promise<Packument> } = {}) {
  const { version, warning } = await resolveVersions(options)
  return warning ? { version, warning } : { version }
}

/** A package name made from a folder name: `My Bot` gives `my-bot`. */
export function packageName(dir: string) {
  const name = basename(resolve(dir)).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[._-]+|-+$/g, '')
  return name || 'mushin-app'
}

/** The files of a new app, by path relative to its folder. */
export function appFiles(
  name: string,
  version = VERSION,
  packageManager: PackageManager = 'npm',
  pluginVersions: Record<string, string> = {},
): Record<string, string> {
  const range = dependencyRange(version)
  const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
  const dependencies: Record<string, string> = {
    '@mushinjs/cli': range,
    // Local plugins in plugins/ import it; with pnpm they only see the app's own dependencies.
    '@mushinjs/core': range,
    ...Object.fromEntries(DEFAULT_PLUGINS.map((pkg) => [pkg, dependencyRange(pluginVersions[pkg] ?? pluginFloor)])),
  }
  return {
    'package.json': json({
      name,
      private: true,
      type: 'module',
      scripts: {
        start: 'mushin start',
        upgrade: 'mushin upgrade',
        typecheck: 'tsc',
      },
      dependencies,
      devDependencies: {
        '@types/node': '^22.13.0',
        typescript: '^6.0.3',
      },
      engines: { node: '>=22.13' },
    }),
    'tsconfig.json': json({
      compilerOptions: {
        target: 'es2023',
        lib: ['es2023'],
        module: 'preserve',
        moduleResolution: 'bundler',
        types: ['node'],
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        isolatedModules: true,
        verbatimModuleSyntax: true,
      },
      include: ['plugins/*/src'],
    }),
    '.gitignore': [
      'node_modules/',
      '# Secrets: keys, tokens. Never commit or share this file.',
      '.env',
      '# Written by Mushin.js. Back up data/; cache/ and logs/ can be deleted.',
      'data/',
      'cache/',
      'logs/',
      '',
    ].join('\n'),
    // Connects the AI tool opened in this folder to the running Mushin.js; the token stays in .env.
    '.mcp.json': json({
      mcpServers: {
        mushin: { type: 'stdio', command: 'node', args: ['node_modules/@mushinjs/cli/bin/mushin.js', 'mcp'] },
      },
    }),
    'plugins/.gitkeep': '',
    'skills/.gitkeep': '',
    ...(packageManager === 'pnpm' ? { 'pnpm-workspace.yaml': PNPM_SETTINGS } : {}),
  }
}

/**
 * pnpm runs no install scripts it was not told about, and stops the install over them. esbuild (through tsx,
 * for TypeScript plugins) needs its script; ssh2 (the terminal plugin) works without its optional native parts.
 */
const PNPM_SETTINGS = `allowBuilds:
  esbuild: true
  cpu-features: false
  ssh2: false
`

/** Writes a new app into `dir`, which must be missing or empty. */
export async function createApp(
  dir: string,
  options: { version?: string; plugins?: Record<string, string>; packageManager?: PackageManager } = {},
) {
  const target = resolve(dir)
  const existing = await readdir(target).catch(() => [] as string[])
  if (existing.length) throw new Error(`${target} is not empty. Choose a new folder name.`)
  const files = appFiles(packageName(target), options.version, options.packageManager, options.plugins)
  for (const [path, content] of Object.entries(files)) {
    const file = join(target, path)
    await mkdir(join(file, '..'), { recursive: true })
    await writeFile(file, content)
  }
  return { dir: target, files: Object.keys(files) }
}

/** Runs the CLI that was just installed in the app. */
function mushin(dir: string, args: string[]) {
  return new Promise<void>((done, reject) => {
    const bin = join(dir, 'node_modules', '@mushinjs', 'cli', 'bin', 'mushin.js')
    const child = spawn(process.execPath, [bin, ...args, '--dir', dir], { cwd: dir, stdio: 'inherit' })
    child.on('error', reject)
    child.on('exit', (code) => (code ? reject(new Error(`mushin ${args[0]} exited with ${code}`)) : done()))
  })
}

/** Puts the official skills into the app. */
export function addSkills(dir: string) {
  return mushin(dir, ['skills'])
}

/**
 * Writes the guide for coding agents (AGENTS.md, CLAUDE.md and the like). Without `files` the CLI asks which
 * ones in a terminal, and picks AGENTS.md and CLAUDE.md otherwise.
 */
export function addAgentFiles(dir: string, files?: string) {
  return mushin(dir, files === undefined ? ['agents'] : ['agents', '--files', files])
}

/** Runs the package manager's install in the app folder, with its output shown. */
export function install(dir: string, packageManager: PackageManager) {
  return new Promise<void>((done, reject) => {
    // npm and pnpm are .cmd files on Windows, which only start through a shell.
    const child = spawn(packageManager, ['install'], { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' })
    child.on('error', reject)
    child.on('exit', (code) => (code ? reject(new Error(`${packageManager} install exited with ${code}`)) : done()))
  })
}
