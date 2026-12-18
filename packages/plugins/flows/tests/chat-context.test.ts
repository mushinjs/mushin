import { describe, expect, it, vi } from 'vitest'
import { seg, z } from '@mushinjs/core'
import { ProviderError } from '@mushinjs/plugin-providers'
import { builtinNodes, type ChatContextEntry, compile, type FlowDocument, type FlowSession, type NodeType, runFlow } from '../src'

const types = new Map<string, NodeType>(builtinNodes.map((type) => [type.type, type]))
const logger = { info() {}, warn() {}, debug() {}, error() {} } as any

/** A 1×1 PNG as the image of a message. */
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function chatFlow(config: Record<string, unknown> = {}): FlowDocument {
  return {
    id: 'f1',
    name: 'Chat',
    bots: [],
    nodes: [
      { id: 'on', type: 'trigger.message', position: { x: 0, y: 0 }, config: {} },
      { id: 'ask', type: 'ai.chat', position: { x: 0, y: 0 }, config },
      { id: 'say', type: 'action.reply', position: { x: 0, y: 0 }, config: {}, inputs: { text: '{{ask.reply}}' } },
    ],
    edges: [
      { id: 'e1', source: 'on', sourceHandle: 'exec:next', target: 'ask', targetHandle: 'exec' },
      { id: 'e2', source: 'ask', sourceHandle: 'exec:next', target: 'say', targetHandle: 'exec' },
    ],
    createdAt: 0,
    updatedAt: 0,
  }
}

function session(text: string, images: string[] = []): FlowSession {
  return {
    text: images.length ? `${text}[image]` : text,
    segments: [seg.text(text), ...images.map((url) => ({ type: 'image', data: { file: url, url } }))],
    user: { id: '42', name: 'Tester' },
    channel: { type: 'private', id: '42' },
    isDirect: true,
    mentioned: false,
    send: async () => undefined,
    reply: async () => undefined,
  }
}

/** An LLM that records each request and answers with the next reply (or throws it). */
function fakeLlm(replies: ({ text?: string; toolCalls?: any[] } | Error)[]) {
  const requests: any[] = []
  return {
    requests,
    chat: async (options: any) => {
      requests.push(structuredClone({ ...options, signal: undefined }))
      const reply = replies.shift() ?? { text: 'ok' }
      if (reply instanceof Error) throw reply
      return { text: reply.text ?? '', toolCalls: reply.toolCalls, source: { provider: 'Mock', model: 'mock', tokens: 3 } }
    },
  }
}

async function ask(options: { config?: Record<string, unknown>; text?: string; images?: string[]; contexts?: ChatContextEntry[]; llm: ReturnType<typeof fakeLlm> }) {
  const store = new Map<string, unknown>()
  const result = await runFlow(compile(chatFlow(options.config), types), {
    session: session(options.text ?? '我这样种对吗？', options.images),
    vars: { get: (scope, name) => store.get(`${scope}|${name}`), set: (scope, name, value) => void store.set(`${scope}|${name}`, value) },
    logger,
    llm: options.llm,
    chatContexts: () => options.contexts ?? [],
  })
  return result.trace.steps.find((step) => step.nodeId === 'ask')!
}

describe('images in ai.chat', () => {
  async function followUp(llm: ReturnType<typeof fakeLlm>, config = {}, current = session('again')) {
    const log = Array.from({ length: 5 }, (_, index) => ({
      direction: 'in' as const, user: current.user, text: 'photo ' + index, messageId: String(index),
      segments: [seg.image('data:image/png;base64,' + Buffer.from(String(index)).toString('base64'))],
    }))
    const prompt = [{ kind: 'history', source: 'chat', rounds: 5 }, { kind: 'message' }]
    const result = await runFlow(compile(chatFlow({ prompt, ...config }), types), {
      session: { ...current, messageId: 'current' }, logger, llm,
      bot: { id: 'bot', platform: 'qq', call: vi.fn(), send: vi.fn(), history: async () => log },
      vars: { get: () => undefined, set: () => {} },
    })
    return result.trace.steps.find(step => step.nodeId === 'ask')!
  }

  it('keeps the latest images within the request budget, prioritising the current message', async () => {
    const llm = fakeLlm([])
    const step = await followUp(llm, {}, session('compare', [PNG]))
    const pictures = llm.requests[0].messages.filter((line: any) => Array.isArray(line.content))
    expect(pictures.map((line: any) => line.content[0].text)).toEqual(['photo 2', 'photo 3', 'photo 4', 'compare[image]'])
    expect(JSON.stringify(step.outputs)).not.toContain('base64')
  })

  it('does not substitute other pictures for a missing quote', async () => {
    const llm = fakeLlm([])
    const question = session('which?')
    question.segments.unshift(seg.reply('missing'))
    await followUp(llm, {}, question)
    expect(llm.requests[0].messages.at(-1).content).toContain('unavailable')
    expect(llm.requests[0].messages.every((line: any) => typeof line.content === 'string')).toBe(true)
  })

  it('respects disabled images for quotes and earlier turns', async () => {
    const llm = fakeLlm([])
    await followUp(llm, { images: false })
    const question = session('which?')
    question.segments.unshift(seg.reply('1'))
    await followUp(llm, { images: false }, question)
    expect(llm.requests[1].messages.at(-1).content).toContain('photo 1')
    expect(JSON.stringify(llm.requests)).not.toContain('base64')
  })

  it('strips images from every turn on vision rejection', async () => {
    const llm = fakeLlm([new Error('400 this model does not support image input'), {}])
    await followUp(llm, {}, session('compare', [PNG]))
    expect(llm.requests[0].messages.filter((line: any) => Array.isArray(line.content))).toHaveLength(4)
    expect(llm.requests[1].messages.every((line: any) => typeof line.content === 'string')).toBe(true)
  })

  it.each([true, false])('preserves the original failure when the provider peer is missing (aborted = %s)', async (aborted) => {
    const load = vi.fn(() => { throw new Error('Missing optional peer') })
    vi.doMock('@mushinjs/plugin-providers', load)
    const timeout = aborted ? vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort()) : undefined
    try {
      const message = 'This model does not support image input'
      const llm = fakeLlm([new Error(message)])
      const step = await ask({ llm, images: [PNG] })
      expect(step).toMatchObject({ exec: 'error', outputs: { error: message } })
      expect(load).toHaveBeenCalledTimes(aborted ? 0 : 1)
      expect(llm.requests).toHaveLength(1)
    } finally {
      timeout?.mockRestore()
      vi.doUnmock('@mushinjs/plugin-providers')
    }
  })

  it.each([
    ['quota_exhausted', undefined],
    ['authorization_required', undefined],
    ['account_ineligible', undefined],
    ['temporarily_unavailable', undefined],
    ['protocol_error', undefined],
    ['unsupported_capability', 'tools'],
    ['unsupported_capability', 'reasoning.effort'],
    ['unsupported_capability', 'temperature'],
    ['unsupported_capability', 'max_tokens'],
  ] as const)('does not repeat a request after %s (%s)', async (code, param) => {
    const message = 'This model does not support image input'
    const llm = fakeLlm([new ProviderError({ code, param, message })])
    const step = await ask({ llm, images: [PNG] })
    expect(step).toMatchObject({ exec: 'error', outputs: { error: message } })
    expect(llm.requests).toHaveLength(1)
  })

  it('retries a structured vision rejection without images and keeps the caller', async () => {
    const llm = fakeLlm([new ProviderError({ code: 'unsupported_capability', param: 'input_image', message: 'Unsupported' }), { text: 'ok' }])
    const step = await ask({ llm, images: [PNG] })
    expect(llm.requests).toHaveLength(2)
    for (const request of llm.requests) expect(request.caller).toMatchObject({ source: 'flow', userId: '42' })
    expect(typeof llm.requests[1].messages.at(-1).content).toBe('string')
    expect(step.outputs?.reply).toBe('ok')
  })

  it('sends the images of the message with its text', async () => {
    const llm = fakeLlm([{ text: '种对了' }])
    const step = await ask({ llm, images: [PNG] })
    const message = llm.requests[0].messages.at(-1)
    expect(message).toEqual({ role: 'user', content: [{ type: 'text', text: '我这样种对吗？[image]' }, { type: 'image', url: PNG }] })
    expect((step.outputs?.sent as any[]).at(-1)).toMatchObject({ kind: 'message', images: 1 })
  })

  it('asks again with the text only when the model cannot take images', async () => {
    const llm = fakeLlm([new Error('400 this model does not support image input'), { text: '看不到图' }])
    const step = await ask({ llm, images: [PNG] })
    expect(llm.requests).toHaveLength(2)
    const retried = llm.requests[1].messages.at(-1)
    expect(typeof retried.content).toBe('string')
    expect(retried.content).toContain('cannot see images')
    expect(step.outputs?.reply).toBe('看不到图')
  })

  it('leaves images out when the node is set not to look at them', async () => {
    const llm = fakeLlm([{ text: 'ok' }])
    await ask({ llm, images: [PNG], config: { images: false } })
    expect(typeof llm.requests[0].messages.at(-1).content).toBe('string')
  })
})

describe('chat contexts from plugins', () => {
  const rules: ChatContextEntry = {
    plugin: 'petit-planet',
    context: {
      name: '星布谷地',
      system: '你熟悉《星布谷地》的花朵杂交规则。',
      knowledge: (current) => (current.text.includes('种') ? '杂交时两朵花之间要留一个空位。' : undefined),
    },
  }

  it('adds system rules after the node\'s own and reference material with the message', async () => {
    const llm = fakeLlm([{ text: 'ok' }])
    await ask({ llm, contexts: [rules], config: { prompt: [{ kind: 'system', text: '回答简短。' }, { kind: 'message', text: '' }] } })
    const [system, message] = llm.requests[0].messages
    expect(system).toEqual({ role: 'system', content: '回答简短。\n\n你熟悉《星布谷地》的花朵杂交规则。' })
    expect(message.content).toContain('<reference>\n[星布谷地]\n杂交时两朵花之间要留一个空位。\n</reference>')
    expect(message.content).toContain('<message>\n我这样种对吗？\n</message>')
  })

  it('leaves plugin contexts out when the node turns them off', async () => {
    const llm = fakeLlm([{ text: 'ok' }])
    await ask({ llm, contexts: [rules], config: { plugins: false } })
    expect(JSON.stringify(llm.requests[0].messages)).not.toContain('星布谷地')
  })

  it('runs the tools a plugin adds and gives the model their results', async () => {
    const seen: unknown[] = []
    const lookup: ChatContextEntry = {
      plugin: 'petit-planet',
      context: {
        tools: [{
          name: 'flower_recipe',
          description: 'How to breed a flower',
          parameters: z.object({ flower: z.string() }),
          run: (args) => {
            seen.push(args)
            return { parents: ['红玫瑰', '白玫瑰'] }
          },
        }],
      },
    }
    const llm = fakeLlm([
      { text: '', toolCalls: [{ id: 'c1', name: 'flower_recipe', arguments: '{"flower":"粉玫瑰"}' }] },
      { text: '用红玫瑰和白玫瑰杂交。' },
    ])
    const step = await ask({ llm, contexts: [lookup] })
    expect(seen).toEqual([{ flower: '粉玫瑰' }])
    expect(llm.requests[0].tools).toEqual([expect.objectContaining({ name: 'flower_recipe', description: 'How to breed a flower' })])
    expect(llm.requests[1].messages.at(-1)).toEqual({ role: 'tool', toolCallId: 'c1', content: '{"parents":["红玫瑰","白玫瑰"]}' })
    expect(step.outputs).toMatchObject({ reply: '用红玫瑰和白玫瑰杂交。', tokens: 6 })
  })

  it('tells the model when a tool call is not valid', async () => {
    const lookup: ChatContextEntry = {
      plugin: 'p',
      context: { tools: [{ name: 'lookup', description: 'x', parameters: z.object({ id: z.number() }), run: () => 'never' }] },
    }
    const llm = fakeLlm([{ toolCalls: [{ id: 'c1', name: 'lookup', arguments: '{"id":"x"}' }] }, { text: 'done' }])
    await ask({ llm, contexts: [lookup] })
    expect(llm.requests[1].messages.at(-1)).toMatchObject({ role: 'tool', toolCallId: 'c1', isError: true })
  })
})
