import { randomUUID } from 'node:crypto'
import { chmod, open, readFile, rename, unlink } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from '@mushinjs/core'
import { ProviderError } from '@mushinjs/plugin-providers'
import type { Storage } from '@mushinjs/plugin-storage'
import { errorCode, withFileLock } from './lock'
import { failure } from './redact'

export const DYNAMIC_CLIENT = 'dynamic_agent_client'
const account = z.object({
  accountId: z.uuid(),
  clientId: z.string().trim().min(1).refine((value) => value !== DYNAMIC_CLIENT),
  sub: z.string().min(1),
  email: z.string(),
  label: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
})
const registry = z.object({
  ext_agent_host_id: z.string().startsWith('urn:uuid:'),
  activeAccountId: z.uuid().optional(),
  accounts: z.array(account),
})
const session = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  idToken: z.string().min(1),
  grantedScopes: z.array(z.string()),
  expiresAt: z.number(),
  earliestRefreshAt: z.number(),
  status: z.enum(['active', 'expiring_soon', 'plan_usage_disabled', 'reauth_required', 'quota_exhausted', 'account_ineligible']),
  statusDetail: z.string().optional(),
  quotaResetAt: z.number().optional(),
  updatedAt: z.number(),
})
const sessions = z.record(z.uuid(), session)

export type Account = z.infer<typeof account>
export type Session = z.infer<typeof session>
export type ChatGptAccountSummary = Pick<Account, 'accountId' | 'email' | 'label' | 'createdAt'>
  & Pick<Session, 'status' | 'statusDetail' | 'quotaResetAt' | 'expiresAt' | 'updatedAt'>

interface Records {
  registry: z.infer<typeof registry>
  sessions: z.infer<typeof sessions>
}

async function read<T>(path: string, schema: z.ZodType<T>): Promise<T | undefined> {
  try {
    return schema.parse(JSON.parse(await readFile(path, 'utf8')))
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return
    // JSON.parse and validation errors can quote fragments of the credentials.
    throw failure('protocol_error', 'Cannot read the saved ChatGPT credentials')
  }
}

async function renameWithRetry(from: string, to: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(from, to)
    } catch (error) {
      if (process.platform !== 'win32' || attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(String(errorCode(error)))) throw error
      await sleep(20 * 2 ** attempt)
    }
  }
}

async function write(path: string, json: string) {
  const tmp = `${path}.${randomUUID()}.tmp`
  const file = await open(tmp, 'wx', 0o600)
  try {
    try {
      await file.writeFile(json + '\n')
      await file.sync()
    } finally {
      await file.close()
    }
    if (process.platform !== 'win32') await chmod(tmp, 0o600)
    await renameWithRetry(tmp, path)
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
}

/** Both files are shared across accounts. Serialize all read-modify-write operations on the same lock. */
export class ChatGptStore {
  private readonly registryPath: string
  private readonly sessionsPath: string

  constructor(storage: Pick<Storage, 'path'>) {
    this.registryPath = storage.path('chatgpt/registry') + '.json'
    this.sessionsPath = storage.path('chatgpt/sessions') + '.json'
  }

  async locked<T>(work: (records: Records) => T | Promise<T>): Promise<T> {
    return withFileLock(this.sessionsPath + '.lock', async () => {
      const saved = await read(this.registryPath, registry)
      const tokens = await read(this.sessionsPath, sessions) ?? {}
      const previousIndex = JSON.stringify(saved)
      const before = JSON.stringify(tokens)
      const records: Records = {
        registry: saved ?? { ext_agent_host_id: `urn:uuid:${randomUUID()}`, accounts: [] },
        sessions: tokens,
      }
      const result = await work(records)
      const metadata = registry.safeParse(records.registry)
      const credentials = sessions.safeParse(records.sessions)
      if (!metadata.success || !credentials.success) throw failure('protocol_error', 'Invalid ChatGPT account data')
      const next = JSON.stringify(credentials.data)
      const index = JSON.stringify(metadata.data)
      if (next !== before) await write(this.sessionsPath, next)
      if (index !== previousIndex) await write(this.registryPath, index)
      return result
    }).catch((error: unknown) => {
      if (error instanceof ProviderError || (error instanceof Error && error.name === 'AbortError')) throw error
      const code = errorCode(error)
      throw failure('temporarily_unavailable', 'Cannot access the ChatGPT credential store', {
        upstreamCode: typeof code === 'string' ? code : undefined,
      })
    })
  }
}
