import { join } from 'node:path'
import { type Context, z } from '@mushinjs/core'
import type {} from '@mushinjs/plugin-storage'
import { AntigravityAcpClient } from './client'

export * from './binary'
export * from './client'
export * from './policy'
export * from './rpc'

export const name = 'agent-antigravity'
export const inject = ['agentSessions', 'storage', 'actions']

export const Config = z.object({
  binaryPath: z.string().optional(),
  defaultModel: z.string().optional(),
  defaultEffort: z.string().optional(),
  defaultMode: z.enum(['default', 'plan']).optional(),
  disableTelemetry: z.boolean().optional(),
  logFile: z.string().optional(),
  requestTimeoutMs: z.number().int().min(1).max(2_147_483_647).optional(),
})
export type Config = z.infer<typeof Config>

export function apply(ctx: Context, config: Config = {}) {
  const client = new AntigravityAcpClient({
    ...Config.parse(config),
    policyDir: join(ctx.storage.dirs.cache, name),
    logger: ctx.logger(name),
  })
  const unregister = ctx.agentSessions.registerClient(client)
  ctx.effect(() => async () => {
    unregister()
    await client.dispose()
  }, name)
  ctx.actions.define({
    name: 'antigravity.status', description: 'Check Antigravity CLI availability, models, and quota guidance.',
    fairy: false, risk: 'read', input: z.object({}), handler: () => client.getStatus(),
  })
}
