import OpenAI from 'openai'
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@mushinjs/core'
import type { ProviderType } from '@mushinjs/plugin-providers'
import { apply, AzureConfig, OpenAIClient, ProviderConfig, resolveSdkMaxRetries } from '../src'

const request = { model: 'm', messages: [] }

describe('OpenAI billing', () => {
  it('only treats keyless loopback endpoints as local', () => {
    const types: ProviderType<ProviderConfig>[] = []
    apply({ llm: { defineType: (type: ProviderType<ProviderConfig>) => types.push(type) } } as unknown as Context)
    const mode = types.find((type) => type.id === 'openai')!.billingMode
    if (typeof mode !== 'function') throw new Error('Expected dynamic OpenAI billing')
    for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
      const baseURL = `http://${host}:11434/v1`
      expect(mode(ProviderConfig.parse({ baseURL, apiKey: ' ' }))).toBe('local')
      expect(mode(ProviderConfig.parse({ baseURL, apiKey: 'sk-test' }))).toBe('api')
    }
    expect(mode(ProviderConfig.parse({}))).toBe('api')
    expect(mode(ProviderConfig.parse({ baseURL: 'https://localhost.example/v1' }))).toBe('api')
    expect(types.find((type) => type.id === 'azure-openai')?.billingMode).toBe('api')
  })

  it.each([401, 403, 429])('sends a single subscription HTTP request on %i', async (status) => {
    const fetch = vi.fn(async () => Response.json({ error: { message: 'denied' } }, {
      status, headers: { 'x-should-retry': 'true', 'retry-after-ms': '1' },
    }))
    const client = OpenAIClient.fromConfig(ProviderConfig.parse({ apiKey: 'test' }), { billingMode: 'subscription', maxRetries: 3, fetch })
    await expect(client.chat(request)).rejects.toMatchObject({ status })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('honors explicit retry limits for API and Azure clients', async () => {
    expect(resolveSdkMaxRetries()).toBe(1)
    expect(resolveSdkMaxRetries('local', 2)).toBe(2)
    expect(resolveSdkMaxRetries('subscription', 4)).toBe(0)
    const fetch = vi.fn(async () => Response.json({ error: { message: 'busy' } }, { status: 503 }))
    const api = OpenAIClient.fromConfig(ProviderConfig.parse({}), { maxRetries: 0, fetch })
    const azure = OpenAIClient.fromAzure(AzureConfig.parse({ endpoint: 'https://example.test', apiKey: 'k' }), fetch, { maxRetries: 0 })
    await expect(api.chat(request)).rejects.toMatchObject({ status: 503 })
    await expect(azure.chat(request)).rejects.toMatchObject({ status: 503 })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('does not resend a quota rejection that mentions reasoning_effort', async () => {
    const fetch = vi.fn(async () => Response.json({
      error: { code: 'insufficient_quota', message: 'Quota exhausted for reasoning_effort' },
    }, { status: 400 }))
    const client = OpenAIClient.fromConfig(ProviderConfig.parse({ api: 'chat' }), { billingMode: 'subscription', fetch })
    const tools = [{ name: 'lookup', description: 'Lookup', parameters: { type: 'object' } }]
    await expect(client.chat({ ...request, tools, effort: 'high' })).rejects.toMatchObject({ code: 'insufficient_quota' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

describe('Responses stream errors', () => {
  const headers = { 'content-type': 'text/event-stream' }

  function streamWith(fetch: typeof globalThis.fetch, signal?: AbortSignal) {
    const client = OpenAIClient.fromConfig(ProviderConfig.parse({ api: 'responses' }), { fetch, billingMode: 'subscription' })
    return client.stream({ ...request, signal })[Symbol.asyncIterator]()
  }

  it('preserves SDK aborts and distinguishes connection failures from malformed SSE', async () => {
    const fail = (error: Error) => streamWith(async () => new Response(new ReadableStream({
      start(controller) { controller.error(error) },
    }), { headers })).next()
    const abort = new OpenAI.APIUserAbortError()
    await expect(fail(abort)).rejects.toBe(abort)
    const cause = new OpenAI.APIConnectionError({})
    await expect(fail(cause)).rejects.toMatchObject({ code: 'temporarily_unavailable', cause })
  })

  it.each([new Error('cancelled by caller'), 'cancelled'] as const)('preserves cancellation on silent stream termination (%s)', async (reason) => {
    const controller = new AbortController()
    const body = 'data: {"type":"response.output_text.delta","delta":"first"}\n\n'
    const stream = streamWith(async () => new Response(body, { headers }), controller.signal)
    expect((await stream.next()).value).toEqual({ type: 'delta', text: 'first' })
    controller.abort(reason)
    if (reason instanceof Error) await expect(stream.next()).rejects.toBe(reason)
    else await expect(stream.next()).rejects.toMatchObject({ name: 'AbortError' })
  })

  it.each(['HTTP', 'named SSE', 'data SSE'])('classifies subscription 429 usage limits during %s streaming', async (source) => {
    const error = { type: 'error', status: 429, message: 'usage limit reached' }
    const fetch = vi.fn(async () => source === 'HTTP'
      ? Response.json({ error }, { status: 429 })
      : new Response(`${source === 'named SSE' ? 'event: error\n' : ''}data: ${JSON.stringify(error)}\n\n`, { headers }))
    await expect(streamWith(fetch).next()).rejects.toMatchObject({
      code: 'quota_exhausted', billingMode: 'subscription', status: 429, retryable: false,
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  async function read(event: Record<string, unknown>, named = true) {
    const body = `${named ? 'event: ' + event.type + '\n' : ''}data: ${JSON.stringify(event)}\n\n`
    const client = OpenAIClient.fromConfig(ProviderConfig.parse({ api: 'responses' }), {
      fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req' } }),
    })
    for await (const chunk of client.stream(request)) {
      if (chunk.type === 'done') return chunk.response
    }
  }

  it('preserves upstream quota errors in response.failed', async () => {
    const code = 'subscription_sharing_usage_limit_exceeded'
    await expect(read({ type: 'response.failed', response: { error: { code, message: 'limit' } } })).rejects.toMatchObject({
      name: 'ProviderError', code: 'quota_exhausted', message: 'limit', upstreamCode: code, retryable: false,
    })
  })

  it.each([true, false])('preserves error parameters with named SSE events = %s', async (named) => {
    const code = 'subscription_sharing_unsupported_capability'
    await expect(read({ type: 'error', code, param: 'tools', message: 'No tools' }, named)).rejects.toMatchObject({
      name: 'ProviderError', code: 'unsupported_capability', upstreamCode: code, param: 'tools', message: 'No tools',
      ...(named ? { requestId: 'req' } : {}),
    })
  })

  it('reports unknown errors, malformed events and missing terminal events as protocol failures', async () => {
    await expect(read({ type: 'error', code: 'unknown', param: 'x', message: 'bad' })).rejects.toMatchObject({
      code: 'protocol_error', upstreamCode: 'unknown', param: 'x', message: 'bad',
    })
    await expect(read({ type: 'response.completed' })).rejects.toMatchObject({ code: 'protocol_error' })
    await expect(read({ type: 'response.output_text.delta', delta: 'partial' })).rejects.toMatchObject({
      code: 'protocol_error', message: 'The response stream ended without a result',
    })
    expect(await read({ type: 'response.incomplete', response: { status: 'incomplete', output: [] } })).toMatchObject({ finishReason: 'other' })
  })
})
