import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { MCP_PATH, z } from '@mushinjs/core'
import type { Bridge, BridgeOptions, Message } from './mcp'
import { CLI_VERSION } from './scaffold'

const connectTool = {
  name: 'mushin_connect',
  title: 'Connect to Mushin.js',
  description: 'Check the connection to the local Mushin.js instance. If unpaired, show the user the exact link and code returned. Only the user can approve access in the dashboard.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
}
const requestSchema = z.object({
  code: z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/),
  ticket: z.string().min(16),
  link: z.string(),
  expiresAt: z.number().positive(),
  intervalMs: z.number().positive(),
})
const refreshSchema = z.string().regex(/^mcp_rt_[A-Za-z0-9._-]+$/)
const tokensSchema = z.object({
  accessToken: z.string().regex(/^mcp_at_[A-Za-z0-9._-]+$/),
  refreshToken: refreshSchema,
  expiresAt: z.number().positive(),
})
const versions = ['2025-06-18', '2025-03-26', '2024-11-05']

/** Restarting the server invalidates access tokens. Only known reads may be retried after renewal. */
const reads = new Set(['search_tools', 'bots.list', 'bots.get', 'flows.list', 'skills.list', 'skills.get'])
function canRetry(params: any) {
  let name = params?.name
  let input = params?.arguments
  while (name === 'call_tool') {
    name = input?.name
    input = input?.input
  }
  return typeof name === 'string' && reads.has(name.replaceAll('__', '.'))
}

function result(text: string, isError = false) {
  return { content: [{ type: 'text', text }], isError }
}

/** Only relay messages that are known to contain no credentials. */
class ConnectionFailure extends Error {}

function checkStatus(response: Response) {
  if (response.ok) return
  if (response.status === 404) throw new ConnectionFailure('MCP is disabled or missing. Enable it in the local dashboard, then call mushin_connect.')
  if (response.status === 429) throw new ConnectionFailure('Too many requests. Wait before trying again.')
  throw new ConnectionFailure(`Mushin.js returned HTTP ${response.status}. Check the MCP configuration.`)
}

/** Keep only the device refresh credential, outside both the project and the MCP client config. */
function deviceStore(base: string, client: string, dir = join(homedir(), '.mushin', 'mcp')) {
  const file = join(dir, createHash('sha256').update(base + '\n' + client).digest('hex') + '.json')
  const load = async () => {
    try {
      const stat = await lstat(file)
      if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077))) throw new Error()
      return refreshSchema.parse(JSON.parse(await readFile(file, 'utf8')).refreshToken)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      // A parse error can contain part of the secret.
      throw new ConnectionFailure('Cannot read the private Mushin device file. Check its permissions or use a new pairing configuration.')
    }
  }
  const save = async (refreshToken: string) => {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    if (!(await lstat(dir)).isDirectory()) throw new Error()
    if (process.platform !== 'win32') await chmod(dir, 0o700)
    const tmp = file + '.' + randomUUID()
    const handle = await open(tmp, 'wx', 0o600)
    try {
      try {
        await handle.writeFile(JSON.stringify({ refreshToken }) + '\n')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(tmp, file)
    } catch (error) {
      await unlink(tmp).catch(() => {})
      throw error
    }
  }
  return { load, save, clear: () => unlink(file).catch(() => {}) }
}

/** Paired mode uses only the given loopback origin, never the working directory's configuration. */
export async function pairedBridge(options: BridgeOptions, send: (message: unknown) => void): Promise<Bridge> {
  const { pair, client } = options
  if (!pair || !/^http:\/\/(?:127\.0\.0\.1|\[::1\]|localhost)(?::\d{1,5})?\/?$/.test(pair) ||
    !URL.canParse(pair) || !client || !/^[a-zA-Z0-9-]{16,128}$/.test(client) || options.port !== undefined) {
    throw new Error('Use mushin mcp --pair http://127.0.0.1:PORT --client <id> with the configuration from the local dashboard.')
  }
  const base = new URL(pair).origin
  const store = deviceStore(base, client, options.credentialDir)
  let refreshToken: string | undefined
  let credentials: z.infer<typeof tokensSchema> | undefined
  let refreshing: Promise<void> | undefined
  let starting: Promise<void> | undefined
  let pending: z.infer<typeof requestSchema> | undefined
  let timer: NodeJS.Timeout | undefined
  let notice: string | undefined
  let unavailable = false
  let clientName = 'MCP client'
  const stop = new AbortController()
  const changed = () => {
    if (!stop.signal.aborted) send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
  }

  const post = (path: string, body: Message | Record<string, unknown>, token?: string) => fetch(base + MCP_PATH + path, {
    method: 'POST',
    redirect: 'error',
    signal: path || body.method === 'tools/list' ? AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]) : stop.signal,
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
    },
    body: JSON.stringify(body),
  }).catch(() => { throw new ConnectionFailure(`Mushin.js is unavailable at ${base}. Start it and call mushin_connect to refresh tools.`) })

  // Only an outstanding code needs polling. A paired or disconnected client stays idle until used.
  const schedule = () => {
    if (!pending || stop.signal.aborted) return
    timer = setTimeout(poll, options.pollInterval ?? Math.max(500, pending.intervalMs))
    timer.unref()
  }
  const finish = (message?: string) => {
    pending = undefined
    unavailable = false
    notice = message
    changed()
  }
  async function poll() {
    if (!pending) return
    if (pending.expiresAt <= Date.now()) return finish('Pairing expired. Call mushin_connect for a new code.')
    try {
      const response = await post('/pair/poll', { ticket: pending.ticket })
      if (response.status >= 500 || response.status === 429) return schedule()
      if (!response.ok) return finish('Pairing is no longer available. Call mushin_connect for a new code.')
      const data = await response.json() as { status?: string }
      if (data.status === 'pending') return schedule()
      if (data.status === 'denied') return finish('Pairing was declined. Ask the user before requesting another code.')
      if (data.status !== 'approved') return finish('Pairing expired. Call mushin_connect for a new code.')
      const tokens = tokensSchema.safeParse(data)
      if (!tokens.success) return finish('Invalid pairing response. Check the Mushin.js version.')
      try {
        await store.save(tokens.data.refreshToken)
      } catch {
        return finish('Could not save the device credential. Check the user directory permissions and pair again.')
      }
      credentials = tokens.data
      refreshToken = credentials.refreshToken
      finish()
    } catch {
      // A brief network failure does not require a new code.
      schedule()
    }
  }
  async function start() {
    const response = await post('/pair/start', { client: clientName, device: hostname().slice(0, 80) })
    checkStatus(response)
    const request = requestSchema.parse(await response.json())
    if (request.link !== base + '/settings/agents#pair=' + request.code) throw new Error()
    pending = request
    schedule()
  }
  async function connect() {
    if (!pending && !notice) {
      starting ??= start().finally(() => { starting = undefined })
      await starting
    }
    if (!pending) {
      const message = notice
      notice = undefined
      return result(message ?? 'Call mushin_connect again to check the connection.', true)
    }
    // Only the short code/link go to the conversation. The private ticket stays inside this process.
    return result(JSON.stringify({ status: 'pending', link: pending.link, code: pending.code, expiresAt: pending.expiresAt }))
  }

  async function refresh() {
    // Another workspace of this client may have finished pairing while this one was idle.
    refreshToken ??= await store.load()
    if (!refreshToken) return
    const response = await post('/pair/refresh', { refreshToken })
    if (response.status === 401) {
      if (refreshToken === await store.load()) await store.clear()
      refreshToken = undefined
      credentials = undefined
      changed()
      return
    }
    checkStatus(response)
    const tokens = tokensSchema.parse(await response.json())
    if (tokens.refreshToken !== refreshToken) throw new Error()
    credentials = tokens
  }
  async function access(rejected?: string) {
    if (!pending && (!credentials || credentials.accessToken === rejected || credentials.expiresAt <= Date.now() + 5000)) {
      refreshing ??= refresh().finally(() => { refreshing = undefined })
      await refreshing
    }
    return credentials?.accessToken
  }

  async function forward(token: string, request: Message) {
    let response = await post('', request, token)
    if (response.status === 401) {
      const renewed = await access(token)
      if (!renewed) return
      if (request.method !== 'tools/list' && !canRetry(request.params)) {
        return { result: result('Authorization renewed. Verify the outcome before retrying this operation.', true) }
      }
      response = await post('', request, renewed)
    }
    checkStatus(response)
    // Some actions include logs or request metadata. Keep device credentials out of those too.
    const text = await response.text().catch(() => { throw new ConnectionFailure('MCP response interrupted.') })
    return JSON.parse(text.replace(/mcp_(?:at|rt|pair)_[A-Za-z0-9._-]+/g, '[redacted]'))
  }

  const handle: Bridge['handle'] = async (message) => {
    const { id, method, params } = message
    if (id == null || !method) return
    const reply = (result: unknown) => send({ jsonrpc: '2.0', id, result })
    const error = (code: number, message: string) => send({ jsonrpc: '2.0', id, error: { code, message } })
    if (method === 'initialize') {
      const name = params?.clientInfo?.name
      if (typeof name === 'string') clientName = name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 80) || clientName
      return reply({
        protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'mushin', title: 'Mushin.js', version: CLI_VERSION },
        instructions: 'Use authorized tools directly. Call mushin_connect to pair or restore missing tools. Read task guidance from skills/<name>/SKILL.md in the app folder or use skills__list and skills__get when available. No ongoing connection is needed for local work. Never request an admin token.',
      })
    }
    if (method === 'ping') return reply({})
    if (method !== 'tools/list' && method !== 'tools/call') return error(-32601, 'Unknown method')
    const list = method === 'tools/list'
    const connecting = !list && params?.name === connectTool.name
    const unpaired = () => list
      ? reply({ tools: [connectTool] })
      : reply(result('Device authorization required. Call mushin_connect to pair with Mushin.js.', true))
    try {
      const token = await access()
      // Check the current authorization even when the caller only asks for connection status.
      const body = token && await forward(token, connecting ? { jsonrpc: '2.0', id, method: 'tools/list' } : message)
      if (!body) return connecting ? reply(await connect()) : unpaired()
      if (body.error) return error(body.error.code, body.error.message)
      if (!body.result || ((list || connecting) && !Array.isArray(body.result.tools))) throw new Error()
      // A successful list already supplies the fresh tools. Other calls only need one recovery notification.
      if (unavailable && !list) changed()
      unavailable = false
      if (connecting) return reply(result('Connected to Mushin.js at ' + base + '. Available tools: ' +
        body.result.tools.map((tool: { name: string }) => tool.name).join(', ') + '.'))
      if (list) return reply({ tools: [connectTool, ...body.result.tools] })
      reply(body.result)
    } catch (error) {
      // Never relay raw HTTP bodies, response validation errors, credentials or tickets over stdio.
      unavailable = true
      if (list) return reply({ tools: [connectTool] })
      const reason = error instanceof ConnectionFailure ? error.message : 'Invalid MCP response. Check the Mushin.js version.'
      reply(result(reason + (connecting || canRetry(params) ? '' : ' Verify whether the operation completed before retrying.'), true))
    }
  }
  return { handle, close() { clearTimeout(timer); stop.abort() } }
}
