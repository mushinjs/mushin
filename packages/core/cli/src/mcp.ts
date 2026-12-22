import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { type InstanceConfig, MCP_PATH, readAdminToken, readJson } from '@mushinjs/core'
import { pairedBridge } from './mcp-pair'
import { DEFAULT_PORT } from './start'

/**
 * `mushin mcp` serves stdio for either a paired client or an administrator in the app folder.
 * Paired clients contact the instance on demand. The original admin bridge also watches for startup.
 */

/** The `/mcp` URL of an instance, from its config file. */
export async function mcpEndpoint(baseDir: string, port?: number) {
  const config = await readJson<InstanceConfig>(join(baseDir, 'mushin.config.json'))
  const server = config?.plugins.find((entry) => entry.package === '@cordisjs/plugin-server')?.config ?? {}
  const host = !server.host || server.host === '0.0.0.0' || server.host === '::' ? '127.0.0.1' : server.host
  const base = `http://${host.includes(':') ? `[${host}]` : host}:${port ?? server.port ?? DEFAULT_PORT}`
  return { base, url: `${base}${MCP_PATH}` }
}

export interface Message {
  jsonrpc: '2.0'
  id?: string | number | null
  method?: string
  params?: any
}

export interface BridgeOptions {
  baseDir: string
  /** Local origin and public profile ID supplied by the dashboard. Either flag excludes admin mode. */
  pair?: string
  client?: string
  /** Override the user-private device directory for an isolated test. */
  credentialDir?: string
  /** The port Mushin.js runs on, when it was started with --port. */
  port?: number
  input?: NodeJS.ReadableStream
  write?: (line: string) => void
  /** Override the pairing interval or the administrator bridge's startup check, in ms. */
  pollInterval?: number
}

export async function runBridge(options: BridgeOptions) {
  const write = options.write ?? ((line: string) => process.stdout.write(line + '\n'))
  const send = (message: unknown) => write(JSON.stringify(message))
  const paired = options.pair !== undefined || options.client !== undefined
  const bridge = paired ? await pairedBridge(options, send) : await adminBridge(options, send)
  const lines = createInterface({ input: options.input ?? process.stdin, crlfDelay: Infinity })
  const pending = new Set<Promise<void>>()
  try {
    for await (const line of lines) {
      if (!line.trim()) continue
      let message: Message
      try {
        message = JSON.parse(line)
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Each line must be one JSON-RPC message' } })
        continue
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } })
        continue
      }
      const task = bridge.handle(message).finally(() => pending.delete(task))
      pending.add(task)
    }
    await Promise.all(pending)
  } finally {
    bridge.close()
  }
}

export interface Bridge {
  handle(message: Message): Promise<void>
  close(): void
}

/** Only this original, instance-local mode may read the instance's admin credentials. */
async function adminBridge(options: BridgeOptions, send: (message: unknown) => void): Promise<Bridge> {
  const { baseDir } = options
  const { base, url } = await mcpEndpoint(baseDir, options.port)
  let token = process.env.MUSHIN_ADMIN_TOKEN || readAdminToken(baseDir)
  let initialized = false
  let watching: NodeJS.Timeout | undefined
  const down = `Mushin.js is not running at ${base}. Ask the user to start it with "npm start" (or "pnpm start") in ${baseDir}; its tools appear here once it runs.`

  // Unlike paired clients, admin clients have no local connection tool to call while offline.
  const watch = () => {
    if (watching || !initialized) return
    let delay = options.pollInterval ?? 3000
    const check = async () => {
      const up = await fetch(`${base}/api/health`, { redirect: 'error', signal: AbortSignal.timeout(3000) })
        .then(response => response.ok, () => false)
      if (!watching) return
      if (up) {
        watching = undefined
        send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
      } else {
        delay = Math.min(delay * 2, 30_000)
        watching = setTimeout(check, delay)
        watching.unref()
      }
    }
    watching = setTimeout(check, delay)
    watching.unref()
  }

  const post = (message: Message) => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token ?? ''}` },
    body: JSON.stringify(message),
  })

  /** What to answer while the instance is down. */
  const offline = (message: Message) => {
    switch (message.method) {
      case 'initialize':
        return {
          protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'mushin', title: 'Mushin.js', version: '0' },
          instructions: down,
        }
      case 'ping':
        return {}
      case 'tools/list':
        return { tools: [] }
      case 'tools/call':
        return { content: [{ type: 'text', text: down }], isError: true }
      default:
        return undefined
    }
  }

  const handle = async (message: Message) => {
    if (message.method === 'initialize') initialized = true
    const isRequest = message.id !== undefined && message.id !== null && typeof message.method === 'string'
    let response: Response
    try {
      response = await post(message)
      if (response.status === 401) {
        // The token may have been reset since this bridge started.
        token = process.env.MUSHIN_ADMIN_TOKEN || readAdminToken(baseDir)
        response = await post(message)
      }
    } catch {
      watch()
      if (!isRequest) return
      const result = offline(message)
      send(result ? { jsonrpc: '2.0', id: message.id, result } : { jsonrpc: '2.0', id: message.id, error: { code: -32000, message: down } })
      return
    }
    if (!isRequest) return
    const text = await response.text()
    let reply: any
    try {
      reply = JSON.parse(text)
    } catch {
      reply = { jsonrpc: '2.0', id: message.id, error: { code: -32000, message: `Mushin.js answered ${response.status}: ${text.slice(0, 200)}` } }
    }
    reply.id = message.id
    // The bridge tells the tool when the instance comes back, so the tools can change.
    if (message.method === 'initialize' && reply.result?.capabilities) reply.result.capabilities.tools = { listChanged: true }
    send(reply)
  }

  return { handle, close() { clearTimeout(watching); watching = undefined } }
}

/** The `.mcp.json` of an app: the tool starts the bridge from the app folder, and no token is written down. */
export function mcpConfig() {
  return {
    mcpServers: {
      mushin: {
        type: 'stdio',
        command: 'node',
        args: ['node_modules/@mushinjs/cli/bin/mushin.js', 'mcp'],
      },
    },
  }
}
