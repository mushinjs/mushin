import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { demoBotReady, startInstance, type TestInstance, waitFor } from './helpers/instance'
import { createMockOpenAI } from './helpers/mock-openai'

const LLM_CHAT = '@mushinjs/bot-plugin-llm-chat'
const GARDEN = 'mushin-bot-plugin-garden-test'

let app: TestInstance
let llm: Awaited<ReturnType<typeof createMockOpenAI>>

const replies = async (id: string) => (await app.call<any[]>('bots.messages', { id, limit: 500 })).filter((record) => record.direction === 'out')

/** Writes to a bot's sandbox and waits until the bot has logged that it handled it. */
async function tell(id: string, text: string) {
  await app.call('bots.sandbox', { id, text })
  const record = await waitFor(async () => (await app.call<any[]>('bots.messages', { id, limit: 500 })).findLast((item) => item.direction === 'in' && item.segments.some((s: any) => s.data?.text === text)))
  return waitFor(async () => (await app.call<any[]>('bots.logs', { id, message: record.id, query: 'processed in' }))[0])
}

async function demoBot(name: string, plugins: { package: string }[] = []) {
  const bot = await app.call('bots.create', { name, adapter: { type: 'demo', config: {} }, plugins })
  await demoBotReady(app, bot.id)
  return bot.id as string
}

beforeAll(async () => {
  llm = await createMockOpenAI()
  app = await startInstance()
  await app.call('plugins.enable', { package: '@mushinjs/plugin-demo' })
  await app.call('providers.create', { name: 'Mock', type: 'openai', config: { baseURL: llm.baseURL, apiKey: 'sk-test-1234567890' }, models: ['mock-model'] })

  // A domain plugin that only teaches the LLM chat its rules and a lookup tool.
  const dir = join(app.baseDir, 'plugins', 'garden-test')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: GARDEN,
    version: '0.0.1',
    type: 'module',
    exports: { '.': './index.ts' },
    mushin: { kind: 'bot', displayName: 'Garden' },
  }))
  await writeFile(join(dir, 'index.ts'), `import { type Context, z } from '@mushinjs/core'
import type {} from '@mushinjs/plugin-flows'

export const name = 'garden-test'
export const inject = ['bot', 'flows']

export function apply(ctx: Context) {
  ctx.flows.useChatContext({
    name: 'Garden',
    system: 'Two flowers need one empty tile between them to cross-breed.',
    tools: [{
      name: 'flower_parents',
      description: 'Which two flowers breed the given one',
      parameters: z.object({ flower: z.string() }),
      run: ({ flower }) => flower === 'pink rose' ? 'red rose + white rose' : 'unknown',
    }],
  })
}
`)
  await app.call('plugins.catalog', { kind: 'bot', refresh: true })
})

afterAll(async () => {
  await app?.stop()
  await llm?.close()
})

describe('unhandled messages', () => {
  it('says in the bot log when no plugin answered a message', async () => {
    const bare = await demoBot('Bare')
    expect((await tell(bare, 'is anyone there?')).text).toMatch(/^processed in \S+; not handled: no plugin on this bot takes messages$/)
    const echo = await demoBot('Echo', [{ package: '@mushinjs/bot-plugin-echo' }])
    expect((await tell(echo, 'is anyone there?')).text).toMatch(/^processed in \S+; not handled: echo passed it on and nothing replied$/)
    expect((await tell(echo, 'echo hi')).text).toMatch(/^processed in \S+$/)
  })
})

describe('chat contexts from plugins', () => {
  it('reach the LLM chat of the bots the plugin is on, tools included, and no other bot', async () => {
    const garden = await demoBot('Garden', [{ package: LLM_CHAT }, { package: GARDEN }])
    const plain = await demoBot('Plain', [{ package: LLM_CHAT }])
    await waitFor(async () => (await app.call<any[]>('bots.plugins.list', { id: garden })).find((p) => p.package === GARDEN)?.status === 'active')

    llm.enqueue({ toolCalls: [{ name: 'flower_parents', arguments: { flower: 'pink rose' } }] }, { text: 'Breed a red and a white rose.' })
    const before = llm.requests.length
    const answered = (await replies(garden)).length
    await app.call('bots.sandbox', { id: garden, text: 'how do I get a pink rose?' })
    await waitFor(async () => (await replies(garden)).length > answered)
    const [first, second] = llm.requests.slice(before)
    expect(first.messages[0]).toMatchObject({ role: 'system', content: expect.stringContaining('one empty tile between them') })
    expect(first.tools?.map((tool: any) => tool.function.name)).toEqual(['flower_parents'])
    expect(second.messages.at(-1)).toMatchObject({ role: 'tool', content: 'red rose + white rose' })
    expect((await replies(garden)).at(-1).segments[0].data.text).toBe('Breed a red and a white rose.')

    const plainBefore = llm.requests.length
    const plainAnswered = (await replies(plain)).length
    await app.call('bots.sandbox', { id: plain, text: 'how do I get a pink rose?' })
    await waitFor(async () => (await replies(plain)).length > plainAnswered)
    const request = llm.requests[plainBefore]
    expect(JSON.stringify(request.messages)).not.toContain('empty tile')
    expect(request.tools).toBeUndefined()
  })
})
