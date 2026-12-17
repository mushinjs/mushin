import type { ProviderErrorCode } from '@mushinjs/plugin-providers'

export interface AgentAttachment {
  kind: 'image' | 'audio' | 'file'
  mimeType: string
  path?: string
  dataUrl?: string
  filename?: string
}

export interface AgentMessageInput {
  text: string
  attachments?: AgentAttachment[]
}

export type AgentPermissionPolicy = 'deny-all' | 'ask-bridge' | 'allow-scoped-mcp'
export type AgentSessionMode = 'default' | 'plan' | 'accept-edits' | 'auto'

export interface AgentSessionOptions {
  cwd: string
  model?: string
  effort?: string
  mode?: AgentSessionMode
  permissionPolicy: AgentPermissionPolicy
  mcpIdentityToken?: string
}

export type AgentEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_start'; callId: string; name: string; input?: unknown }
  | { type: 'tool_end'; callId: string; output?: unknown; error?: string }
  | { type: 'permission_request'; requestId: string; action: string; target: string; detail?: string }
  | { type: 'completed'; text: string; usage?: Record<string, number> }
  | { type: 'error'; code: ProviderErrorCode | string; message: string }

export type AgentPermissionDecision = 'allow' | 'deny'

export interface AgentSessionClient {
  readonly agentId: string
  readonly displayName?: string
  createSession(opts: AgentSessionOptions): Promise<{ externalSessionId: string }>
  resumeSession(externalSessionId: string, opts: AgentSessionOptions): Promise<void>
  send(externalSessionId: string, input: AgentMessageInput, signal?: AbortSignal): AsyncIterable<AgentEvent>
  respondPermission(externalSessionId: string, requestId: string, decision: AgentPermissionDecision): Promise<void>
  cancel(externalSessionId: string): Promise<void>
  closeSession(externalSessionId: string): Promise<void>
}

export interface AgentSessionKey {
  botId: string
  platform: string
  channelType: string
  channelId: string
  userId: string
  agentId: string
}

export interface AgentSessionRecord {
  keyId: string
  key: AgentSessionKey
  agentId: string
  externalSessionId: string
  cwd: string
  model?: string
  effort?: string
  mode?: AgentSessionMode
  status: 'active' | 'closed' | 'invalidated'
  createdAt: string
  updatedAt: string
}

export type AgentPermissionRequest = Extract<AgentEvent, { type: 'permission_request' }>

export type AgentPermissionHandler = (
  req: AgentPermissionRequest,
  ctx: { keyId: string; agentId: string; externalSessionId: string },
) => Promise<AgentPermissionDecision> | AgentPermissionDecision

export interface AgentQueueOptions {
  maxQueue?: number
  queueTimeoutMs?: number
  permissionTimeoutMs?: number
}

export interface AgentTurnOptions {
  key: AgentSessionKey
  input: AgentMessageInput
  session: Omit<AgentSessionOptions, 'cwd'> & { cwd?: string; workspaceScopeId?: string }
  signal?: AbortSignal
  onQueued?: (position: number) => void
  onPermissionRequest?: AgentPermissionHandler
  queue?: AgentQueueOptions
}

export interface AgentAuditEntry {
  timestamp: string
  event: 'permission_decision' | 'session_created' | 'session_resumed' | 'session_invalidated' | 'session_reset'
  agentId: string
  keyId: string
  externalSessionId?: string
  decision?: AgentPermissionDecision
  reason?: string
  action?: string
  target?: string
  detail?: string
}

export function isSessionNotFoundError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    if ('code' in err && (err.code === -32002 || err.code === 'session_not_found')) return true
    if ('message' in err) err = err.message
  }
  return typeof err === 'string' && /(?:\bsession(?:\s+|_)not(?:\s+|_)found\b|(?:^|[^\d])-32002\b)/i.test(err)
}
