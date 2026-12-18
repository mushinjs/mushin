import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startInstance, type TestInstance, waitFor } from './helpers/instance'
import { createMockNapCat } from './helpers/mock-napcat'
import { startMockQQ } from './helpers/mock-qq'

let app: TestInstance
let qq: Awaited<ReturnType<typeof startMockQQ>>
let napcat: Awaited<ReturnType<typeof createMockNapCat>>
const requests: any[][] = []
const image = { type: 'image', url: expect.stringMatching(/^data:image\/png;base64,iVBOR/) }
const text = (text: string) => ({ type: 'text', data: { text } })
const reply = (id: number) => ({ type: 'reply', data: { id: String(id) } })
const picture = { type: 'image', data: { file: 'photo.png' } }

beforeAll(async () => {
  app = await startInstance()
  qq = await startMockQQ()
  napcat = await createMockNapCat()
  vi.spyOn(app.ctx.get('llm')!, 'chat').mockImplementation(async ({ messages }) => {
    requests.push(structuredClone(messages))
    const source = { kind: 'llm' as const, provider: 'mock', model: 'mock', latencyMs: 0 }
    return { text: 'ok', toolCalls: [], providerName: 'mock', ...source, source }
  })
  for (const adapter of [
    { type: 'qq', config: { appId: 'app1', secret: 'secret-secret', endpoint: qq.url, tokenEndpoint: qq.url + '/app/getAppAccessToken' } },
    { type: 'onebot', config: { mode: 'forward', url: napcat.url } },
  ]) {
    const bot = await app.call('bots.create', { name: adapter.type, adapter })
    await waitFor(async () => (await app.call('bots.get', { id: bot.id })).status === 'online')
    const source = adapter.type === 'qq' ? 'chat' : 'node'
    await app.call('flows.create', {
      name: adapter.type, bots: [bot.id],
      nodes: [
        { id: 'on', type: 'trigger.message', config: {} },
        { id: 'ask', type: 'ai.chat', config: { prompt: [{ kind: 'history', rounds: 5, source }, { kind: 'message' }] } },
      ],
      edges: [{ source: 'on', sourceHandle: 'exec:next', target: 'ask', targetHandle: 'exec' }],
    })
  }
  napcat.respond('get_image', { url: qq.url + '/photo.png' })
})

afterAll(async () => {
  vi.restoreAllMocks()
  await app?.stop()
  await napcat?.close()
  await qq?.close()
})

async function ask(send: () => void) {
  const index = requests.length
  send()
  return waitFor(() => requests[index])
}

describe('images sent to ai.chat through live adapter connections', () => {
  it('reads an embedded QQ quote, a direct photo and a follow-up in chat history', async () => {
    const attachments = [{ content_type: 'image/png', url: qq.url + '/photo.png' }]
    const send = (id: string, data: object) => ask(() => qq.dispatch('C2C_MESSAGE_CREATE', { id, author: { user_openid: 'A' }, ...data }))
    const quoted = await send('q1', {
      content: '这图里说的什么', message_type: 103, message_scene: { ext: ['ref_msg_idx=old=='] },
      msg_elements: [{ msg_idx: 'other', content: 'wrong' }, { msg_idx: 'old==', content: '长曝光', attachments }],
    })
    expect(quoted.at(-1).content).toEqual([{ type: 'text', text: '<quote>\n长曝光\n</quote>\n这图里说的什么' }, image])
    const direct = await send('q2', { attachments, message_scene: { ext: ['msg_idx=photo=='] } })
    expect(direct.at(-1).content[1]).toEqual(image)
    const follow = await send('q3', { content: '你能看清吗？' })
    expect(follow.at(-1).content).toBe('你能看清吗？')
    expect(follow.at(-2).content).toEqual([{ type: 'text', text: '[image]' }, image])
    const indexed = await send('q4', { content: '再看', message_scene: { ext: ['ref_msg_idx=photo=='] } })
    expect(indexed.at(-1).content[1]).toEqual(image)
    expect(indexed.filter(line => Array.isArray(line.content))).toHaveLength(1)
  })

  it('uses OneBot get_msg and get_image, rejecting a quote from another group', async () => {
    napcat.respond('get_msg', { message_type: 'group', group_id: 500, message: [text('caption'), picture] })
    const messages = await ask(() => napcat.pushGroupMessage('500', '42', [reply(-7), text('read')]))
    expect(messages.at(-1).content).toEqual([{ type: 'text', text: expect.stringContaining('caption') }, image])
    expect(napcat.sent).toContainEqual({ action: 'get_msg', params: { message_id: -7 } })
    expect(napcat.sent).toContainEqual({ action: 'get_image', params: { file: 'photo.png' } })
    const follow = await ask(() => napcat.pushGroupMessage('500', '42', [text('again')]))
    expect(follow.find(line => line.role === 'user').content[1]).toEqual(image)
    expect(napcat.sent.filter(call => call.action === 'get_msg' && call.params.message_id === -7)).toHaveLength(1)
    const other = await ask(() => napcat.pushGroupMessage('501', '42', [reply(-7), text('read')]))
    expect(other.at(-1).content).not.toContain('caption')
    expect(typeof other.at(-1).content).toBe('string')
  })

  it('limits private OneBot quotes to the conversation peer', async () => {
    napcat.respond('get_msg', { message_type: 'private', sender: { user_id: 42 }, message: [picture] })
    const messages = await ask(() => napcat.pushPrivateMessage('42', [reply(88), text('read')]))
    expect(messages.at(-1).content[1]).toEqual(image)
    const other = await ask(() => napcat.pushPrivateMessage('43', [reply(88), text('read')]))
    expect(other.at(-1).content).toContain('unavailable')
  })

  it('keeps the question when a quoted QQ URL has expired', async () => {
    const messages = await ask(() => qq.dispatch('C2C_MESSAGE_CREATE', {
      id: 'expired', author: { user_openid: 'B' }, content: 'read this', message_type: 103,
      msg_elements: [{ attachments: [{ content_type: 'image/png', url: qq.url + '/expired.png' }] }],
    }))
    expect(typeof messages.at(-1).content).toBe('string')
    expect(messages.at(-1).content).toContain('read this')
    expect(JSON.stringify(messages)).not.toContain('expired.png')
  })

  it('restores a OneBot image from node history and resolves a local reply without get_msg', async () => {
    let id = 0
    await ask(() => { id = napcat.pushGroupMessage('502', '42', [picture]) })
    const follow = await ask(() => napcat.pushGroupMessage('502', '42', [text('again')]))
    expect(follow.find(line => line.role === 'user').content[1]).toEqual(image)
    const quoted = await ask(() => napcat.pushGroupMessage('502', '42', [reply(id), text('which?')]))
    expect(quoted.at(-1).content[1]).toEqual(image)
    expect(napcat.sent.some(call => call.action === 'get_msg' && call.params.message_id === id)).toBe(false)
  })
})
