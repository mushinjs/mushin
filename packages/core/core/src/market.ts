/**
 * The plugin market: the index format the dashboard reads (published by the mushinjs/market repository, whose
 * generator keeps a copy of these types), and the same entries worked out straight from the npm registry when no
 * index can be read. Which version of a plugin runs on this Mushin.js comes from its `mushin.requires.mushin`.
 */
import { isDeprecatedOfficialPackage, type LocalizedText } from './manifest'
import { type Fetch, isNewer } from './packages'
import { satisfies } from './semver'

/** The keyword every Mushin.js plugin package carries. */
export const MARKET_KEYWORD = 'mushin-plugin'

/** The index the dashboard reads first; mirrors can be added in the market settings. */
export const DEFAULT_MARKET_INDEXES = ['https://mushinjs.github.io/market/index.json']

/** A registry mirror people in China often use. */
export const NPMMIRROR_REGISTRY = 'https://registry.npmmirror.com/'

/** One published version, with the Mushin.js versions it runs on. */
export interface MarketVersion {
  version: string
  /** Its `mushin.requires.mushin` range. */
  mushin?: string
  time?: string
  deprecated?: boolean
}

/** One plugin package in the market. */
export interface MarketEntry {
  name: string
  displayName?: LocalizedText
  description?: LocalizedText
  kind: 'app' | 'bot'
  category?: string
  platforms?: string[]
  requires?: { mushin?: string; plugins?: Record<string, string> }
  optional?: { mushin?: string; plugins?: Record<string, string> }
  /** The latest version. */
  version: string
  /** The `next` dist-tag, when newer than latest. */
  next?: string
  /** Recent versions, newest first, for picking one that runs on this Mushin.js. */
  versions?: MarketVersion[]
  /** Downloads in the last week. Older indexes only: npm's search reported it, and too high. */
  downloads?: number
  /** Downloads in the last 30 days, from npmmirror (whole days, UTC), as Koishi's market counts them. */
  monthlyDownloads?: { count: number; source: 'npmmirror'; from: string; to: string }
  /** When the latest version was published. */
  updatedAt?: string
  license?: string
  repository?: string
  homepage?: string
  /** Who published the latest version (an npm user, or "GitHub Actions" with trusted publishing). */
  publisher?: string
  /** Published from a CI workflow with npm Trusted Publishing, so the code matches its repository. */
  trusted?: boolean
  /** An `@mushinjs/*` package. */
  official?: boolean
  /** On the market's picked list. */
  curated?: boolean
  /** The start of its README, in Markdown. */
  readme?: string
  /** An icon: an image address, or the inside of a 24×24 SVG. */
  icon?: string
  keywords?: string[]
}

export interface MarketIndex {
  /** The format version; this file reads 1. */
  format: 1
  generatedAt: string
  packages: MarketEntry[]
}

/** Whether a document is a market index this version can read. */
export function isMarketIndex(value: unknown): value is MarketIndex {
  const index = value as MarketIndex
  return !!index && typeof index === 'object' && index.format === 1 && Array.isArray(index.packages)
    && index.packages.every((entry) => entry && typeof entry.name === 'string' && typeof entry.version === 'string')
}

// ---- which version runs here ----

export interface VersionChoice {
  /** The newest version that runs on this Mushin.js, if any. */
  version?: string
  /** The latest version, when it is not the one chosen. */
  latest: string
  /** The range the latest version needs, when no version runs here. */
  needs?: string
}

/** The newest version of an entry that runs on `mushinVersion`; deprecated versions are left out. */
export function chooseVersion(entry: Pick<MarketEntry, 'version' | 'versions' | 'requires'>, mushinVersion: string): VersionChoice {
  const versions: MarketVersion[] = entry.versions?.length ? entry.versions : [{ version: entry.version, mushin: entry.requires?.mushin }]
  const usable = versions.filter((item) => !item.deprecated).sort((a, b) => (isNewer(a.version, b.version) ? -1 : isNewer(b.version, a.version) ? 1 : 0))
  const fits = usable.find((item) => !item.mushin || satisfies(mushinVersion, item.mushin))
  if (fits) return { version: fits.version, latest: entry.version }
  return { latest: entry.version, needs: versions.find((item) => item.version === entry.version)?.mushin ?? entry.requires?.mushin }
}

// ---- straight from npm ----

/** A package.json of a published version, as far as the market reads it. */
interface VersionDoc {
  name: string
  version: string
  description?: string
  license?: string
  repository?: string | { url?: string }
  homepage?: string
  keywords?: string[]
  deprecated?: string
  mushin?: Partial<MarketEntry> & { kind?: 'app' | 'bot' }
  _npmUser?: { name?: string }
}

/** One result of the registry's search endpoint. */
interface SearchObject {
  package: { name: string; version: string; description?: string; date?: string; publisher?: { username?: string; trustedPublisher?: unknown }; links?: { repository?: string; homepage?: string } }
  downloads?: { weekly?: number }
}

const repoUrl = (repository: VersionDoc['repository']) => {
  const url = typeof repository === 'string' ? repository : repository?.url
  return url?.replace(/^git\+/, '').replace(/\.git$/, '')
}

/** A market entry from a package's version document (and its search result, for downloads and the publisher). */
export function entryFromVersion(doc: VersionDoc, found?: SearchObject): MarketEntry | undefined {
  const manifest = doc.mushin
  if (!manifest || doc.deprecated || isDeprecatedOfficialPackage(doc.name)) return undefined
  const kind = manifest.kind === 'bot' ? 'bot' : 'app'
  const publisher = found?.package.publisher
  return {
    name: doc.name,
    displayName: manifest.displayName,
    description: manifest.description ?? doc.description,
    kind,
    category: manifest.category,
    platforms: manifest.platforms,
    requires: manifest.requires,
    optional: manifest.optional,
    version: doc.version,
    versions: [{ version: doc.version, mushin: manifest.requires?.mushin }],
    updatedAt: found?.package.date,
    license: doc.license,
    repository: repoUrl(doc.repository) ?? found?.package.links?.repository,
    homepage: doc.homepage ?? found?.package.links?.homepage,
    publisher: publisher?.username ?? doc._npmUser?.name,
    trusted: !!publisher?.trustedPublisher,
    official: doc.name.startsWith('@mushinjs/'),
    keywords: doc.keywords,
    icon: typeof manifest.icon === 'string' ? manifest.icon : undefined,
  }
}

const base = (registry: string) => registry.replace(/\/?$/, '/')
const encode = (name: string) => name.replace('/', '%2F')

async function getJson(fetcher: Fetch, url: string) {
  const response = await fetcher(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  return response.json()
}

/** npmmirror's download counts by day, which the market index uses too. */
export const MIRROR_DOWNLOADS_API = 'https://registry.npmmirror.com/downloads/range/'

/** The `days` whole days before today (UTC), as the download APIs name dates. */
export function lastDays(days: number, now = new Date()) {
  const day = (offset: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - offset)).toISOString().slice(0, 10)
  return { from: day(days), to: day(1) }
}

/** A package's downloads from npmmirror over a range of days, summed; undefined when the mirror does not say. */
export async function mirrorDownloads(name: string, range: { from: string; to: string }, options: { fetch?: Fetch; api?: string } = {}) {
  try {
    const result = await getJson(options.fetch ?? (fetch as Fetch), `${base(options.api ?? MIRROR_DOWNLOADS_API)}${range.from}:${range.to}/${name}`)
    if (!Array.isArray(result?.downloads)) return undefined
    return (result.downloads as { downloads?: unknown }[]).reduce((sum, day) => sum + (Number(day?.downloads) || 0), 0)
  } catch {
    return undefined
  }
}

/** The downloads to show for an entry: the last 30 days from npmmirror, else an older index's weekly count. */
export function downloadsOf(entry: Pick<MarketEntry, 'downloads' | 'monthlyDownloads'>) {
  if (entry.monthlyDownloads) return { ...entry.monthlyDownloads, period: 'month' as const }
  if (entry.downloads !== undefined) return { count: entry.downloads, period: 'week' as const }
  return undefined
}

/**
 * The market worked out from the registry: every package with the `mushin-plugin` keyword, with the `mushin`
 * manifest of its latest version (search results do not carry it) and its downloads over the last 30 days from
 * npmmirror. Deprecated packages are left out.
 */
export async function searchRegistry(options: { registry: string; fetch?: Fetch; limit?: number; downloadsApi?: string }): Promise<MarketEntry[]> {
  const fetcher = options.fetch ?? (fetch as Fetch)
  const registry = base(options.registry)
  const found: SearchObject[] = []
  const size = 250
  for (let from = 0; from < (options.limit ?? 1000); from += size) {
    const page = await getJson(fetcher, `${registry}-/v1/search?text=keywords:${MARKET_KEYWORD}&size=${size}&from=${from}`)
    const objects = (page.objects ?? []) as SearchObject[]
    found.push(...objects)
    if (objects.length < size) break
  }
  const entries = await Promise.all(found.map(async (item) => {
    try {
      const doc = await getJson(fetcher, `${registry}${encode(item.package.name)}/latest`) as VersionDoc
      return entryFromVersion(doc, item)
    } catch {
      return undefined
    }
  }))
  const listed = entries.filter((entry): entry is MarketEntry => !!entry)
  // A few at a time; a count the mirror does not give is left out.
  const range = lastDays(30)
  for (let i = 0; i < listed.length; i += 8) {
    await Promise.all(listed.slice(i, i + 8).map(async (entry) => {
      const count = await mirrorDownloads(entry.name, range, { fetch: fetcher, api: options.downloadsApi })
      if (count !== undefined) entry.monthlyDownloads = { count, source: 'npmmirror', ...range }
    }))
  }
  return listed
}

/** The full registry document of a package: every version with its range, the dist-tags, and the README. */
export async function fetchPackageDetail(name: string, options: { registry: string; fetch?: Fetch }) {
  const doc = await getJson(options.fetch ?? (fetch as Fetch), `${base(options.registry)}${encode(name)}`)
  const versions: MarketVersion[] = Object.values<VersionDoc>(doc.versions ?? {})
    .map((item) => ({ version: item.version, mushin: item.mushin?.requires?.mushin, time: doc.time?.[item.version], ...(item.deprecated ? { deprecated: true } : {}) }))
    .sort((a, b) => (isNewer(a.version, b.version) ? -1 : 1))
  const tags = (doc['dist-tags'] ?? {}) as Record<string, string>
  const latest = doc.versions?.[tags.latest] as VersionDoc | undefined
  return { versions, tags, readme: typeof doc.readme === 'string' ? doc.readme : undefined, latest }
}

/** The plugins an entry needs that are not installed, which an install brings along. */
export function missingRequirements(entry: Pick<MarketEntry, 'requires'>, installed: (name: string) => boolean) {
  return Object.keys(entry.requires?.plugins ?? {}).filter((name) => !installed(name) && name !== '@cordisjs/plugin-server')
}
