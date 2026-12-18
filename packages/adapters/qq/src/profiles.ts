import type { UserInfo } from '@mushinjs/core'
import type { QQApi } from './api'
import type { DecodedMessage } from './message'

function avatarUrl(value: unknown) {
  if (typeof value !== 'string' || !value) return
  try {
    const url = new URL(value.startsWith('//') ? 'https:' + value : value)
    if (url.protocol === 'http:' && /\.(qlogo\.cn|qq\.com|gtimg\.cn)$/i.test(url.hostname)) url.protocol = 'https:'
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.href
  } catch {}
}

interface Profile {
  id?: string
  username?: string
  nickname?: string
  avatar?: string
  share_url?: string
}

function profile(raw?: Profile) {
  const name = [raw?.username, raw?.nickname].find((item) => typeof item === 'string' && item.trim())?.trim()
  const avatar = avatarUrl(raw?.avatar)
  return { ...(name ? { name } : {}), ...(avatar ? { avatar } : {}) }
}

/** The share link contains the public QQ number. The user id is still needed for mentions. */
export async function selfProfile(api: QQApi, fallback: Profile & { id: string }) {
  const me = await api.request<Profile>('GET', '/users/@me', undefined, false, AbortSignal.timeout(3000)).catch(() => undefined)
  const info = { ...profile(fallback), ...profile(me) }
  let account: string | undefined
  try {
    const uin = me?.share_url && new URL(me.share_url).searchParams.get('robot_uin')
    if (uin && /^\d+$/.test(uin)) account = uin
  } catch {}
  return { ...info, id: String(me?.id || fallback.id), account }
}

/** OpenIDs belong to a single application. Share in-flight lookups only within this bot. */
export class QQProfiles {
  private entries = new Map<string, { until: number; value: Promise<Partial<UserInfo>> }>()

  constructor(private api: QQApi) {}

  private lookup(id: string) {
    const cached = this.entries.get(id)
    if (cached && cached.until > Date.now()) return cached.value
    const entry = {
      until: Date.now() + 30 * 60_000,
      value: this.api.request('GET', `/v2/users/${encodeURIComponent(id)}/info`, undefined, false, AbortSignal.timeout(2000))
        .then(profile, () => ({}))
        .then((value) => {
          if (!Object.keys(value).length) entry.until = Date.now() + 60_000
          return value
        }),
    }
    this.entries.delete(id)
    this.entries.set(id, entry)
    if (this.entries.size > 2000) this.entries.delete(this.entries.keys().next().value!)
    return entry.value
  }

  async enrich(message: DecodedMessage, type: string, author?: Profile) {
    const { user, channel } = message
    const supplied = profile(author)
    const canLookup = type === 'C2C_MESSAGE_CREATE' || type === 'GROUP_AT_MESSAGE_CREATE' || type === 'GROUP_MESSAGE_CREATE'
    if (canLookup && user.id && (!supplied.name || !supplied.avatar)) Object.assign(user, await this.lookup(user.id))
    if (supplied.name && (!user.name || canLookup)) user.name = supplied.name
    if (supplied.avatar) user.avatar = supplied.avatar
    if (channel.type === 'private' && user.name) channel.name = user.name
  }
}
