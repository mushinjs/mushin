import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startInstance, type TestInstance, waitFor } from './helpers/instance'
import { createMockNapCat } from './helpers/mock-napcat'
import { createMockOpenAI } from './helpers/mock-openai'

let app: TestInstance
let llm: Awaited<ReturnType<typeof createMockOpenAI>>
let napcat: Awaited<ReturnType<typeof createMockNapCat>>
let providerId: string
let botA: string
let botB: string

const lastSent = (action: string) => [...napcat.sent].reverse().find((call) => call.action === action)

beforeAll(async () => {
  llm = await createMockOpenAI()
  napcat = await createMockNapCat({ token: 'nap-token' })
  app = await startInstance()
})

afterAll(async () => {
  await app?.stop()
  await napcat?.close()
  await llm?.close()
})

describe('plugin tree', () => {
  it('loads every app plugin from the default config', async () => {
    const plugins = await app.call<any[]>('plugins.list')
    expect(plugins.map((p) => p.status)).toEqual(plugins.map(() => 'active'))
    expect(plugins.map((p) => p.id)).toContain('adapter-onebot')
  })

  it('rejects API calls without the admin token', async () => {
    const response = await fetch(`${app.base}/api/actions`)
    expect(response.status).toBe(401)
  })

  it('refuses to disable an essential plugin', async () => {
    await expect(app.call('plugins.disable', { id: 'bots' })).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('disables, re-enables and reloads an app plugin, and saves the change', async () => {
    const typeIds = async () => (await app.call<any[]>('providers.types')).map((type) => type.id).sort()
    expect(await typeIds()).toEqual(['anthropic', 'azure-openai', 'chatgpt', 'gemini', 'openai', 'typesafe'])

    expect(await app.call('plugins.disable', { id: 'provider-anthropic' })).toMatchObject({ enabled: false, status: 'disabled' })
    expect(await typeIds()).toEqual(['azure-openai', 'chatgpt', 'gemini', 'openai', 'typesafe'])
    const saved = JSON.parse(await readFile(join(app.baseDir, 'mushin.config.json'), 'utf8'))
    expect(saved.plugins.find((entry: any) => entry.id === 'provider-anthropic').enabled).toBe(false)

    await app.call('plugins.enable', { package: '@mushinjs/plugin-provider-anthropic' })
    await waitFor(async () => (await typeIds()).length === 6)
    await app.call('plugins.reload', { id: 'provider-anthropic' })
    await waitFor(async () => (await app.call<any[]>('plugins.list')).find((p) => p.id === 'provider-anthropic').status === 'active')
    expect(await typeIds()).toEqual(['anthropic', 'azure-openai', 'chatgpt', 'gemini', 'openai', 'typesafe'])
  })

  it('lists bot plugins in the catalog', async () => {
    const catalog = await app.call<any[]>('plugins.catalog', { kind: 'bot' })
    expect(catalog.map((entry) => entry.package).sort()).toEqual(['@mushinjs/bot-plugin-companion', '@mushinjs/bot-plugin-echo', '@mushinjs/bot-plugin-flows', '@mushinjs/bot-plugin-llm-chat'])
    const server = (await app.call<any[]>('plugins.list')).find((p) => p.id === 'server')
    expect(server.manifest).toMatchObject({ essential: true })
  })
})

describe('providers', () => {
  it('creates a provider with its key in .env and passes its test', async () => {
    const provider = await app.call('providers.create', {
      name: 'Mock',
      type: 'openai',
      config: { baseURL: llm.baseURL, apiKey: 'sk-test-1234567890' },
      models: ['mock-model'],
    })
    providerId = provider.id
    expect(provider.config.apiKey).toBe('${MOCK_API_KEY}')
    expect(await readFile(join(app.baseDir, '.env'), 'utf8')).toContain('MOCK_API_KEY=sk-test-1234567890')
    expect(await readFile(join(app.baseDir, 'data', 'core', 'providers.json'), 'utf8')).not.toContain('sk-test-1234567890')
    expect(provider.isDefault).toBe(true)
    const test = await app.call('providers.test', { id: providerId })
    expect(test).toMatchObject({ ok: true, model: 'mock-model' })
    expect((await app.call('providers.list')).ready).toBe(true)
  })

  it('keeps the stored key when an update sends it back, and replaces the value in .env with a new key', async () => {
    const [record] = (await app.call('providers.list')).providers
    await app.call('providers.update', { id: providerId, config: { ...record.config } })
    expect(app.ctx.llm.get(providerId).config.apiKey).toBe('${MOCK_API_KEY}')
    await app.call('providers.update', { id: providerId, config: { ...record.config, apiKey: 'sk-test-0987654321' } })
    expect(app.ctx.llm.get(providerId).config.apiKey).toBe('${MOCK_API_KEY}')
    const env = await readFile(join(app.baseDir, '.env'), 'utf8')
    expect(env).toContain('MOCK_API_KEY=sk-test-0987654321')
    expect(env).not.toContain('sk-test-1234567890')
    expect(await app.call('providers.test', { id: providerId })).toMatchObject({ ok: true })
  })

  it('fetches the live model list', async () => {
    expect(await app.call('providers.models', { provider: providerId })).toEqual(['mock-model'])
  })
})

describe('bots over OneBot', () => {
  it('connects a forward-mode bot to NapCat', async () => {
    const bot = await app.call('bots.create', {
      name: 'Alpha',
      adapter: { type: 'onebot', config: { mode: 'forward', url: napcat.url, token: 'nap-token' } },
      plugins: [{ package: '@mushinjs/bot-plugin-echo' }],
    })
    botA = bot.id
    expect(bot.adapter.config.token).toBe('${BOT_ALPHA_TOKEN}')
    const status = await waitFor(async () => {
      const current = await app.call('bots.get', { id: botA })
      return current.status === 'online' && current
    })
    expect(status.selfId).toBe(napcat.selfId)
    expect(status.selfAvatar).toBe(`https://q1.qlogo.cn/g?b=qq&nk=${napcat.selfId}&s=140`)
  })

  it('runs a bot plugin and records provenance on the reply', async () => {
    napcat.pushGroupMessage('500', '42', [{ type: 'text', data: { text: 'echo hello there' } }])
    const call = await waitFor(() => lastSent('send_group_msg'))
    expect(call.params).toEqual({ group_id: 500, message: [{ type: 'text', data: { text: 'hello there' } }] })

    const records = await app.call<any[]>('bots.messages', { id: botA })
    const incoming = records.find((r) => r.direction === 'in')
    const reply = records.find((r) => r.direction === 'out')
    expect(incoming).toMatchObject({ type: 'text', source: { kind: 'user' }, user: { id: '42' } })
    expect(reply).toMatchObject({
      type: 'text',
      platforms: expect.arrayContaining(['onebot', 'qq']),
      source: { kind: 'plugin', plugin: 'echo' },
      replyTo: incoming.id,
      channel: { type: 'group', id: '500' },
    })
  })

  it('replies with the LLM when mentioned and records the model as the source', async () => {
    await app.call('bots.plugins.enable', { id: botA, package: '@mushinjs/bot-plugin-llm-chat' })
    // The plugin answers through the flow it makes on the bot.
    await waitFor(async () => (await app.call<any[]>('flows.list')).some((flow) => flow.source?.plugin === '@mushinjs/bot-plugin-llm-chat' && flow.bots.includes(botA)))
    await waitFor(async () => (await app.call<any[]>('bots.plugins.list', { id: botA })).find((p) => p.package === '@mushinjs/bot-plugin-flows')?.status === 'active')
    llm.setFallback({ text: 'Hi from LLM' })
    const before = llm.requests.length
    napcat.pushGroupMessage('500', '42', [{ type: 'text', data: { text: 'just chatting' } }])
    napcat.pushGroupMessage('500', '42', [{ type: 'at', data: { qq: napcat.selfId } }, { type: 'text', data: { text: ' how are you?' } }])
    await waitFor(() => lastSent('send_group_msg')?.params.message[0].data.text === 'Hi from LLM')
    expect(llm.requests.length).toBe(before + 1)
    const request = llm.requests.at(-1)
    expect(request.messages.at(-1).content).toBe('user42: how are you?')
    // The unmentioned message is kept as context.
    expect(request.messages.some((m: any) => m.content === 'user42: just chatting')).toBe(true)

    const reply = (await app.call<any[]>('bots.messages', { id: botA })).at(-1)
    expect(reply.source).toMatchObject({ kind: 'flow', node: '回复', provider: 'Mock', model: 'mock-model' })
  })

  it('loads a local TypeScript bot plugin from the instance plugins folder', async () => {
    const dir = join(app.baseDir, 'plugins', 'shout')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      name: 'mushin-bot-plugin-shout',
      version: '0.0.1',
      type: 'module',
      exports: { '.': './index.ts' },
      mushin: { kind: 'bot', displayName: 'Shout' },
    }))
    await writeFile(join(dir, 'index.ts'), [
      "import type { Context } from '@mushinjs/core'",
      "export const name = 'shout'",
      "export const inject = ['bot']",
      'export function apply(ctx: Context) {',
      '  ctx.bot.middleware(async (session, next) => {',
      "    if (!session.text.startsWith('shout ')) return next()",
      '    const loud: string = session.text.slice(6).toUpperCase()',
      '    await session.send(loud)',
      '  })',
      '}',
    ].join('\n'))

    const catalog = await app.call<any[]>('plugins.catalog', { kind: 'bot', refresh: true })
    expect(catalog.find((entry) => entry.package === 'mushin-bot-plugin-shout')).toMatchObject({ local: true })
    await app.call('bots.plugins.enable', { id: botA, package: 'mushin-bot-plugin-shout' })
    napcat.pushGroupMessage('500', '42', [{ type: 'text', data: { text: 'shout hello' } }])
    await waitFor(() => lastSent('send_group_msg')?.params.message[0].data.text === 'HELLO')
    const reply = (await app.call<any[]>('bots.messages', { id: botA })).at(-1)
    expect(reply.source).toEqual({ kind: 'plugin', plugin: 'shout' })
  })

  it('shows plugin state per bot', async () => {
    const plugins = await app.call<any[]>('bots.plugins.list', { id: botA })
    const byName = Object.fromEntries(plugins.map((p) => [p.package, p]))
    expect(byName['@mushinjs/bot-plugin-echo']).toMatchObject({ enabled: true, status: 'active' })
    expect(byName['mushin-bot-plugin-shout']).toMatchObject({ enabled: true, status: 'active' })
    // LLM chat keeps its settings in its flow.
    expect(byName['@mushinjs/bot-plugin-llm-chat']).toMatchObject({ enabled: true, status: 'active' })
    expect(Object.keys(byName['@mushinjs/bot-plugin-llm-chat'].configSchema.properties ?? {})).toEqual([])
  })

  it('accepts a reverse-mode connection with the right token only', async () => {
    const bot = await app.call('bots.create', {
      name: 'Beta',
      adapter: { type: 'onebot', config: { mode: 'reverse', token: 'rev-token' } },
    })
    botB = bot.id
    const url = `ws://127.0.0.1:${app.port}/onebot/${botB}`
    await expect(napcat.connectTo(url, 'wrong')).rejects.toThrow()
    await napcat.connectTo(url, 'rev-token')
    await waitFor(async () => (await app.call('bots.get', { id: botB })).status === 'online')
  })

  it('stays online when an extra client connects with a wrong token, and logs why it was rejected', async () => {
    const url = `ws://127.0.0.1:${app.port}/onebot/${botB}`
    await expect(napcat.connectTo(url, 'wrong-token')).rejects.toThrow()
    await expect(napcat.connectTo(url)).rejects.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect((await app.call('bots.get', { id: botB })).status).toBe('online')

    const lines = await app.call<any[]>('bots.logs', { id: botB })
    const texts = lines.map((line) => `${line.type} ${line.name}: ${line.text}`)
    expect(texts.some((t) => /^info onebot: OneBot client connected from 127\.0\.0\.1.*self id 10001, role Universal/.test(t))).toBe(true)
    // NapCat's lifecycle event and the accepted socket both ask for a login; it must run once.
    expect(texts.filter((t) => t.includes('logged in as MockBot (10001)'))).toHaveLength(1)
    expect(texts.some((t) => /^warn onebot: rejected an extra connection .*Authorization header \(11 characters\) does not match the bot's token \(9 characters\)\. The current connection stays up\./.test(t))).toBe(true)
    expect(texts.some((t) => t.includes('the OneBot client sent no token'))).toBe(true)
    expect(JSON.stringify(lines)).not.toContain('rev-token')
    // Lines are attributed to the bot that wrote them.
    expect(lines.every((line) => line.botId === botB)).toBe(true)
    expect((await app.call<any[]>('bots.logs', { id: botA })).some((line) => line.text.includes('extra connection'))).toBe(false)
  })

  it('keeps bot lines out of the global log, in history and live', async () => {
    const dashboard = await app.connect()
    const url = `ws://127.0.0.1:${app.port}/onebot/${botB}`
    await expect(napcat.connectTo(url, 'still-wrong')).rejects.toThrow()
    // The rejection reaches the dashboard as a bot log line...
    await waitFor(() => dashboard.events.some((event) => event.name === 'bots/log' && event.data.text.includes('rejected an extra connection')))

    // ...but never as a global one, neither in history nor live.
    const global = await app.call<any[]>('logs.recent', { limit: 1000 })
    expect(global.some((line) => /logged in as|rejected an extra connection|status: /.test(line.text))).toBe(false)
    expect(global.some((line) => line.text.includes('dashboard at'))).toBe(true)
    expect(dashboard.events.some((event) => event.name === 'log' && event.data.text.includes('rejected'))).toBe(false)
    dashboard.close()
  })

  it('sends debug lines only to the tabs that asked for them', async () => {
    const plain = await app.connect()
    const debugging = await app.connect()
    debugging.send({ type: 'logs', debug: true })
    // Socket messages are handled in order: once this call answered, the switch is on.
    await debugging.call('system.info')
    const logger = app.ctx.logger('debug-test')
    logger.debug('a debug line %d', 1)
    logger.info('an info line %d', 2)
    await waitFor(() => plain.events.some((event) => event.name === 'log' && event.data.text === 'an info line 2'))
    await waitFor(() => debugging.events.some((event) => event.name === 'log' && event.data.text === 'an info line 2'))
    const texts = (events: { name: string; data: any }[]) => events.filter((event) => event.name === 'log').map((event) => event.data.text)
    expect(texts(debugging.events)).toContain('a debug line 1')
    expect(texts(plain.events)).not.toContain('a debug line 1')

    expect((await app.call<any[]>('logs.recent', { limit: 1000 })).some((line) => line.type === 'debug')).toBe(false)
    const withDebug = await app.call<any[]>('logs.recent', { limit: 1000, level: 'debug' })
    const at = withDebug.findIndex((line) => line.text === 'a debug line 1')
    expect(at).toBeGreaterThanOrEqual(0)
    expect(withDebug[at + 1]?.text).toBe('an info line 2')
    expect((await app.call<any[]>('logs.recent', { limit: 1000, level: 'warn' })).every((line) => line.type === 'warn' || line.type === 'error')).toBe(true)

    debugging.send({ type: 'logs', debug: false })
    await debugging.call('system.info')
    logger.debug('a debug line %d', 3)
    logger.info('an info line %d', 4)
    await waitFor(() => debugging.events.some((event) => event.name === 'log' && event.data.text === 'an info line 4'))
    expect(texts(debugging.events)).not.toContain('a debug line 3')
    plain.close()
    debugging.close()
  })

  it('writes tagged lifecycle lines to the global log', async () => {
    const global = await app.call<any[]>('logs.recent', { limit: 1000 })
    const has = (tag: string, pattern: RegExp) => global.some((line) => line.tag === tag && pattern.test(line.text))
    expect(has('plugin', /^bots is active$/)).toBe(true)
    expect(has('bot', /^started bot \S+ with the onebot adapter$/)).toBe(true)
    expect(has('bot', /^bot \S+ is online$/)).toBe(true)
    expect(has('provider', /^provider type openai is available$/)).toBe(true)
    expect(has('flow', /^loaded \d+ flow\(s\)$/)).toBe(true)

    const bots = await app.call<any[]>('logs.recent', { limit: 1000, tag: 'bot' })
    expect(bots.length).toBeGreaterThan(0)
    expect(bots.every((line) => line.tag === 'bot')).toBe(true)
  })

  it('explains a rejected token in the status when no connection is live', async () => {
    const bot = await app.call('bots.create', {
      name: 'Delta',
      adapter: { type: 'onebot', config: { mode: 'reverse', token: 'delta-token' } },
    })
    await expect(napcat.connectTo(`ws://127.0.0.1:${app.port}/onebot/${bot.id}`)).rejects.toThrow()
    const status = await waitFor(async () => {
      const current = await app.call('bots.get', { id: bot.id })
      return current.status === 'error' && current
    })
    expect(status.error).toContain('the OneBot client sent no token')
    await app.call('bots.delete', { id: bot.id })
  })

  it('stops one bot without touching the other', async () => {
    await app.call('bots.stop', { id: botA })
    expect((await app.call('bots.get', { id: botA })).status).toBe('offline')
    expect((await app.call('bots.get', { id: botB })).status).toBe('online')
    await app.call('bots.start', { id: botA })
    await waitFor(async () => (await app.call('bots.get', { id: botA })).status === 'online')
  })

  it('marks a bot as failed when NapCat rejects the token', async () => {
    const bot = await app.call('bots.create', {
      name: 'Gamma',
      adapter: { type: 'onebot', config: { mode: 'forward', url: napcat.url, token: 'wrong' } },
    })
    const status = await waitFor(async () => {
      const current = await app.call('bots.get', { id: bot.id })
      return current.status === 'error' && current
    })
    expect(status.error).toContain('rejected the access token')
    await app.call('bots.delete', { id: bot.id })
  })
})

describe('fairy', () => {
  it('calls tools, relays navigation to the dashboard and streams the answer', async () => {
    const navigations: string[] = []
    const dashboard = await app.connect((action, input) => {
      if (action === 'ui.navigate') navigations.push(input.path)
      return { ok: true }
    })
    llm.enqueue(
      { toolCalls: [{ name: 'bots__list', arguments: {} }] },
      { toolCalls: [{ name: 'ui__navigate', arguments: { path: '/bots' } }] },
      { text: 'You have two bots.' },
    )
    const { session } = await dashboard.call('fairy.send', { text: 'How many bots do I have?' })
    expect(navigations).toEqual(['/bots'])

    const events = dashboard.fairyEvents(session)
    expect(events.map((e) => e.type).filter((t) => t !== 'delta')).toEqual([
      'start', 'tool-call', 'tool-result', 'tool-call', 'tool-result', 'done',
    ])
    expect(events.find((e) => e.type === 'tool-call')).toMatchObject({ action: 'bots.list', risk: 'read' })
    expect(events.at(-1)).toMatchObject({ type: 'done', text: 'You have two bots.' })

    const first = llm.requests.at(-3)
    expect(first.messages[0].role).toBe('system')
    expect(first.messages.at(-1).content).toContain('<context>Dashboard page: /bots.')
    expect(first.tools.map((t: any) => t.function.name)).toContain('bots__plugins__enable')
    expect(first.tools.map((t: any) => t.function.name)).not.toContain('fairy__send')
    // The tool result of bots.list went back to the model.
    const second = llm.requests.at(-2)
    expect(second.messages.at(-1).role).toBe('tool')
    expect(JSON.parse(second.messages.at(-1).content)).toHaveLength(2)

    const stored = await app.call('fairy.session', { id: session })
    expect(stored.messages[0].display).toBe('How many bots do I have?')
    dashboard.close()
  })

  it('says a conversation waits while Fairy\'s question is open', async () => {
    let asked!: () => void
    let answer!: (value: unknown) => void
    const asking = new Promise<void>((resolve) => (asked = resolve))
    const dashboard = await app.connect((action) => {
      if (action !== 'ui.ask') return { ok: true }
      asked()
      return new Promise((resolve) => (answer = resolve))
    })
    llm.enqueue(
      { toolCalls: [{ name: 'ui__ask', arguments: { question: 'Which bot?', options: [{ label: 'Alpha' }, { label: 'Beta' }] } }] },
      { text: 'Alpha it is.' },
    )
    const sending = dashboard.call('fairy.send', { text: 'Pick a bot for me' })
    await asking
    const session = dashboard.fairyEvents().find((event) => event.type === 'start')!.session
    expect((await app.call<any[]>('fairy.sessions')).find((item) => item.id === session)).toMatchObject({ running: true, waiting: 'ask' })
    answer({ choice: 0, label: 'Alpha' })
    await sending
    expect((await app.call<any[]>('fairy.sessions')).find((item) => item.id === session)).not.toHaveProperty('waiting')
    dashboard.close()
  })

  it('waits for approval before a dangerous action and honors a decline', async () => {
    const dashboard = await app.connect()
    llm.enqueue(
      { toolCalls: [{ name: 'bots__delete', arguments: { id: botB } }] },
      { text: 'Okay, I kept the bot.' },
    )
    const sending = dashboard.call('fairy.send', { text: 'Delete bot Beta' })
    const confirm = await waitFor(() => dashboard.fairyEvents().find((e) => e.type === 'confirm'))
    expect(confirm.action).toBe('bots.delete')
    // The conversation list says it waits for the user, for the Fairy button on other pages.
    expect((await app.call<any[]>('fairy.sessions')).find((item) => item.id === confirm.session)).toMatchObject({ running: true, waiting: 'confirm' })
    await dashboard.call('fairy.confirm', { session: confirm.session, id: confirm.id, approved: false })
    await sending
    expect((await app.call<any[]>('fairy.sessions')).find((item) => item.id === confirm.session)).not.toHaveProperty('waiting')
    expect((await app.call<any[]>('bots.list')).map((b) => b.id)).toContain(botB)
    expect(dashboard.fairyEvents(confirm.session).find((e) => e.type === 'tool-result')).toMatchObject({ ok: false, error: 'Declined by the user' })
    dashboard.close()
  })
})
