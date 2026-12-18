import { expect, it } from 'vitest'
import { startInstance, waitFor } from './helpers/instance'
import { createMockNapCat } from './helpers/mock-napcat'
import { startMockQQ } from './helpers/mock-qq'

it('retains QQ and OneBot identities while stopped and across restarts, then refreshes on login', async () => {
  const qq = await startMockQQ()
  const nap = await createMockNapCat()
  let app = await startInstance()
  try {
    const onebot = { type: 'onebot', config: { mode: 'forward', url: nap.url } }
    const official = { type: 'qq', config: { appId: 'app1', secret: 'secret-secret', endpoint: qq.url, tokenEndpoint: qq.url + '/app/getAppAccessToken' } }
    const create = async (adapter: typeof onebot | typeof official) => {
      const { id } = await app.call('bots.create', { name: adapter.type, adapter })
      await waitFor(async () => (await app.call('bots.get', { id })).status === 'online')
      await app.call('bots.stop', { id })
      return id
    }
    const a = await create(onebot)
    const b = await create(official)
    const check = async () => {
      expect(await app.call('bots.get', { id: a })).toMatchObject({ status: 'offline', selfId: nap.selfId, selfName: 'MockBot', selfAvatar: expect.stringContaining('nk=' + nap.selfId) })
      expect(await app.call('bots.get', { id: b })).toMatchObject({ status: 'offline', selfId: '9001', selfName: 'Mock QQ Bot', selfAccount: '4016301984', selfAvatar: 'https://thirdqq.qlogo.cn/mock/bot' })
    }
    await check()
    const baseDir = app.baseDir
    await app.stop({ keep: true })
    app = await startInstance({ baseDir })
    await check()
    qq.self.username = 'Updated'
    await app.call('bots.start', { id: b })
    await waitFor(async () => (await app.call('bots.get', { id: b })).selfName === 'Updated')
    await app.call('bots.stop', { id: b })
    expect((await app.call('bots.get', { id: b })).selfName).toBe('Updated')
    await app.call('bots.update', { id: b, adapter: { type: 'qq', config: { ...official.config, appId: 'app2' } } })
    expect((await app.call('bots.get', { id: b })).selfAccount).toBeUndefined()
  } finally {
    await app.stop()
    await nap.close()
    await qq.close()
  }
})
