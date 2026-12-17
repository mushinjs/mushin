import { field, type Segment, z } from '@mushinjs/core'
import type { ActionNodeType, NodeContext, PortDef } from '@mushinjs/plugin-flows'
import type { AgentSessionsService } from './index'
import type { AgentAttachment, AgentSessionKey } from './types'

const sessionConfig = z.object({
  agentId: z.string().default('antigravity').meta(field('Agent', undefined, { 'zh-CN': { title: '外部 Agent' } })),
  sessionScope: z.enum(['user', 'channel']).default('user').meta(field(
    'Session scope', undefined,
    { 'zh-CN': { title: '会话范围', options: { user: '每人独立会话', channel: '按群/频道共享会话' } } },
    { options: { user: 'One session per user', channel: 'Share a session in each group or channel' } },
  )),
})

const chatConfig = sessionConfig.extend({
  model: z.string().optional().meta(field('Model', undefined, { 'zh-CN': { title: '模型' } })),
  effort: z.string().optional().meta(field('Thinking effort', undefined, { 'zh-CN': { title: '思考深度' } })),
  mode: z.enum(['default', 'plan']).default('default').meta(field(
    'Mode', undefined,
    { 'zh-CN': { title: '模式', options: { default: '默认', plan: '规划' } } },
    { options: { default: 'Default', plan: 'Plan' } },
  )),
  permissionPolicy: z.enum(['deny-all', 'allow-scoped-mcp']).default('deny-all').meta(field(
    'Permission policy', undefined,
    { 'zh-CN': { title: '权限策略', options: { 'deny-all': '全部拒绝', 'allow-scoped-mcp': '仅允许授权范围内的 MCP' } } },
    { options: { 'deny-all': 'Deny all', 'allow-scoped-mcp': 'Allow scoped MCP only' } },
  )),
  workspaceScope: z.string().optional().meta(field('Workspace name', 'Leave blank for a separate workspace per session.', {
    'zh-CN': { title: '工作区名称', description: '留空时，每个会话使用独立的工作区。' },
  })),
  timeout: z.number().int().min(5).max(600).default(180).meta(field('Timeout (seconds)', undefined, {
    'zh-CN': { title: '超时时间（秒）' },
  })),
})

function sessionKey({ bot, session, config }: NodeContext<z.output<typeof sessionConfig>>): AgentSessionKey {
  return {
    botId: bot?.id ?? 'flow',
    platform: bot?.platform ?? 'flow',
    channelType: session.isDirect ? 'direct' : 'group',
    channelId: session.channel?.id ?? 'default',
    userId: config.sessionScope === 'channel' ? '__channel__' : (session.user?.id ?? 'anonymous'),
    agentId: config.agentId,
  }
}

const attachmentsSchema = z.array(z.object({
  kind: z.enum(['image', 'audio', 'file']),
  mimeType: z.string().min(1),
  path: z.string().optional(),
  dataUrl: z.string().optional(),
  filename: z.string().optional(),
}).refine(item => !!(item.path || item.dataUrl)))

function attachments(input: unknown, segments: Segment[] = []): AgentAttachment[] {
  if (Array.isArray(input)) {
    const parsed = attachmentsSchema.safeParse(input)
    if (parsed.success) return parsed.data
  }
  const result: AgentAttachment[] = []
  for (const { type, data } of segments) {
    const kind = type === 'record' ? 'audio' : type
    if (kind !== 'image' && kind !== 'audio' && kind !== 'file') continue
    const path = typeof data.path === 'string' ? data.path : undefined
    const dataUrl = [data.dataUrl, data.url, data.file].find((value): value is string =>
      typeof value === 'string' && /^data:/i.test(value))
    if (!path && !dataUrl) continue
    const mimeType = [data.mimeType, data.mime, dataUrl?.match(/^data:([^;,]+)/i)?.[1]]
      .find((value): value is string => typeof value === 'string' && !!value) ?? 'application/octet-stream'
    const filename = [data.filename, data.name].find((value): value is string => typeof value === 'string')
    result.push({ kind, mimeType, filename, ...(path ? { path } : { dataUrl }) })
  }
  return result
}

const errorPort: PortDef = { name: 'error', type: 'text', title: { en: 'Error', 'zh-CN': '错误信息' } }

export function agentChatNode(service: AgentSessionsService): ActionNodeType<z.output<typeof chatConfig>> {
  return {
    kind: 'action',
    type: 'agent.chat',
    category: 'ai',
    long: true,
    title: { en: 'Agent Chat', 'zh-CN': '外部 Agent 对话' },
    description: { en: 'Send a message to an external agent session and return its reply', 'zh-CN': '把消息发给外部 Agent 会话并拿到回复' },
    config: chatConfig,
    inputs: [
      { name: 'text', type: 'text', title: { en: 'Message', 'zh-CN': '消息内容' } },
      { name: 'attachments', type: 'any', title: { en: 'Attachments', 'zh-CN': '附件' } },
    ],
    outputs: [
      { name: 'reply', type: 'text', title: { en: 'Reply', 'zh-CN': '回复内容' } },
      { name: 'thinking', type: 'text', title: { en: 'Thinking', 'zh-CN': '思考过程' } },
      { name: 'sessionId', type: 'text', title: { en: 'Session ID', 'zh-CN': '会话 ID' } },
      errorPort,
    ],
    execOut: ['next', 'error'],
    async run(context) {
      const { config, inputs, session } = context
      const key = sessionKey(context)
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(config.timeout * 1000)])
      let reply = ''
      let thinking = ''
      try {
        const events = service.sendTurn({
          key,
          input: { text: inputs.text ?? session.text ?? '', attachments: attachments(inputs.attachments, session.segments) },
          session: {
            model: config.model?.trim() || undefined,
            effort: config.effort?.trim() || undefined,
            mode: config.mode,
            permissionPolicy: config.permissionPolicy,
            workspaceScopeId: config.workspaceScope?.trim() || undefined,
          },
          signal,
        })
        for await (const event of events) {
          if (event.type === 'text_delta') reply += event.text
          if (event.type === 'thinking_delta') thinking += event.text
          if (event.type === 'completed') reply = event.text || reply
          if (event.type === 'error') throw new Error(event.message)
        }
        signal.throwIfAborted()
        const sessionId = (await service.getMapping(key))?.externalSessionId ?? ''
        return { exec: 'next', outputs: { reply, thinking, sessionId, error: '' } }
      } catch (err) {
        context.signal.throwIfAborted()
        const error = err instanceof Error ? err.message : String(err)
        return { exec: 'error', outputs: { reply: '', thinking: '', sessionId: '', error } }
      }
    },
  }
}

export function agentResetNode(service: AgentSessionsService): ActionNodeType<z.output<typeof sessionConfig>> {
  return {
    kind: 'action',
    type: 'agent.reset',
    category: 'ai',
    title: { en: 'Reset Agent Session', 'zh-CN': '重置外部 Agent 会话' },
    description: { en: 'Clear the saved external agent session so the next message starts fresh', 'zh-CN': '清空当前保存的外部 Agent 会话，下次对话重新开始' },
    config: sessionConfig,
    outputs: [
      { name: 'reset', type: 'boolean', title: { en: 'Session reset', 'zh-CN': '已重置会话' } },
      errorPort,
    ],
    execOut: ['next', 'error'],
    async run(context) {
      try {
        context.signal.throwIfAborted()
        const reset = await service.resetSession(sessionKey(context))
        return { exec: 'next', outputs: { reset, error: '' } }
      } catch (err) {
        context.signal.throwIfAborted()
        const error = err instanceof Error ? err.message : String(err)
        return { exec: 'error', outputs: { reset: false, error } }
      }
    },
  }
}
