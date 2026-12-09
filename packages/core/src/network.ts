/**
 * How update checks reach the registry: through the proxy this computer uses (an environment variable, npm's own
 * setting, or the Windows system proxy), straight when that fails, and from the next registry when one cannot be
 * reached. Only Node built-ins are used here, like packages.ts, so the supervisor can import it too.
 */
import { execFile } from 'node:child_process'
import { type IncomingMessage, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect as tlsConnect } from 'node:tls'
import type { Fetch } from './packages'

/** npm's own registry. */
const NPMJS = 'https://registry.npmjs.org/'
/** A copy of it in China, which most people there reach faster. */
const MIRROR = 'https://registry.npmmirror.com/'

const slash = (url: string) => url.replace(/\/?$/, '/')

/** Time zones of mainland China, where npmmirror is usually the faster of the two. */
const CHINA_ZONES = new Set(['Asia/Shanghai', 'Asia/Chongqing', 'Asia/Chungking', 'Asia/Harbin', 'Asia/Urumqi', 'Asia/Kashgar', 'PRC'])

export function prefersMirror(timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  return CHINA_ZONES.has(timeZone)
}

/**
 * The registries an update check tries, in order: a registry the app's npm names on purpose first, then npmmirror and
 * npm's own (npmmirror first in China). Installing still uses the app's npm registry; this only asks for versions.
 */
export function updateRegistries(npmRegistry: string, mirrorFirst = prefersMirror()) {
  const own = slash(npmRegistry)
  const defaults = mirrorFirst ? [MIRROR, NPMJS] : [NPMJS, MIRROR]
  return [...new Set([own === NPMJS ? undefined : own, ...defaults].filter((url): url is string => !!url))]
}

// ---- finding the proxy ----

export interface ProxyInfo {
  /** An http:// proxy URL. */
  url: string
  /** Where it was found: an environment variable, npm's config, or the system setting (Windows). */
  source: 'env' | 'npm' | 'system'
}

/** `host:port` or a URL, as an http:// URL; undefined for SOCKS and anything else this cannot use. */
export function proxyUrl(value: string | undefined) {
  const text = value?.trim()
  if (!text || text === 'null' || text === 'undefined') return undefined
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`
  try {
    return new URL(url).protocol === 'http:' ? url : undefined
  } catch {
    return undefined
  }
}

/** The proxy from `reg query` of Internet Settings, when it is turned on. */
export function parseWindowsProxy(output: string) {
  const value = (name: string) => new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.*)$`, 'mi').exec(output)?.[1]?.trim()
  if (!/^0x0*1$/i.test(value('ProxyEnable') ?? '')) return undefined
  const server = value('ProxyServer')
  if (!server) return undefined
  // Either one proxy for everything, or `http=host:port;https=host:port;socks=host:port`.
  if (!server.includes('=')) return proxyUrl(server)
  const parts = Object.fromEntries(server.split(';').map((part) => part.split('=').map((item) => item.trim())))
  return proxyUrl(parts.https) ?? proxyUrl(parts.http)
}

const output = (command: string, args: string[], cwd?: string) =>
  new Promise<string>((resolve) => {
    // npm is a .cmd file on Windows, which only starts through a shell; the arguments here are fixed words.
    const shell = command === 'npm' && process.platform === 'win32'
    const done = (error: Error | null, stdout: string | Buffer) => resolve(error ? '' : String(stdout))
    if (shell) execFile([command, ...args].join(' '), { cwd, shell: true, timeout: 15_000, windowsHide: true }, done)
    else execFile(command, args, { cwd, timeout: 15_000, windowsHide: true }, done)
  })

export interface FindProxyOptions {
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  /** For tests: runs a command and gives its output. */
  run?: (command: string, args: string[]) => Promise<string>
}

/** The proxy this computer uses for https: HTTPS_PROXY and the like, npm's https-proxy or proxy, or the Windows system proxy. */
export async function findProxy(baseDir: string, options: FindProxyOptions = {}): Promise<ProxyInfo | undefined> {
  const env = options.env ?? process.env
  const run = options.run ?? ((command, args) => output(command, args, baseDir))
  const fromEnv = proxyUrl(env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy ?? env.ALL_PROXY ?? env.all_proxy)
  if (fromEnv) return { url: fromEnv, source: 'env' }
  // `npm config get a b` prints `a=value` lines.
  const npm = await run('npm', ['config', 'get', 'https-proxy', 'proxy'])
  const npmValue = (key: string) => new RegExp(`^${key}=(.*)$`, 'm').exec(npm)?.[1]
  const fromNpm = proxyUrl(npmValue('https-proxy')) ?? proxyUrl(npmValue('proxy'))
  if (fromNpm) return { url: fromNpm, source: 'npm' }
  if ((options.platform ?? process.platform) === 'win32') {
    const fromSystem = parseWindowsProxy(await run('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings']))
    if (fromSystem) return { url: fromSystem, source: 'system' }
  }
  return undefined
}

/** Whether NO_PROXY says to reach `url` without the proxy. */
export function bypassesProxy(url: string, env: Record<string, string | undefined> = process.env) {
  const list = (env.NO_PROXY ?? env.no_proxy ?? '').split(/[\s,]+/).filter(Boolean)
  const host = new URL(url).hostname.toLowerCase()
  return list.some((entry) => {
    if (entry === '*') return true
    const name = entry.toLowerCase().replace(/:\d+$/, '').replace(/^\*?\./, '')
    return host === name || host.endsWith(`.${name}`)
  })
}

/** A proxy URL for showing: the host and port, without a user name or password. */
export function proxyLabel(url: string) {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

// ---- fetching ----

type Response = Awaited<ReturnType<Fetch>>

/** A GET through an http:// proxy: CONNECT for https, an absolute URL for http. Follows a few redirects. */
export function proxyFetch(proxy: string): Fetch {
  const via = new URL(proxy)
  return (url, init) => getVia(via, new URL(url), init ?? {}, 0)
}

function getVia(via: URL, target: URL, init: { headers?: Record<string, string>; signal?: AbortSignal }, redirects: number): Promise<Response> {
  const auth = via.username ? { 'proxy-authorization': `Basic ${Buffer.from(`${decodeURIComponent(via.username)}:${decodeURIComponent(via.password)}`).toString('base64')}` } : {}
  const headers = { ...init.headers, 'user-agent': 'mushin-update-check', connection: 'close' }
  return new Promise<Response>((resolve, reject) => {
    const answer = (response: IncomingMessage) => {
      const status = response.statusCode ?? 0
      const location = response.headers.location
      if (status >= 300 && status < 400 && location && redirects < 5) {
        response.resume()
        return resolve(getVia(via, new URL(location, target), init, redirects + 1))
      }
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text) })
      })
    }
    const proxyPort = Number(via.port) || 80
    if (target.protocol === 'http:') {
      const request = httpRequest({ host: via.hostname, port: proxyPort, method: 'GET', path: target.href, headers: { ...headers, host: target.host, ...auth }, signal: init.signal }, answer)
      request.on('error', reject)
      return request.end()
    }
    const port = Number(target.port) || 443
    const tunnel = httpRequest({ host: via.hostname, port: proxyPort, method: 'CONNECT', path: `${target.hostname}:${port}`, headers: { host: `${target.hostname}:${port}`, ...auth }, signal: init.signal })
    tunnel.on('error', reject)
    tunnel.on('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy()
        return reject(new Error(`proxy ${via.host}: HTTP ${response.statusCode}`))
      }
      const request = httpsRequest({
        host: target.hostname,
        port,
        method: 'GET',
        path: `${target.pathname}${target.search}`,
        headers,
        signal: init.signal,
        agent: false,
        createConnection: () => tlsConnect({ socket, servername: target.hostname }),
      }, answer)
      request.on('error', reject)
      request.on('close', () => socket.destroy())
      request.end()
    })
    tunnel.end()
  })
}

/** Tries each way in turn until one gets an answer; an HTTP error is an answer, a network error is not. */
export function firstThatAnswers(fetchers: Fetch[]): Fetch {
  return async (url, init) => {
    let last: unknown
    for (const fetcher of fetchers) {
      if (init?.signal?.aborted) break
      try {
        return await fetcher(url, init)
      } catch (error) {
        last = error
      }
    }
    throw last ?? new Error(`${url}: aborted`)
  }
}

export interface UpdateNetwork {
  fetch: Fetch
  proxy?: ProxyInfo
}

/**
 * The fetch for update checks: through the proxy when there is one (and NO_PROXY does not say otherwise), straight
 * when the proxy cannot be reached, so a proxy that was turned off does not stop the check.
 */
export async function updateNetwork(baseDir: string, options: FindProxyOptions & { direct?: Fetch } = {}): Promise<UpdateNetwork> {
  const direct = options.direct ?? (fetch as Fetch)
  const proxy = await findProxy(baseDir, options).catch(() => undefined)
  if (!proxy) return { fetch: direct }
  const env = options.env ?? process.env
  const viaProxy = proxyFetch(proxy.url)
  return {
    proxy,
    fetch: (url, init) => (bypassesProxy(url, env) ? direct(url, init) : firstThatAnswers([viaProxy, direct])(url, init)),
  }
}
