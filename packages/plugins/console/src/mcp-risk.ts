import { lstatSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ADMIN_TOKEN_ENV, type ActionInfo, type Context, type JsonSchema } from '@mushinjs/core'
import type {} from '@mushinjs/plugin-bots'
import type {} from '@mushinjs/plugin-flows'
import type {} from '@mushinjs/plugin-storage'

type Params = Record<string, unknown>

function flowChangesLiveState(home: Context, id: unknown, input: Params) {
  const before = typeof id === 'string' ? home.get('flows')?.get(id) : undefined
  if (id !== undefined && !before) return true
  // Saving a graph can automatically run the flow's tests.
  if (before && (input.nodes || input.edges) && home.get('flows')?.hasRestrictedNodes(before.id)) return true
  const previous = before?.bots ?? []
  const bots = Array.isArray(input.bots) ? input.bots : previous
  if (previous.length && before?.enabled !== false) return true
  if (bots.length && (input.enabled ?? before?.enabled) !== false) return true
  // Even saving a disabled flow can install the runner on a newly attached bot.
  return bots.some(id => !previous.includes(id) && !home.get('bots')?.get(id).plugins
    .some(entry => entry.package === '@mushinjs/bot-plugin-flows' && entry.enabled))
}

/** Only files in an inactive local plugin qualify as draft edits. */
function inactivePluginFile(home: Context, path: unknown) {
  const manager = home.get('manager')
  if (!manager || typeof path !== 'string') return false
  const target = resolve(home.baseDir, path)
  const plugin = manager.catalogSnapshot.find(item => {
    const rel = relative(item.path, target)
    return item.local && rel && !isAbsolute(rel) && !rel.startsWith('..')
  })
  if (!plugin || manager.entries.some(entry => entry.package === plugin.package && entry.enabled !== false)) return false
  if (home.get('bots')?.list().some(bot => bot.plugins.some(entry => entry.package === plugin.package && entry.enabled))) return false
  // A link can point into a different, active plugin even inside a draft's folder.
  let file = plugin.path
  for (const part of ['', ...relative(plugin.path, target).split(sep)]) {
    file = join(file, part)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink() || (stat?.isFile() && stat.nlink > 1)) return false
  }
  return true
}

/** Call only after checking tool availability and resource scope. A grant never suppresses a high-risk prompt. */
export function needsMcpApproval(home: Context, action: Pick<ActionInfo, 'name' | 'risk'>, input: unknown): boolean {
  const { name, risk } = action
  if (risk === 'dangerous' || home.actions.risky(name, input) || home.actions.approval(name, input) === 'confirm') return true
  const args = (input ?? {}) as Params
  if (['flows.test', 'flows.preview', 'flows.tests.generate', 'flows.tests.run'].includes(name)) {
    return typeof args.id === 'string' && !!home.get('flows')?.hasRestrictedNodes(args.id)
  }
  if (risk === 'read') return false
  switch (name) {
    case 'flows.create': return flowChangesLiveState(home, undefined, args)
    case 'flows.update': return flowChangesLiveState(home, args.id, args)
    case 'kb.useInFlow': return flowChangesLiveState(home, args.flow, {})
    case 'plugins.new': return args.enable !== false
    case 'files.edit':
    case 'files.write': return !inactivePluginFile(home, args.path)
    case 'bots.create': return args.enabled !== false || (Array.isArray(args.plugins) && args.plugins.length > 0)
    case 'bots.update': return (args.adapter !== undefined || args.provider !== undefined)
      && home.get('bots')?.get(String(args.id)).enabled !== false
    case 'bots.commands.run': return args.target !== undefined
    case 'companion.removeMemory':
    case 'companion.forget':
    case 'bots.send':
    case 'bots.start':
    case 'bots.stop':
    case 'flows.setTriggerOrder':
    case 'kb.chunks.merge':
    case 'mcp.servers.restart':
    case 'mcp.tools.update': return true
  }
  return /^(permissions|plugins|bots\.plugins)\./.test(name) || /\.(?:delete|drop|remove)$/.test(name)
}

const hidden = '[redacted]'
const secretField = /(?:password|passwd|token|secret|api[_-]?key|private[_-]?key|authorization|cookie|credentials?|^headers|^env|^stdin)$/i

/** For the approval dialog only. Keep both sides of files.edit and the full proposed change. */
export function mcpPreview(home: Context, action: string, input: unknown): { target: string; parameters: string } {
  const env = home.storage.secrets
  const secrets = [...new Set([...env.names(), ADMIN_TOKEN_ENV])].map(name => env.get(name)).filter((s): s is string => !!s)
    .sort((a, b) => b.length - a.length)
  function clean(text: string) {
    for (const value of secrets) {
      if (text === value) return hidden
      if (value.length >= 6) text = text.replaceAll(value, hidden)
    }
    return text
      .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, hidden)
      .replace(/(?:mcp_(?:at|rt|pair)_|\bsk-)[a-z0-9._-]+/gi, hidden)
      .replace(/\b(?:Bearer|Basic)\s+[^\s"',;]+/gi, hidden)
      .replace(/(:\/\/)[^\s/?#@]+@/g, '$1[redacted]@')
      .replace(/((?:password|passwd|token|secret|api[_-]?key|private[_-]?key|authorization|cookie)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;}"'<>]+)/gi, '$1[redacted]')
  }
  function redact(value: unknown, schema?: JsonSchema): unknown {
    if (schema?.['x-secret']) return hidden
    if (Array.isArray(value)) return value.map(item => redact(item, schema?.items))
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, secretField.test(key) ? hidden : redact(item, schema?.properties?.[key] ?? schema?.additionalProperties)]))
    return typeof value === 'string' ? clean(value) : value
  }
  const args = redact(input ?? {}, home.actions.get(action)?.inputSchema) as Record<string, any>
  const parameters = JSON.stringify(args, null, 2)
  const channel = typeof args.channel === 'string' ? args.channel : args.channel?.id && [args.channel.type, args.channel.id].join(':')
  const id = (input as Params | undefined)?.id
  const flow = typeof id === 'string' && (action === 'flows.update' || action === 'flows.delete')
    ? home.get('flows')?.get(id) : undefined
  const targets = [args.path, args.folder, args.bot, args.id, args.flow, args.name, args.package, channel,
    args.group, args.target, args.user, args.server, args.cwd, ...new Set([...(flow?.bots ?? []),
      ...(Array.isArray(args.bots) ? args.bots : []), ...(Array.isArray(args.order) ? args.order.map(item => item?.flowId) : [])])]
  const target = targets.filter(item => typeof item === 'string' || typeof item === 'number').join(' · ')
  return { target: clean(target) || action, parameters }
}
