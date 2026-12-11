import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { bypassesProxy, findProxy, firstThatAnswers, parseWindowsProxy, prefersMirror, proxyFetch, proxyUrl, updateNetwork, updateRegistries } from '../src/network'
import type { Fetch } from '../src/packages'

const REG = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7890
    ProxyOverride    REG_SZ    localhost;127.*;<local>
`

describe('registries', () => {
  it('asks npmmirror first in China and npm first elsewhere, after a registry the app names on purpose', () => {
    expect(prefersMirror('Asia/Shanghai')).toBe(true)
    expect(prefersMirror('Europe/Berlin')).toBe(false)
    expect(updateRegistries('https://registry.npmjs.org/', true)).toEqual(['https://registry.npmmirror.com/', 'https://registry.npmjs.org/'])
    expect(updateRegistries('https://registry.npmjs.org', false)).toEqual(['https://registry.npmjs.org/', 'https://registry.npmmirror.com/'])
    expect(updateRegistries('https://npm.example.com', true)).toEqual(['https://npm.example.com/', 'https://registry.npmmirror.com/', 'https://registry.npmjs.org/'])
    expect(updateRegistries('https://registry.npmmirror.com/', false)).toEqual(['https://registry.npmmirror.com/', 'https://registry.npmjs.org/'])
  })
})

describe('finding the proxy', () => {
  it('reads proxy URLs and leaves out SOCKS', () => {
    expect(proxyUrl('127.0.0.1:7890')).toBe('http://127.0.0.1:7890')
    expect(proxyUrl('http://user:pw@proxy:8080')).toBe('http://user:pw@proxy:8080')
    expect(proxyUrl('socks5://127.0.0.1:7891')).toBeUndefined()
    expect(proxyUrl('null')).toBeUndefined()
  })

  it('reads the Windows system proxy when it is turned on', () => {
    expect(parseWindowsProxy(REG)).toBe('http://127.0.0.1:7890')
    expect(parseWindowsProxy(REG.replace('0x1', '0x0'))).toBeUndefined()
    expect(parseWindowsProxy(REG.replace('127.0.0.1:7890', 'http=10.0.0.1:80;https=10.0.0.2:443;socks=10.0.0.3:1080'))).toBe('http://10.0.0.2:443')
  })

  it('takes the environment, then npm, then the system', async () => {
    const run = async (command: string) => (command === 'npm' ? 'https-proxy=null\nproxy=http://npm-proxy:3128\n' : REG)
    expect(await findProxy('.', { env: { HTTPS_PROXY: 'http://env-proxy:1' }, run, platform: 'win32' })).toEqual({ url: 'http://env-proxy:1', source: 'env' })
    expect(await findProxy('.', { env: {}, run, platform: 'win32' })).toEqual({ url: 'http://npm-proxy:3128', source: 'npm' })
    const noNpm = async (command: string) => (command === 'npm' ? 'https-proxy=null\nproxy=null\n' : REG)
    expect(await findProxy('.', { env: {}, run: noNpm, platform: 'win32' })).toEqual({ url: 'http://127.0.0.1:7890', source: 'system' })
    expect(await findProxy('.', { env: {}, run: noNpm, platform: 'linux' })).toBeUndefined()
  })

  it('keeps to NO_PROXY', () => {
    expect(bypassesProxy('https://registry.npmmirror.com/x', { NO_PROXY: '.npmmirror.com,localhost' })).toBe(true)
    expect(bypassesProxy('https://registry.npmjs.org/x', { NO_PROXY: 'npmmirror.com' })).toBe(false)
    expect(bypassesProxy('https://registry.npmjs.org/x', { no_proxy: '*' })).toBe(true)
  })
})

describe('fetching', () => {
  const ok = (body: unknown): Fetch => async () => ({ ok: true, status: 200, json: async () => body })
  const down: Fetch = async () => {
    throw new Error('ECONNREFUSED')
  }

  it('goes straight when the proxy cannot be reached, and takes an HTTP error as an answer', async () => {
    expect(await (await firstThatAnswers([down, ok('direct')])('https://x/')).json()).toBe('direct')
    const notFound: Fetch = async () => ({ ok: false, status: 404, json: async () => ({}) })
    expect((await firstThatAnswers([notFound, ok('direct')])('https://x/')).status).toBe(404)
    await expect(firstThatAnswers([down, down])('https://x/')).rejects.toThrow('ECONNREFUSED')
  })

  it('falls back to a straight request when the proxy it found is gone', async () => {
    const network = await updateNetwork('.', { env: { HTTPS_PROXY: 'http://127.0.0.1:1' }, direct: ok('direct'), run: async () => '' })
    expect(network.proxy).toEqual({ url: 'http://127.0.0.1:1', source: 'env' })
    expect(await (await network.fetch('https://registry.npmmirror.com/x')).json()).toBe('direct')
  })

  it('sends http requests through a proxy, with its credentials', async () => {
    const seen: { url?: string; auth?: string }[] = []
    // A tiny forward proxy: it answers for the target itself, as the target would.
    const proxy = createServer((req, res) => {
      seen.push({ url: req.url, auth: req.headers['proxy-authorization'] })
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ via: 'proxy' }))
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const { port } = proxy.address() as AddressInfo
    try {
      const response = await proxyFetch(`http://me:secret@127.0.0.1:${port}`)('http://registry.test/pkg')
      expect(response.ok).toBe(true)
      expect(await response.json()).toEqual({ via: 'proxy' })
      expect(seen[0]).toEqual({ url: 'http://registry.test/pkg', auth: `Basic ${Buffer.from('me:secret').toString('base64')}` })
    } finally {
      proxy.close()
    }
  })

  it('says when the proxy refuses a tunnel', async () => {
    const proxy = createServer()
    proxy.on('connect', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'))
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const { port } = proxy.address() as AddressInfo
    try {
      await expect(proxyFetch(`http://127.0.0.1:${port}`)('https://registry.test/pkg')).rejects.toThrow('HTTP 403')
    } finally {
      proxy.close()
    }
  })
})
