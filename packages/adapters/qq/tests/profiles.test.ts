import { afterEach, expect, it, vi } from 'vitest'
import { QQApi } from '../src/api'
import { decodeMessage } from '../src/message'
import { QQProfiles, selfProfile } from '../src/profiles'

const api = () => new QQApi({ appId: 'test', secret: 'test' })
const type = 'C2C_MESSAGE_CREATE'
const message = () => decodeMessage(type, { author: { user_openid: 'FRIEND' } })!

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('refreshes positive and negative cache entries and isolates bots', async () => {
  vi.useFakeTimers()
  const client = api()
  const get = vi.spyOn(client, 'request').mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({ username: 'Ann' }).mockResolvedValue({ username: 'New' })
  const profiles = new QQProfiles(client)
  await profiles.enrich(message(), type, {})
  await profiles.enrich(message(), type, {})
  expect(get).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(61_000)
  const found = message()
  await profiles.enrich(found, type, {})
  expect(found.user.name).toBe('Ann')
  await profiles.enrich(message(), type, {})
  expect(get).toHaveBeenCalledTimes(2)
  const other = message()
  await new QQProfiles(client).enrich(other, type, {})
  expect(other.user.name).toBe('New')
  vi.advanceTimersByTime(30 * 60_000)
  const refreshed = message()
  await profiles.enrich(refreshed, type, {})
  expect(refreshed.user.name).toBe('New')
  expect(get).toHaveBeenCalledTimes(4)
})

it('uses inline profile fields without calling QQ and preserves guild nicknames', async () => {
  const client = api()
  const get = vi.spyOn(client, 'request')
  const profiles = new QQProfiles(client)
  const incoming = message()
  await profiles.enrich(incoming, type, { username: 'Ann', avatar: '//thirdqq.qlogo.cn/a' })
  expect(incoming.user).toMatchObject({ name: 'Ann', avatar: 'https://thirdqq.qlogo.cn/a' })
  const guild = decodeMessage('MESSAGE_CREATE', { channel_id: '7', author: { id: '1' }, member: { nick: 'Nickname' } })!
  await profiles.enrich(guild, 'MESSAGE_CREATE', { username: 'Name' })
  expect(guild.user.name).toBe('Nickname')
  expect(get).not.toHaveBeenCalled()
})

it('keeps the gateway identity if the profile endpoint fails', async () => {
  const client = api()
  vi.spyOn(client, 'request').mockRejectedValue(new Error('unavailable'))
  expect(await selfProfile(client, { id: '9001', username: 'Bot', avatar: 'http://thirdqq.qlogo.cn/b' }))
    .toMatchObject({ id: '9001', name: 'Bot', avatar: 'https://thirdqq.qlogo.cn/b', account: undefined })
})
