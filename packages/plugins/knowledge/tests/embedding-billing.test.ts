import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Actions, Context, Logger, MushinError } from '@mushinjs/core'
import * as database from '@mushinjs/plugin-database'
import type { LlmEmbedOptions } from '@mushinjs/plugin-providers'
import { type EmbeddingBillingPolicy, Knowledge, type KnowledgeSearch } from '../src'
import { searchNode } from '../src/node'

async function setup(apiEmbeddingPolicy?: EmbeddingBillingPolicy) {
  const ctx = new Context()
  ctx.baseDir = process.cwd()
  const warnings: string[] = []
  ctx.logger.exporter({
    export(message) {
      if (message.type === 'warn') warnings.push(Logger.format(this, message))
    },
  })
  await ctx.plugin(Actions)
  const db = ctx.plugin(database, database.Config.parse({ driver: 'memory' }))
  onTestFinished(async () => { await db.dispose() })
  await db
  await vi.waitFor(() => expect(ctx.get('database')).toBeDefined())
  ctx.provide('storage', { get: async () => undefined })
  ctx.provide('bots', { defineCommand: () => () => {} })
  const embed = vi.fn(async ({ texts }: LlmEmbedOptions) => ({ dimension: 2, vectors: texts.map(() => [1, 0]) }))
  ctx.provide('llm', {
    billingMode(provider: string) {
      if (provider === 'missing') throw new MushinError('not_found', 'missing provider')
      return provider === 'offline' ? 'local' : 'api'
    },
    isSubscriptionOnly: (id?: string) => id === 'subscription-profile',
    embed,
  })
  await ctx.plugin(Knowledge, { apiEmbeddingPolicy })
  const kb = ctx.knowledge
  const add = async (name: string, provider?: string) => {
    const base = await kb.create({ name, provider, model: 'embed' })
    await kb.addEntry(base.id, { text: 'orchard apples' })
    return base.id
  }
  const api = await add('Fruit', 'cloud')
  expect(warnings.join(' ')).toMatch(/separate API embedding charges/)
  const local = await add('Offline', 'offline')
  const keyword = await add('Notes')
  embed.mockClear()
  warnings.length = 0
  return { ctx, kb, api, local, keyword, embed, warnings }
}

describe('knowledge embedding billing', () => {
  it('resolves repeated names and ids once before warning, logging or returning hits', async () => {
    const { kb, api, local, embed, warnings } = await setup()
    const result = await kb.search({
      query: 'apples', bases: ['Offline', api, 'Fruit', local, api], billing: { subscriptionOnly: true },
    })
    expect(result.embeddingBillingModes).toEqual(['local', 'api'])
    expect(result.hits.map((hit) => hit.base)).toEqual([local, api])
    expect(result.warnings).toEqual([expect.stringMatching(/Fruit.*paid API/)])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(result.warnings[0])
    expect(embed).toHaveBeenCalledTimes(2)
  })

  it.each([{ dimension: 0 }, { model: '' }])('skips paid warnings for a keyword-only search with %j', async (patch) => {
    const { ctx, kb, api, embed, warnings } = await setup()
    await ctx.database.set('knowledge_base', { id: api }, patch)
    const result = await kb.search({ query: 'apples', bases: [api], billing: { subscriptionOnly: true } })
    expect(result).toMatchObject({ semantic: false, embeddingBillingModes: ['api'], warnings: [] })
    expect(result.hits[0].bm25).toBeGreaterThan(0)
    expect(warnings).toEqual([])
    expect(embed).not.toHaveBeenCalled()
  })

  it.each([
    { provider: 'subscription-profile', persona: undefined, policy: 'warn' },
    { provider: 'api-profile', persona: 'subscription-profile', policy: 'block' },
  ] as const)('forwards the effective chat provider through kb.search with $policy', async ({ provider, persona, policy }) => {
    const { ctx, kb, api, embed } = await setup(policy)
    const search = vi.spyOn(kb, 'search')
    const node = searchNode(kb)
    if (node.kind !== 'action') throw new Error('Expected a knowledge search action')
    const logger = ctx.logger('flow-test')
    const warn = vi.spyOn(logger, 'warn')
    const result = await node.run({
      config: { bases: [api] }, inputs: {}, provider, logger, run: {}, signal: new AbortController().signal,
      flow: { id: 'f', name: 'test' }, node: { id: 'kb', label: 'Search' }, runId: 'r', test: true,
      session: {
        text: 'apples', segments: [], user: { id: 'u' }, channel: { type: 'private', id: 'u' },
        isDirect: true, mentioned: false, send: vi.fn(), reply: vi.fn(),
      },
      persona: async () => persona ? { id: 'p', name: 'test', prompt: '', provider: persona } : undefined,
      vars: { get: vi.fn(), set: vi.fn() }, usage: { get: vi.fn(), add: vi.fn() },
      waitForMessage: vi.fn(), chatContexts: () => [],
    })
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ billing: { chatProvider: 'subscription-profile' } }))
    expect(result).toMatchObject({ exec: 'next', outputs: { count: 1 } })
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(policy === 'block' ? /blocked.*BM25/ : /separate charges/))
    expect(embed).toHaveBeenCalledTimes(policy === 'block' ? 0 : 1)
  })

  it('reports configured modes per base and deduplicates them across a search', async () => {
    const { ctx, kb, api, local, keyword, embed } = await setup()
    const list = await ctx.actions.call('kb.list', {}) as Awaited<ReturnType<Knowledge['summaries']>>
    expect(list.find((base) => base.id === api)?.embeddingBillingMode).toBe('api')
    expect(list.find((base) => base.id === local)?.embeddingBillingMode).toBe('local')
    expect(list.find((base) => base.id === keyword)?.embeddingBillingMode).toBeUndefined()
    expect(kb.embeddingBillingMode('missing')).toBeUndefined()
    const result = await kb.search({ query: 'apples', bases: [api, local, keyword, api] })
    expect(result.embeddingBillingModes).toEqual(['api', 'local'])
    expect(result.warnings).toEqual([])
    expect(embed).toHaveBeenCalledTimes(2)
  })

  it('warns by default and still searches semantically for a subscription-only profile', async () => {
    const { ctx, api, embed, warnings } = await setup()
    const result = await ctx.actions.call('kb.search', {
      query: 'apples', bases: [api], chatProvider: 'subscription-profile',
    }) as KnowledgeSearch
    expect(result.semantic).toBe(true)
    expect(result.hits[0].similarity).toBe(1)
    expect(result.warnings).toEqual([expect.stringMatching(/Fruit.*subscription-only.*paid API.*separate charges.*local embedding/)])
    expect(warnings.join(' ')).toContain(result.warnings[0])
    expect(embed).toHaveBeenCalledTimes(1)
  })

  it('blocks paid calls before embedding and returns a BM25 match with a logged warning', async () => {
    const { ctx, api, embed, warnings } = await setup()
    const result = await ctx.actions.call('kb.search', {
      query: 'apples', bases: [api], subscriptionOnly: true, apiEmbeddingPolicy: 'block',
    }) as KnowledgeSearch
    expect(embed).not.toHaveBeenCalled()
    expect(result).toMatchObject({ semantic: false, embeddingBillingModes: ['api'] })
    expect(result.hits[0].bm25).toBeGreaterThan(0)
    expect(result.hits[0].similarity).toBeUndefined()
    expect(result.warnings).toEqual([expect.stringMatching(/Fruit.*blocked.*API.*BM25/)])
    expect(warnings.join(' ')).toContain(result.warnings[0])
  })

  it('keeps local search semantic even when the configured policy blocks API embeddings', async () => {
    const { kb, local, api, embed } = await setup('block')
    const billing = { chatBillingMode: 'subscription' as const }
    const result = await kb.search({ query: 'apples', bases: [local, api], billing })
    expect(result.semantic).toBe(true)
    expect(result.warnings).toEqual([expect.stringMatching(/Fruit.*blocked/)])
    expect(embed).toHaveBeenCalledTimes(1)
    expect(embed.mock.calls[0][0].provider).toBe('offline')
    const offline = await kb.search({ query: 'apples', bases: [local], billing })
    expect(offline).toMatchObject({ semantic: true, warnings: [], embeddingBillingModes: ['local'] })
  })

  it('prioritizes explicit subscription flags, chat mode and per-search policy', async () => {
    const { kb, api, embed } = await setup('block')
    const input = { query: 'apples', bases: [api] }
    const billing = { chatProvider: 'subscription-profile', chatBillingMode: 'api' as const }
    expect((await kb.search({ ...input, billing })).warnings).toEqual([])
    expect((await kb.search({ ...input, billing: { ...billing, subscriptionOnly: true } })).semantic).toBe(false)
    expect((await kb.search({ ...input, billing: { subscriptionOnly: true, apiEmbeddingPolicy: 'warn' } })).semantic).toBe(true)
    expect(embed).toHaveBeenCalledTimes(2)
  })
})
