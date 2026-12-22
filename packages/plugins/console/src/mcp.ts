import { readFileSync } from 'node:fs'
import { type ActionInfo, type Context, field, fromToolName, MCP_PATH, MushinError, toErrorPayload, toToolName, z } from '@mushinjs/core'
import type {} from '@cordisjs/plugin-server'
import type {} from '@mushinjs/plugin-fairy'
import { deviceAllows, deviceResult, deviceTarget } from './mcp-scope'
import { listOptions, listPage, listSchemas } from './mcp-list'
import { mcpPreview, needsMcpApproval } from './mcp-risk'
import { isLocalRequest } from './pairing'

/** The MCP versions this server speaks, newest first. */
export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']

const VERSION: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

/** The tools listed directly; every other allowed action is reached through `search_tools` and `call_tool`. */
export const DEFAULT_TOOLS = [
  'system.info', 'logs.recent', 'plugins.list', 'skills.list', 'skills.get',
  'bots.list', 'bots.get', 'bots.logs', 'bots.messages', 'bots.sandbox',
  'flows.list', 'flows.get', 'flows.create', 'flows.update', 'flows.test', 'flows.runs', 'flows.route', 'flows.nodeTypes',
]

export const SEARCH_TOOL = 'search_tools'
export const CALL_TOOL = 'call_tool'

/** Longest tool result, in characters; longer ones are cut with a note. */
const MAX_RESULT_CHARS = 60_000

export { MCP_PATH }

/** The console settings for the MCP server; they sit beside the console's own in its config. */
export const mcpConfigFields = {
  mcp: z.boolean().default(true).meta(field('MCP server', 'Serve actions at /mcp to paired local devices and administrators, subject to the tool policy.', {
    'zh-CN': { title: 'MCP 服务端', description: '允许已配对的本机设备和管理员通过 /mcp 调用获准使用的工具。' },
  })),
  mcpTools: z.array(z.string()).default(DEFAULT_TOOLS).meta(field('MCP listed tools', 'Actions listed as MCP tools of their own. The others are found with search_tools and run with call_tool, which keeps the list short for the model.', {
    'zh-CN': { title: 'MCP 直接列出的工具', description: '单独列为 MCP 工具的 action。其余的通过 search_tools 查找、call_tool 调用，让模型看到的工具列表保持简短。' },
  })),
  mcpAll: z.boolean().default(false).meta(field('MCP: list every tool', 'List every allowed action as an MCP tool of its own', {
    'zh-CN': { title: 'MCP 列出全部工具', description: '把所有允许的 action 都单独列为 MCP 工具' },
  })),
}

export interface McpConfig {
  /** Actions listed as tools. */
  tools: string[]
  /** List every allowed action. */
  all: boolean
}

export interface McpDevice {
  id: string
  client: string
  device: string
  botIds: string[]
  allowControl: boolean
  skillNames?: string[]
}

export interface McpDevices {
  authenticate(token: string): Promise<McpDevice | undefined>
}

interface McpRequest {
  device?: McpDevice
  recheck: () => Promise<McpDevice | boolean | undefined>
}

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: any
}

/** A JSON-RPC error with its code. */
class RpcError extends Error {
  constructor(public code: number, message: string) {
    super(message)
  }
}

interface ToolInfo {
  action: ActionInfo
}

/**
 * Serves actions over MCP (Streamable HTTP, JSON responses). Paired clients get the
 * intersection of their grant and the instance tool policy. Admin clients use the latter.
 */
export class McpServer {
  constructor(private home: Context, public config: McpConfig, private authenticate: (token: string) => Promise<boolean>,
    private devices?: McpDevices) {}

  /** Adds the routes; they go away with the console. */
  serve() {
    const { server } = this.home
    const path = MCP_PATH

    server.post(path, async (req, res) => {
      if (!this.allowedOrigin(req.headers.get('origin'))) {
        res.status = 403
        res.json(rpcError(null, -32000, 'Requests from web pages on other sites are refused'))
        return
      }
      const token = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '')
      let caller: McpRequest
      if (token.startsWith('mcp_at_')) {
        if (!isLocalRequest(req)) {
          res.status = 403
          res.json(rpcError(null, -32000, 'Local bridge required'))
          return
        }
        const devices = this.devices
        const device = await devices?.authenticate(token)
        if (!device || !devices) {
          res.status = 401
          res.json(rpcError(null, -32001, 'Unauthorized: check the device connection'))
          return
        }
        caller = { device, recheck: () => devices.authenticate(token) }
      } else if (!token || !(await this.authenticate(token))) {
        res.status = 401
        res.json(rpcError(null, -32001, 'Unauthorized: a valid MCP credential is required'))
        return
      } else {
        caller = { recheck: () => this.authenticate(token) }
      }
      let message: JsonRpcRequest
      try {
        message = JSON.parse(await req.text())
      } catch {
        res.status = 400
        res.json(rpcError(null, -32700, 'The body must be one JSON-RPC message'))
        return
      }
      if (Array.isArray(message) || !message || typeof message.method !== 'string') {
        // Responses from the client (we never ask it anything) and batches are not used.
        res.status = Array.isArray(message) ? 400 : 202
        if (Array.isArray(message)) res.json(rpcError(null, -32600, 'Batches are not supported'))
        else res.text('')
        return
      }
      if (message.id === undefined || message.id === null) {
        // A notification, such as notifications/initialized: nothing to answer.
        res.status = 202
        res.text('')
        return
      }
      const response = await this.handle(message, caller)
      res.status = 200
      res.headers.set('content-type', 'application/json')
      res.json(response)
    })

    // No server-to-client stream: the tool list changes are picked up on the next tools/list.
    for (const method of ['get', 'delete'] as const) {
      server[method](path, async (_req, res) => {
        res.status = 405
        res.headers.set('allow', 'POST')
        res.text('')
      })
    }
  }

  /** A browser page on another site must not reach the endpoint; tools without an Origin header are fine. */
  private allowedOrigin(origin: string | null) {
    if (!origin) return true
    try {
      const { hostname } = new URL(origin)
      if (['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) return true
      return new URL(this.home.server.baseUrl).hostname === hostname
    } catch {
      return false
    }
  }

  /** Answers one request. */
  async handle(message: JsonRpcRequest, caller?: McpRequest) {
    try {
      return { jsonrpc: '2.0', id: message.id, result: await this.dispatch(message.method, message.params ?? {}, caller) }
    } catch (error) {
      if (error instanceof RpcError) return rpcError(message.id ?? null, error.code, error.message)
      this.home.logger('mcp-server').warn(error)
      return rpcError(message.id ?? null, -32603, error instanceof Error ? error.message : String(error))
    }
  }

  private async dispatch(method: string, params: any, caller?: McpRequest) {
    switch (method) {
      case 'initialize': {
        const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined
        return {
          protocolVersion: asked && PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'mushin', title: 'Mushin.js', version: VERSION },
          instructions: caller?.device
            ? 'Only authorized tools are available. Use skills__list and skills__get for offline guides, bots__list for status. Starting or stopping a bot requires dashboard approval.'
            : this.instructions(),
        }
      }
      case 'ping':
        return {}
      case 'tools/list':
        return { tools: await this.listTools(caller?.device) }
      case 'tools/call':
        return this.callTool(String(params.name ?? ''), params.arguments ?? {}, caller)
      default:
        throw new RpcError(-32601, `Unknown method: ${method}`)
    }
  }

  private instructions() {
    return [
      'This server is a running Mushin.js instance: a QQ chatbot framework with bots, conversation flows, plugins and Fairy, its built-in assistant.',
      'Its tools are Mushin.js actions; a tool name is the action name with "." written as "__" (bots__list is bots.list).',
      `Only some tools are listed. Use ${SEARCH_TOOL} to find the others by what they do, then run them with ${CALL_TOOL}.`,
      'Use listed tools directly. Review the result before retrying. A successful write is not a read-back or a runtime test. Continue long lists with nextOffset.',
      'Keep drafts disabled and unassigned. Changes to live flows, sending messages, loading code and other high-risk operations need dashboard approval.',
      'Secrets are kept in .env and show up only as ${NAME} references: never ask the user to paste a key into a tool call when they can put it in .env.',
      'Read skills/<name>/SKILL.md in the app directory or use skills__list and skills__get. Once you have the guide you can disconnect and develop locally.',
    ].join('\n')
  }

  /** Share Fairy's disabled tools. MCP approval depends on the effect of the particular call. */
  async tools(device?: McpDevice): Promise<ToolInfo[]> {
    const fairy = this.home.get('fairy')
    const disabled = new Set((await fairy?.policies() ?? []).filter(item => item.policy === 'off').map(item => item.name))
    const tools: ToolInfo[] = []
    for (const action of this.home.actions.list()) {
      if (!action.fairy || action.client || action.name.startsWith('fairy.')) continue
      if (disabled.has(action.name)) continue
      if (device) {
        if (!deviceAllows(device, action.name)) continue
        if (action.name === 'bots.list') action.description = 'List authorized bots with name, id, enabled state and connection status.'
        if (action.name === 'flows.list') action.description = 'List flow summaries for flows assigned exclusively to authorized bots.'
      }
      const schema = listSchemas.get(action.name)
      if (schema) action.inputSchema = schema
      tools.push({ action })
    }
    return tools
  }

  async listTools(device?: McpDevice) {
    const tools = await this.tools(device)
    const listed = this.config.all || device ? tools : tools.filter((tool) => this.config.tools.includes(tool.action.name))
    return [
      ...listed.map(describeTool),
      {
        name: SEARCH_TOOL,
        title: 'Search Mushin.js tools',
        description: 'Find available tools by name or description. Use an already listed tool directly. An empty query returns the authorized names and risks.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Words to look for in tool names and descriptions; empty lists every tool by name' },
            limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Most results to return (default 10)' },
          },
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: CALL_TOOL,
        title: 'Run a Mushin.js tool',
        description: `Run a Mushin.js tool found with ${SEARCH_TOOL}, by its name (bots__list or bots.list) and its input.`,
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Tool name' },
            input: { type: 'object', description: 'The tool\'s input, matching its input schema', additionalProperties: true },
          },
          required: ['name'],
        },
      },
    ]
  }

  async search(query: string, limit = 10, device?: McpDevice) {
    const tools = await this.tools(device)
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    if (!words.length) return { tools: tools.map((tool) => ({ name: toToolName(tool.action.name), risk: tool.action.risk })) }
    const scored = tools
      .map((tool) => {
        const name = tool.action.name.toLowerCase()
        const text = `${name} ${tool.action.plugin} ${tool.action.description}`.toLowerCase()
        const score = words.reduce((sum, word) => sum + (name.includes(word) ? 3 : 0) + (text.includes(word) ? 1 : 0), 0)
        return { tool, score }
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || a.tool.action.name.localeCompare(b.tool.action.name))
      .slice(0, Math.min(Math.max(limit, 1), 50))
    return { tools: scored.map(({ tool }) => ({ ...describeTool(tool), risk: tool.action.risk })) }
  }

  async callTool(tool: string, args: Record<string, any>, caller?: McpRequest): Promise<ToolResult> {
    try {
      while (tool === CALL_TOOL) {
        if (typeof args.name !== 'string' || !args.name) throw new MushinError('invalid_input', `${CALL_TOOL} needs the name of a tool`)
        tool = args.name
        args = args.input ?? {}
      }
      if (tool === SEARCH_TOOL) return textResult(await this.search(String(args.query ?? ''), Number(args.limit) || 10, caller?.device))
      return await this.run(tool, args, caller)
    } catch (error) {
      const payload = toErrorPayload(error)
      return { content: [{ type: 'text' as const, text: `${payload.code}: ${payload.message}` }], isError: true }
    }
  }

  private async run(tool: string, args: unknown, caller?: McpRequest) {
    const name = tool.includes('.') ? tool : fromToolName(tool)
    let device = caller?.device
    const found = (await this.tools(device)).find(item => item.action.name === name)
    if (!found) throw new MushinError('not_found', `Tool "${tool}" unavailable for this connection. Check its scope and enabled tools with ${SEARCH_TOOL}.`)
    const page = listOptions(name, args)
    const input = page ? {} : args
    let target: string | undefined
    let outcome = 'denied'
    let approval = false
    try {
      if (device) target = deviceTarget(device, name, input)
      approval = needsMcpApproval(this.home, found.action, input)
      if (approval) {
        await this.approve(found.action, input, device)
        if (!(await this.tools(device)).some(tool => tool.action.name === name)) {
          throw new MushinError('forbidden', 'This tool is no longer available.')
        }
      }
      if (caller && (device || approval)) {
        const current = await caller.recheck()
        if (!current || (device && (current === true || current.id !== device.id))) {
          throw new MushinError('forbidden', 'The authorization is no longer valid.')
        }
        if (current !== true) {
          device = current
          deviceTarget(current, name, input)
        }
      }
      outcome = 'failed'
      const result = await this.home.actions.call(name, input, { kind: 'mcp' }).catch(error => {
        if (!device) throw error
        // Adapter errors may include URLs or private connection details.
        throw new MushinError('failed', 'The operation failed. Check the resource in the dashboard.')
      })
      const visible = device ? deviceResult(device, name, target, result) : result ?? { ok: true }
      outcome = 'succeeded'
      if (page && Array.isArray(visible)) return textResult(JSON.stringify(listPage(visible, page, MAX_RESULT_CHARS)), true)
      if (name === 'skills.get') return textResult(visible, true)
      return textResult(visible)
    } finally {
      if (device || approval) await this.home.storage.append('console/mcp-audit', {
        timestamp: new Date().toISOString(), deviceId: device?.id, action: name,
        botId: name.startsWith('bots.') ? target : undefined, approval, outcome,
      }).catch(() => this.home.logger('mcp-server').warn('Could not record the MCP device action.'))
    }
  }

  /** Asks the user in the dashboard; nothing runs unless they allow it. */
  private async approve(action: ActionInfo, input: unknown, device?: McpDevice) {
    let answer: any
    const preview = mcpPreview(this.home, action.name, input)
    try {
      const requester = device
        ? `MCP device ${JSON.stringify(truncate(device.device, 48))} (${JSON.stringify(truncate(device.client, 48))})`
        : 'An AI tool connected over MCP'
      answer = await this.home.actions.call('ui.ask', {
        question: truncate(`${requester} wants to run ${action.name} on ${preview.target}. Allow it?`, 300),
        mcpPreview: { action: action.name, ...preview },
        ...(device && { mcpDevice: {
          client: device.client, device: device.device, action: action.name, botId: (input as { id?: string }).id,
        } }),
        options: [
          { label: 'Allow', description: 'Run it this once' },
          { label: 'Decline', description: 'Do not run it' },
        ],
      }, { kind: 'mcp' })
    } catch {
      throw new MushinError('forbidden', `${action.name} needs the user's approval in the dashboard, and no dashboard is open. Ask the user to open the dashboard, then try again.`)
    }
    if (answer?.choice !== 0) throw new MushinError('forbidden', `The user declined ${action.name}. Do not try it again unless they ask.`)
  }
}

function describeTool({ action }: ToolInfo) {
  const dangerous = action.risk === 'dangerous' || action.name === 'bots.start' || action.name === 'bots.stop'
  return {
    name: toToolName(action.name),
    description: action.description + (dangerous ? ' Requires approval in the dashboard.' : ''),
    inputSchema: { type: 'object', ...action.inputSchema },
    annotations: {
      readOnlyHint: action.risk === 'read',
      destructiveHint: dangerous,
    },
  }
}

interface ToolResult {
  content: { type: 'text'; text: string }[]
  isError?: boolean
}

function textResult(value: unknown, complete = false): ToolResult {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  return { content: [{ type: 'text', text: complete ? text : truncate(text, MAX_RESULT_CHARS, '… [cut; ask for less, e.g. with a filter or limit]') }] }
}

function truncate(text: string, max: number, note = '…') {
  return text.length <= max ? text : text.slice(0, max - note.length) + note
}

function rpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

