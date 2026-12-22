import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { defaultConfig, start } from '../src/start'
import { startInstance, type TestInstance, waitFor } from './helpers/instance'
import { createMockNapCat } from './helpers/mock-napcat'
import { createMockOpenAI } from './helpers/mock-openai'

let app: TestInstance
let llm: Awaited<ReturnType<typeof createMockOpenAI>>
let napcat: Awaited<ReturnType<typeof createMockNapCat>>
let botId: string
let flowId: string

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const groupReplies = () => napcat.sent.filter((call) => call.action === 'send_group_msg')
  .map((call) => call.params.message.find((segment: any) => segment.type === 'text')?.data.text)

async function say(text: string) {
  const before = (await app.call<any[]>('bots.messages', { id: botId, limit: 500 })).length
  napcat.pushGroupMessage('500', '42', [{ type: 'text', data: { text } }])
  await waitFor(async () => (await app.call<any[]>('bots.messages', { id: botId, limit: 500 })).length > before)
  await sleep(250)
}

const pingPong = {
  name: 'Ping pong',
  nodes: [
    { id: 'trigger', type: 'trigger.keyword', label: 'ping', config: { keywords: ['ping'], mode: 'exact' }, intercept: 'global' },
    { id: 'answer', type: 'action.reply', label: 'Say pong', config: { text: 'pong, {user}' } },
  ],
  edges: [{ source: 'trigger', sourceHandle: 'exec:next', target: 'answer', targetHandle: 'exec' }],
}

beforeAll(async () => {
  llm = await createMockOpenAI()
  llm.setFallback({ text: 'LLM chat answered' })
  napcat = await createMockNapCat()
  app = await startInstance()
  await app.call('providers.create', { name: 'Mock', type: 'openai', config: { baseURL: llm.baseURL, apiKey: 'sk-test-1234567890' }, models: ['mock-model'] })
  const bot = await app.call('bots.create', {
    name: 'Flowy',
    adapter: { type: 'onebot', config: { mode: 'forward', url: napcat.url } },
    plugins: [{ package: '@mushinjs/bot-plugin-llm-chat', config: { trigger: 'always', cooldown: 0, userLimit: 0 } }],
  })
  botId = bot.id
  await waitFor(async () => (await app.call('bots.get', { id: botId })).status === 'online')
})

afterAll(async () => {
  await app?.stop()
  await napcat?.close()
  await llm?.close()
})

describe('flows', () => {
  it('lists the built-in node types with their ports', async () => {
    const types = await app.call<any[]>('flows.nodeTypes')
    const byType = Object.fromEntries(types.map((type) => [type.type, type]))
    expect(Object.keys(byType)).toEqual(expect.arrayContaining(['trigger.keyword', 'logic.if', 'ai.chat', 'ai.classify', 'action.reply']))
    expect(byType['logic.if']).toMatchObject({ kind: 'action', execIn: true, execOut: ['true', 'false'] })
    expect(byType['ai.classify'].execOutFrom).toEqual({ key: 'labels', extra: ['other'] })
    expect(byType['trigger.keyword'].configSchema.properties.mode.enum).toEqual(['contains', 'startsWith', 'exact'])
  })

  it('creates a flow, lays it out and turns the flows plugin on for its bots', async () => {
    const flow = await app.call('flows.create', { ...pingPong, bots: [botId] })
    flowId = flow.id
    expect(flow.source).toEqual({ kind: 'user' })
    expect(flow.issues).toEqual([])
    expect(flow.nodes.every((node: any) => Number.isFinite(node.position.x) && Number.isFinite(node.position.y))).toBe(true)
    const plugins = await app.call<any[]>('bots.plugins.list', { id: botId })
    expect(plugins.find((plugin) => plugin.package === '@mushinjs/bot-plugin-flows')).toMatchObject({ enabled: true, status: 'active' })
  })

  it('answers through the flow before LLM chat, with flow provenance', async () => {
    const dashboard = await app.connect()
    const calls = llm.requests.length
    await say('ping')
    expect(groupReplies().at(-1)).toBe('pong, user42')
    expect(llm.requests.length).toBe(calls)
    const reply = (await app.call<any[]>('bots.messages', { id: botId })).at(-1)
    expect(reply.source).toEqual({ kind: 'flow', flow: 'Ping pong', node: 'Say pong' })

    const runs = await app.call<any[]>('flows.runs', { id: flowId })
    expect(runs.at(-1)).toMatchObject({ botId, test: false, text: 'ping', replies: ['pong, user42'] })
    expect(runs.at(-1).steps.map((step: any) => step.nodeId)).toEqual(['trigger', 'answer'])
    await waitFor(() => dashboard.events.some((event) => event.name === 'flows/run' && event.data.flowId === flowId))
    dashboard.close()
  })

  it('leaves unmatched messages to the other plugins', async () => {
    await say('hello there')
    expect(groupReplies().at(-1)).toBe('LLM chat answered')
  })

  it('waits for the same runner when two flows first attach to a bot concurrently', async () => {
    const { id } = await app.call('bots.create', {
      name: 'Concurrent', adapter: { type: 'onebot', config: { mode: 'forward', url: napcat.url } },
    })
    const { bots, flows, storage } = app.ctx
    const runner = '@mushinjs/bot-plugin-flows'
    const save = storage.set.bind(storage)
    let resume!: () => void
    const gate = new Promise<void>(resolve => { resume = resolve })
    // Pause after enabled becomes visible but before reloadPlugin installs the runner.
    const writes = vi.spyOn(storage, 'set').mockImplementation(async (key, value) => {
      if (key === 'bots' && bots.get(id).plugins.some(entry => entry.package === runner && entry.enabled)) await gate
      return save(key, value)
    })
    const attached = () => flows.list().filter(flow => flow.bots.includes(id))
    const pending: Promise<unknown>[] = []
    try {
      await waitFor(() => bots.status(id).status === 'online')
      pending.push(flows.create({ name: 'First', bots: [id] }))
      await waitFor(() => bots.get(id).plugins.some(entry => entry.package === runner && entry.enabled))
      pending.push(flows.create({ name: 'Second', bots: [id] }))
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(attached()).toHaveLength(0)
      resume()
      await Promise.all(pending)
      expect(attached()).toHaveLength(2)
      expect((await bots.plugins(id)).find(plugin => plugin.package === runner)?.status).toBe('active')
    } finally {
      resume()
      await Promise.allSettled(pending)
      writes.mockRestore()
      for (const flow of attached()) await flows.remove(flow.id)
      await bots.remove(id)
    }
  })

  it('tests a flow without sending anything', async () => {
    const sent = napcat.sent.length
    const result = await app.call('flows.test', { id: flowId, text: 'ping', userName: 'Ann' })
    expect(result.matched).toBe(true)
    expect(result.trace.replies).toEqual(['pong, Ann'])
    expect(result.trace.test).toBe(true)
    expect(napcat.sent.length).toBe(sent)
  })

  it('reports issues on update and skips a broken flow until it is fixed', async () => {
    const broken = await app.call('flows.update', {
      id: flowId,
      edges: [...pingPong.edges, { source: 'trigger', sourceHandle: 'exec:next', target: 'missing', targetHandle: 'exec' }],
    })
    expect(broken.issues.map((issue: any) => issue.message)).toEqual(['A connection points at a node that does not exist'])
    expect((await app.call<any[]>('flows.list')).find((flow) => flow.id === flowId)).toMatchObject({ errors: 1 })
    await say('ping')
    expect(groupReplies().at(-1)).toBe('LLM chat answered')
    await app.call('flows.update', { id: flowId, edges: pingPong.edges })
    await say('ping')
    expect(groupReplies().at(-1)).toBe('pong, user42')
  })

  it('keeps a disabled flow and its bots but stops it from answering', async () => {
    const off = await app.call('flows.update', { id: flowId, enabled: false })
    expect(off).toMatchObject({ enabled: false, bots: [botId] })
    expect((await app.call<any[]>('flows.list')).find((flow) => flow.id === flowId)).toMatchObject({ enabled: false })
    await say('ping')
    expect(groupReplies().at(-1)).toBe('LLM chat answered')
    const on = await app.call('flows.update', { id: flowId, enabled: true })
    expect(on.enabled).toBeUndefined()
    await say('ping')
    expect(groupReplies().at(-1)).toBe('pong, user42')
  })

  it('lets a plugin keep a flow from answering a message', async () => {
    const dispose = app.ctx.flows.useFlowFilter((flow, { session }) => flow.id === flowId && session.text === 'ping')
    await say('ping')
    expect(groupReplies().at(-1)).toBe('LLM chat answered')
    dispose()
    await say('ping')
    expect(groupReplies().at(-1)).toBe('pong, user42')
  })

  it('keeps node groups, dropping missing nodes and groups left with one node', async () => {
    const flow = await app.call('flows.create', {
      ...pingPong,
      name: 'Grouped',
      groups: [{ label: 'Pair', nodes: ['trigger', 'answer', 'missing'] }, { nodes: ['answer'] }],
    })
    expect(flow.groups).toEqual([{ id: expect.any(String), label: 'Pair', nodes: ['trigger', 'answer'] }])
    const fewer = await app.call('flows.update', { id: flow.id, nodes: pingPong.nodes.slice(0, 1), edges: [] })
    expect(fewer.groups).toBeUndefined()
    await app.call('flows.delete', { id: flow.id })
  })

  it('records the model when a flow replies with an LLM answer', async () => {
    llm.setFallback({ text: 'Flow LLM answer' })
    const flow = await app.call('flows.create', {
      name: 'Ask',
      bots: [botId],
      nodes: [
        { id: 't', type: 'trigger.keyword', config: { keywords: ['ask'], mode: 'startsWith' }, intercept: 'global' },
        { id: 'ai', type: 'ai.chat', label: 'Think', inputs: { prompt: '{{t.rest}}' } },
        { id: 'r', type: 'action.reply', label: 'Answer', inputs: { text: '{{ai.reply}}' } },
      ],
      edges: [
        { source: 't', sourceHandle: 'exec:next', target: 'ai', targetHandle: 'exec' },
        { source: 'ai', sourceHandle: 'exec:next', target: 'r', targetHandle: 'exec' },
      ],
    })
    await say('ask what is two plus two')
    expect(llm.requests.at(-1).messages.at(-1).content).toBe('what is two plus two')
    const reply = (await app.call<any[]>('bots.messages', { id: botId })).at(-1)
    expect(reply).toMatchObject({ segments: [{ data: { text: 'Flow LLM answer' } }] })
    expect(reply.source).toEqual({ kind: 'flow', flow: 'Ask', node: 'Answer', provider: 'Mock', model: 'mock-model' })
    await app.call('flows.delete', { id: flow.id })
    expect((await app.call<any[]>('flows.list')).map((item) => item.id)).not.toContain(flow.id)
  })
})

describe('commands', () => {
  const checkin = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    bots: [botId],
    nodes: [
      { id: 'cmd', type: 'trigger.command', config: { name: 'checkin', aliases: ['签到'], description: 'Daily check-in', ...extra }, intercept: 'global' },
      { id: 'say', type: 'action.reply', config: { text: 'checked in {{cmd.rest}}' } },
    ],
    edges: [{ source: 'cmd', sourceHandle: 'exec:next', target: 'say', targetHandle: 'exec' }],
  })

  it('lists command nodes and answers /help from them', async () => {
    const flow = await app.call('flows.create', checkin('Check-in'))
    const { commands } = await app.call('commands.list', { bot: botId })
    expect(commands).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'checkin', aliases: ['签到'], botId, source: { kind: 'flow', id: flow.id, name: 'Check-in', nodeId: 'cmd' } }),
      expect.objectContaining({ name: 'help', source: expect.objectContaining({ kind: 'builtin' }) }),
    ]))
    await say('/help')
    expect(groupReplies().at(-1)).toBe('可用指令：\n/checkin（/签到） —— Daily check-in\n/help —— 列出所有指令')
    await say('/签到 now')
    expect(groupReplies().at(-1)).toBe('checked in now')
    await app.call('flows.delete', { id: flow.id })
  })

  it('warns when two flows register the same command on a bot', async () => {
    const first = await app.call('flows.create', checkin('First'))
    const second = await app.call('flows.create', checkin('Second', { name: '签到' }))
    expect(second.issues).toEqual([expect.objectContaining({ severity: 'warning', nodeId: 'cmd', message: expect.stringContaining('never runs on the bot "Flowy": "/checkin" of the flow "First" (priority 0) answers first') })])
    expect(second.blocked).toEqual([expect.objectContaining({ botId, nodeId: 'cmd', certain: true, blockedBy: expect.objectContaining({ flowId: first.id }) })])
    expect((await app.call<any[]>('flows.list')).find((flow) => flow.id === second.id).blocked).toBe('all')
    expect((await app.call('flows.get', { id: first.id })).issues).toEqual([expect.objectContaining({ message: expect.stringContaining('the flow "Second"') })])

    // Unsaved edits can be previewed: with a higher priority in the draft, the second one would run first.
    const draft = { nodes: second.nodes.map((node: any) => (node.id === 'cmd' ? { ...node, priority: 5 } : node)), edges: second.edges }
    const preview = await app.call('flows.triggers', { bot: botId, flow: second.id, node: 'cmd', draft })
    expect(preview.triggers.map((slot: any) => [slot.flowName, slot.priority])).toEqual([['Second', 5], ['First', 0]])
    expect((await app.call('flows.get', { id: second.id })).nodes.find((node: any) => node.id === 'cmd').priority).toBeUndefined()

    // Moving the second one first makes it answer, and the first one is blocked instead.
    await app.call('flows.setTriggerOrder', { order: [{ flowId: second.id, nodeId: 'cmd' }, { flowId: first.id, nodeId: 'cmd' }] })
    const competing = await app.call('flows.triggers', { bot: botId, flow: first.id, node: 'cmd' })
    expect(competing.triggers.map((slot: any) => slot.flowName)).toEqual(['Second', 'First'])
    expect(competing.triggers.some((slot: any) => slot.flowName.startsWith('大模型对话'))).toBe(false)
    await say('/签到')
    expect(groupReplies().at(-1)).toBe('checked in ')
    expect((await app.call('flows.runs', { id: second.id })).at(-1)).toMatchObject({ text: '/签到' })
    expect((await app.call('flows.runs', { id: first.id })).some((run: any) => run.text === '/签到')).toBe(false)
    // The first one still answers /checkin, which the second one does not take.
    expect((await app.call<any[]>('flows.list')).find((flow) => flow.id === first.id).blocked).toBeUndefined()
    const { conflicts } = await app.call('commands.list', { bot: botId })
    expect(conflicts.map((item: any) => item.name)).toContain('签到')
    await app.call('flows.delete', { id: second.id })
    expect((await app.call('flows.get', { id: first.id })).issues).toEqual([])
    await app.call('flows.delete', { id: first.id })
  })

  it('shows where a message goes on a bot without sending it', async () => {
    const flow = await app.call('flows.create', checkin('Routed'))
    const sent = napcat.sent.length
    const route = await app.call('flows.route', { bot: botId, text: '/checkin now' })
    expect(route.triggers.find((slot: any) => slot.flowId === flow.id)).toMatchObject({ state: 'ran', keeps: true })
    expect(route.replies).toEqual([{ from: 'Routed', text: 'checked in now' }])
    // LLM chat is a flow of its own, below the others, that leaves commands alone.
    const llmChat = (result: any) => result.triggers.find((slot: any) => slot.flowName.startsWith('大模型对话'))
    expect(llmChat(route)).toMatchObject({ state: 'no-match', priority: -100 })
    const chat = await app.call('flows.route', { bot: botId, text: 'hello' })
    expect(chat.triggers.find((slot: any) => slot.flowId === flow.id).state).toBe('no-match')
    expect(llmChat(chat)).toMatchObject({ state: 'ran' })
    expect(chat.replies).toEqual([{ from: llmChat(chat).flowName, text: '[LLM skipped in this preview]' }])
    const help = await app.call('flows.route', { bot: botId, text: '/help' })
    expect(help.after.find((step: any) => step.kind === 'builtin')).toMatchObject({ state: 'answers', reply: expect.stringContaining('/checkin') })
    expect(napcat.sent.length).toBe(sent)
    await app.call('flows.delete', { id: flow.id })
  })

  it('uses the bot\'s prefixes and turns the built-in help off without a restart', async () => {
    const flow = await app.call('flows.create', checkin('Prefixed'))
    await app.call('bots.update', { id: botId, commands: { prefixes: ['#'], help: false } })
    expect((await app.call('bots.get', { id: botId })).status).toBe('online')
    await say('#checkin')
    expect(groupReplies().at(-1)).toBe('checked in ')
    expect((await app.call('commands.list', { bot: botId })).commands.map((entry: any) => entry.name)).not.toContain('help')
    expect((await app.call('flows.test', { id: flow.id, text: '#签到 x' })).trace.replies).toEqual(['checked in x'])
    await app.call('bots.update', { id: botId, commands: { prefixes: ['/'], help: true } })
    await app.call('flows.delete', { id: flow.id })
  })
})

describe('upgrading an instance', () => {
  it('adds missing essential plugins without re-adding removed optional plugins', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'mushin-upgrade-'))
    const old = defaultConfig()
    old.plugins = old.plugins.filter((entry) => entry.package !== '@mushinjs/plugin-market' && entry.package !== '@mushinjs/plugin-flows')
    old.plugins.find((entry) => entry.package === '@mushinjs/plugin-fairy')!.enabled = false
    await writeFile(join(baseDir, 'mushin.config.json'), JSON.stringify(old))
    const instance = await start({ baseDir, port: 0, quiet: true })
    const saved = JSON.parse(await readFile(join(baseDir, 'mushin.config.json'), 'utf8'))
    expect(saved.plugins.map((entry: any) => entry.package)).toContain('@mushinjs/plugin-market')
    expect(saved.plugins.map((entry: any) => entry.package)).not.toContain('@mushinjs/plugin-flows')
    expect(saved.plugins.find((entry: any) => entry.package === '@mushinjs/plugin-fairy').enabled).toBe(false)
    await instance.stop()
    await rm(baseDir, { recursive: true, force: true }).catch(() => {})
  })
})
