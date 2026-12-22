import { MushinError, z } from '@mushinjs/core'
import type { McpDevice } from './mcp'
import { skillName } from './mcp-skills'

/** Paired clients have a small explicit surface, independent of which tools an admin lists. */
export function deviceAllows(device: McpDevice, name: string) {
  if (name === 'skills.list' || name === 'skills.get') return !!device.skillNames?.length
  if (!device.botIds.length) return false
  switch (name) {
    case 'bots.list':
    case 'bots.get':
    case 'flows.list':
      return true
    case 'bots.start':
    case 'bots.stop':
      return device.allowControl
    default:
      return false
  }
}

const listInput = z.strictObject({})
const botInput = z.strictObject({ id: z.string().min(1) })
const skillInput = z.strictObject({ name: skillName })

/** Check before requesting approval and again against the current grant before dispatch. */
export function deviceTarget(device: McpDevice, name: string, input: unknown) {
  if (!deviceAllows(device, name)) throw new MushinError('forbidden', 'This operation is not authorized for this device.')
  if (name === 'skills.get') {
    const parsed = skillInput.safeParse(input)
    if (!parsed.success || !device.skillNames?.includes(parsed.data.name)) throw new MushinError('forbidden', 'This skill is not authorized for this device.')
    return parsed.data.name
  }
  if (name === 'bots.list' || name === 'flows.list' || name === 'skills.list') {
    if (!listInput.safeParse(input).success) throw new MushinError('invalid_input', 'This list takes no arguments.')
    return undefined
  }
  const parsed = botInput.safeParse(input)
  if (!parsed.success) throw new MushinError('invalid_input', 'Supply only a bot id from bots.list.')
  if (!device.botIds.includes(parsed.data.id)) throw new MushinError('forbidden', 'This bot is not authorized for this device.')
  return parsed.data.id
}

// Only the fields below may leave the instance. In particular, omit adapter configuration,
// connection addresses, raw adapter errors, flow descriptions and trigger text.
const status = z.object({ id: z.string(), status: z.enum(['offline', 'connecting', 'online', 'error']) })
const bot = status.extend({ name: z.string(), enabled: z.boolean() })
const flow = z.object({
  id: z.string(), name: z.string(), bots: z.array(z.string()), enabled: z.boolean(),
  nodes: z.number(), errors: z.number(), warnings: z.number(),
})

export function deviceResult(device: McpDevice, name: string, target: string | undefined, result: unknown) {
  if (name === 'skills.list' && Array.isArray(result)) return result.filter(item => device.skillNames?.includes(item))
  if (name === 'skills.get' && target && device.skillNames?.includes(target) && typeof result === 'string') return result
  const allowed = new Set(device.botIds)
  if (name === 'bots.list') {
    const items = z.array(bot).safeParse(result)
    if (items.success) return items.data.filter(item => allowed.has(item.id))
  } else if (name === 'flows.list') {
    const items = z.array(flow).safeParse(result)
    // A flow shared with any ungranted bot is out of scope, even when one bot is authorized.
    if (items.success) return items.data.filter(item => item.bots.length > 0 && item.bots.every(id => allowed.has(id)))
  } else if (target) {
    const item = (name === 'bots.get' ? bot : status).safeParse(result)
    if (item.success && item.data.id === target && allowed.has(target)) return item.data
  }
  throw new MushinError('failed', 'The result could not be shown to this device.')
}
