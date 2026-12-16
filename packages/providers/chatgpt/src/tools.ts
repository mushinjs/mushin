import { createHash } from 'node:crypto'
import type { LlmMessage, ToolCall, ToolDefinition } from '@mushinjs/plugin-providers'

export const RAW = 'openai-responses'
export const MUSHIN_TOOL_NAMESPACE = 'mushin'
export const MUSHIN_TOOL_NAMESPACE_DESCRIPTION = 'Mushin actions and assistant tools'
export const MAX_TOOL_NAME_LENGTH = 64
const DIGEST_LENGTH = 12
export const UNSUPPORTED_HOSTED_TOOL_TYPES: ReadonlySet<string> = new Set([
  'file_search', 'code_interpreter', 'image_generation', 'tool_search', 'mcp', 'web_search',
  'web_search_2025_08_26', 'web_search_preview', 'web_search_preview_2025_03_11', 'computer',
  'computer_use_preview', 'local_shell', 'shell', 'apply_patch', 'programmatic_tool_calling',
])

export interface ToolNamespaceMap {
  originalToWire: Map<string, string>
  wireToOriginal: Map<string, string>
  toWireName(originalName: string): string
  fromWireName(wireName: string, namespace?: string): string
}

function validName(name: string) {
  return name.length <= MAX_TOOL_NAME_LENGTH && /^[a-zA-Z0-9_-]+$/.test(name)
}

function nameMap(): ToolNamespaceMap {
  const originalToWire = new Map<string, string>()
  const wireToOriginal = new Map<string, string>()
  return {
    originalToWire, wireToOriginal,
    toWireName(original) {
      const existing = originalToWire.get(original)
      if (existing) return existing
      let wire = original
      if (!validName(wire) || wireToOriginal.has(wire)) {
        const prefix = original.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, MAX_TOOL_NAME_LENGTH - DIGEST_LENGTH - 1)
        for (let attempt = 0; ; attempt++) {
          const hash = createHash('sha256').update(original)
          if (attempt) hash.update('\0' + attempt)
          wire = prefix + '_' + hash.digest('hex').slice(0, DIGEST_LENGTH)
          if (!wireToOriginal.has(wire)) break
        }
      }
      originalToWire.set(original, wire)
      wireToOriginal.set(wire, original)
      return wire
    },
    fromWireName(wire, namespace) {
      if (namespace && namespace !== MUSHIN_TOOL_NAMESPACE) return wire
      const name = wire.replace(/^mushin[./:]/, '')
      return wireToOriginal.get(name) ?? name
    },
  }
}

export function packTools(tools?: readonly (ToolDefinition | Record<string, unknown>)[]) {
  const map = nameMap()
  const filteredHostedTools: string[] = []
  const functions = new Map<string, ToolDefinition>()
  for (const tool of tools ?? []) {
    // Filter by type, never by name: local mcp__* actions are ordinary functions.
    const type = 'type' in tool ? tool.type : undefined
    if (type != null && type !== '' && type !== 'function') {
      filteredHostedTools.push(String(type))
      continue
    }
    const { name, description, parameters } = tool
    if (typeof name !== 'string' || !name || typeof description !== 'string'
      || !parameters || typeof parameters !== 'object' || Array.isArray(parameters)) continue
    functions.set(name, { name, description, parameters })
    // Reserve literal names first, even if one matches a generated short name later in the list.
    if (validName(name)) map.toWireName(name)
  }
  const inner = Array.from(functions.values(), (tool) => ({
    type: 'function' as const, name: map.toWireName(tool.name), description: tool.description,
    parameters: tool.parameters, strict: false as const,
  }))
  return {
    ...map, filteredHostedTools,
    tools: inner.length ? [{
      type: 'namespace' as const, name: MUSHIN_TOOL_NAMESPACE, description: MUSHIN_TOOL_NAMESPACE_DESCRIPTION, tools: inner,
    }] : [],
  }
}

export function unpackToolCall(
  call: { type?: 'function_call'; id?: string; call_id: string; name: string; namespace?: string | null; arguments?: string | null },
  map: ToolNamespaceMap,
): ToolCall {
  return { id: call.call_id, name: map.fromWireName(call.name, call.namespace ?? undefined), arguments: call.arguments || '{}' }
}

export function toInput(messages: readonly LlmMessage[], map: ToolNamespaceMap) {
  const system: string[] = []
  const input: unknown[] = []
  for (const message of messages) {
    switch (message.role) {
      case 'system':
        system.push(message.content)
        break
      case 'user':
        input.push({
          role: 'user',
          content: typeof message.content === 'string' ? message.content : message.content.map((part) =>
            part.type === 'text' ? { type: 'input_text', text: part.text } : { type: 'input_image', image_url: part.url, detail: 'auto' }),
        })
        break
      case 'assistant':
        // Preserve encrypted reasoning and the original wire names and call IDs together.
        if (message.raw?.type === RAW && Array.isArray(message.raw.content) && message.raw.content.length) {
          input.push(...message.raw.content)
          break
        }
        if (message.content) input.push({ role: 'assistant', content: message.content })
        for (const call of message.toolCalls ?? []) {
          input.push({
            type: 'function_call', call_id: call.id, namespace: MUSHIN_TOOL_NAMESPACE,
            name: map.toWireName(call.name), arguments: call.arguments || '{}',
          })
        }
        break
      case 'tool':
        input.push({
          type: 'function_call_output', call_id: message.toolCallId,
          output: message.isError && !message.content.startsWith('Error:') ? 'Error: ' + message.content : message.content,
        })
        break
    }
  }
  return { ...(system.length && { instructions: system.join('\n\n') }), input }
}
