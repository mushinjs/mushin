import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Request } from '@cordisjs/plugin-server'
import { type Context, MushinError, z } from '@mushinjs/core'
import type { McpDevice, McpDevices } from './mcp'
import { appSkills, reviewSkills, skillName } from './mcp-skills'

const storeKey = 'console/mcp-devices'
const codeLifetime = 5 * 60_000
const accessLifetime = 15 * 60_000
const codeAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const secret = (prefix: string) => prefix + randomBytes(32).toString('base64url')
const label = z.string().trim().min(1).max(80).regex(/^[^\p{Cc}\p{Cf}]+$/u)
const startInput = z.object({ client: label, device: label })
const decision = z.object({
  id: z.string(), approve: z.boolean(),
  botIds: z.array(z.string().min(1)).max(500).default([]),
  skillNames: z.array(skillName).default([]),
  allowControl: z.boolean().default(false),
})

interface StoredDevice extends McpDevice {
  createdAt: number
  lastUsedAt?: number
  refreshHash: string
}

interface Application {
  id: string
  client: string
  device: string
  code: string
  expiresAt: number
  grant?: Pick<McpDevice, 'botIds' | 'allowControl' | 'skillNames'> | false
}

/** Device transport is for the local stdio bridge only. Never trust a forwarded client IP. */
export function isLocalRequest(req: Request) {
  const address = req._req.socket.remoteAddress
  return (address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1')
    && /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(req.headers.get('host') ?? '')
    && !['origin', 'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip'].some(name => req.headers.has(name))
}

function cliPath(baseDir: string) {
  for (const from of [join(baseDir, 'package.json'), import.meta.url]) {
    try {
      const manifest = createRequire(from).resolve('@mushinjs/cli/package.json')
      return join(dirname(manifest), 'bin', 'mushin.js')
    } catch {}
  }
}

/** The human code can only identify a request to an admin. Only its private ticket can collect the grant. */
export class Pairing implements McpDevices {
  private requests = new Map<string, Application>()
  private access = new Map<string, { id: string; expiresAt: number }>()
  private devices: StoredDevice[] = []
  private writes = Promise.resolve()
  private starts: number[] = []
  private misses: number[] = []

  constructor(private home: Context, private changed: () => void) {}

  async load() {
    this.devices = await this.home.storage.get<StoredDevice[]>(storeKey) ?? []
  }

  private update(change: (devices: StoredDevice[]) => StoredDevice[]) {
    const save = this.writes.then(async () => {
      const next = change(this.devices)
      await this.home.storage.set(storeKey, next)
      this.devices = next
      this.changed()
    })
    this.writes = save.catch(() => {})
    return save
  }

  private clean(now: number) {
    for (const [ticket, request] of this.requests) if (request.expiresAt <= now) this.requests.delete(ticket)
    for (const [key, access] of this.access) if (access.expiresAt <= now) this.access.delete(key)
  }

  private start(input: z.output<typeof startInput>, host: string) {
    const now = Date.now()
    this.clean(now)
    this.starts = this.starts.filter(time => time > now - 60_000)
    if (this.starts.length >= 20 || this.requests.size >= 64) throw new MushinError('unavailable', 'Too many pairing requests')
    this.starts.push(now)
    let code: string
    do {
      const raw = Array.from({ length: 8 }, () => codeAlphabet[randomInt(codeAlphabet.length)]).join('')
      code = raw.slice(0, 4) + '-' + raw.slice(4)
    } while ([...this.requests.values()].some(item => item.code === code))
    const ticket = secret('mcp_pair_')
    const expiresAt = now + codeLifetime
    this.requests.set(ticket, { ...input, id: randomUUID(), code, expiresAt })
    return { ticket, code, expiresAt, intervalMs: 500, link: 'http://' + host + '/settings/agents#pair=' + code }
  }

  private review(input: string) {
    const now = Date.now()
    this.clean(now)
    this.misses = this.misses.filter(time => time > now - 60_000)
    if (this.misses.length >= 10) throw new MushinError('unavailable', 'Too many attempts. Wait one minute.')
    const code = input.toUpperCase().replace(/[\s-]/g, '')
    const request = [...this.requests.values()].find(item => item.grant === undefined && item.code.replace('-', '') === code)
    if (!request) {
      this.misses.push(now)
      throw new MushinError('not_found', 'Invalid or expired pairing code')
    }
    const { id, client, device, expiresAt } = request
    return { id, client, device, expiresAt }
  }

  private async decide({ id, approve, botIds, allowControl, skillNames }: z.output<typeof decision>) {
    if (approve && skillNames.length) {
      const available = new Set(await appSkills(this.home.baseDir))
      if (skillNames.some(name => !available.has(name))) throw new MushinError('invalid_input', 'Unknown skill')
    }
    const request = [...this.requests.values()].find(item => item.id === id)
    if (!request || request.grant !== undefined || request.expiresAt <= Date.now()) {
      throw new MushinError('not_found', 'Pairing request expired or already answered')
    }
    const available = new Set(this.home.get('bots')?.list().map(bot => bot.id))
    if (approve && botIds.some(bot => !available.has(bot))) throw new MushinError('invalid_input', 'Unknown bot')
    request.grant = approve && {
      botIds: [...new Set(botIds)], allowControl: allowControl && botIds.length > 0, skillNames: [...new Set(skillNames)],
    }
    return { ok: true }
  }

  private issue(id: string, refreshToken: string) {
    const accessToken = secret('mcp_at_')
    const expiresAt = Date.now() + accessLifetime
    this.clean(Date.now())
    // A client can have several open workspaces, but repeatedly refreshing must not grow this map indefinitely.
    const active = [...this.access].filter(([, access]) => access.id === id)
    if (active.length >= 32) this.access.delete(active[0][0])
    this.access.set(digest(accessToken), { id, expiresAt })
    return { id, refreshToken, accessToken, expiresAt }
  }

  private async poll(ticket: string) {
    const request = this.requests.get(ticket)
    if (!request || request.expiresAt <= Date.now()) return { status: 'expired' }
    if (request.grant === undefined) return { status: 'pending' }
    // Consume before the first await, so simultaneous polls cannot collect the same grant twice.
    this.requests.delete(ticket)
    if (!request.grant) return { status: 'denied' }
    const { id, client, device, grant } = request
    const refreshToken = secret('mcp_rt_')
    const record = { id, client, device, ...grant, createdAt: Date.now(), refreshHash: digest(refreshToken) }
    await this.update(devices => [...devices, record])
    return { status: 'approved', ...this.issue(id, refreshToken) }
  }

  private refresh(token: string) {
    const hash = digest(token)
    const device = this.devices.find(item => item.refreshHash === hash)
    if (!device) throw new MushinError('unauthorized', 'Pair this client again')
    return this.issue(device.id, token)
  }

  async authenticate(token: string): Promise<McpDevice | undefined> {
    const access = this.access.get(digest(token))
    if (!access || access.expiresAt <= Date.now()) return
    const device = this.devices.find(item => item.id === access.id)
    if (!device) return
    const now = Date.now()
    if (!device.lastUsedAt || now - device.lastUsedAt >= 60_000) {
      await this.update(devices => devices.map(item => item.id === access.id ? { ...item, lastUsedAt: now } : item))
    }
    const current = this.devices.find(item => item.id === access.id)
    if (!current) return
    const { id, client, device: name, botIds, allowControl, skillNames = [] } = current
    return { id, client, device: name, botIds, allowControl, skillNames }
  }

  private async revoke(id: string) {
    await this.update(devices => devices.filter(item => item.id !== id))
    for (const [key, access] of this.access) if (access.id === id) this.access.delete(key)
    return { ok: true }
  }

  *serve() {
    const { server, actions } = this.home
    // These three requests are the only non-admin endpoints for pairing. They cannot authorize a device.
    for (const action of ['start', 'poll', 'refresh'] as const) {
      server.post('/mcp/pair/' + action, async (req, res) => {
        res.headers.set('cache-control', 'no-store')
        if (!isLocalRequest(req)) {
          res.status = 403
          res.json({ error: 'Local bridge required' })
          return
        }
        try {
          if (req.headers.get('content-type')?.split(';')[0] !== 'application/json'
            || !(Number(req.headers.get('content-length')) > 0 && Number(req.headers.get('content-length')) <= 4096)) {
            throw new MushinError('invalid_input', 'Expected a small JSON request')
          }
          const body = await req.json().catch(() => null)
          if (action === 'start') res.json(this.start(startInput.parse(body), req.headers.get('host')!))
          if (action === 'poll') res.json(await this.poll(z.string().parse(body?.ticket)))
          if (action === 'refresh') res.json(this.refresh(z.string().parse(body?.refreshToken)))
        } catch (error) {
          res.status = error instanceof MushinError ? error.status : error instanceof z.ZodError ? 400 : 500
          if (action === 'start' && error instanceof MushinError && error.code === 'unavailable') res.status = 429
          res.json({ error: error instanceof MushinError ? error.message : 'Pairing failed' })
        }
      })
    }

    yield actions.define({
      name: 'pairing.list', description: 'List paired MCP devices and local bridge settings.', fairy: false, risk: 'read',
      input: z.object({}),
      handler: () => {
        const host = server.host === '::1' ? '[::1]' : server.host === 'localhost' ? 'localhost' : '127.0.0.1'
        const cli = cliPath(this.home.baseDir)
        return {
          base: 'http://' + host + ':' + server.port,
          command: cli ? realpathSync.native(process.execPath) : 'mushin', args: cli ? [cli] : [],
          devices: this.devices.map(({ refreshHash, ...device }) => device),
        }
      },
    })
    yield actions.define({
      name: 'pairing.review', description: 'Review a pending local MCP connection.', fairy: false, risk: 'read',
      input: z.object({ code: z.string().max(32) }),
      handler: async ({ code }) => ({ ...this.review(code), skills: await reviewSkills(this.home.baseDir) }),
    })
    yield actions.define({
      name: 'pairing.decide', description: 'Approve or reject a local MCP connection.', fairy: false, risk: 'dangerous',
      input: decision, handler: input => this.decide(input),
    })
    yield actions.define({
      name: 'pairing.revoke', description: 'Revoke a paired MCP device.', fairy: false, risk: 'dangerous',
      input: z.object({ id: z.string() }), handler: ({ id }) => this.revoke(id),
    })
  }
}
