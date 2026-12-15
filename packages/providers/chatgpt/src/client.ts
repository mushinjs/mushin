import { z } from '@mushinjs/core'
import { classifyProviderError, ProviderError } from '@mushinjs/plugin-providers'
import type { ChatRequest, ChatResponse, ProviderClient, ProviderErrorCode, StreamEvent } from '@mushinjs/plugin-providers'
import type { AuthorizedSession, ChatGptAuth } from './auth'
import type { ModelCatalog } from './models'
import { failure } from './redact'

const RAW = 'openai-responses'

function payload(request: ChatRequest, effort?: string) {
  const system: string[] = []
  const input: unknown[] = []
  for (const message of request.messages) {
    switch (message.role) {
      case 'system':
        system.push(message.content)
        break
      case 'user':
        input.push({
          role: 'user',
          content: typeof message.content === 'string' ? message.content : message.content.map((part) =>
            part.type === 'text' ? { type: 'input_text', text: part.text } : { type: 'input_image', image_url: part.url, detail: 'auto' }),
        })
        break
      case 'assistant':
        if (message.raw?.type === RAW && Array.isArray(message.raw.content) && message.raw.content.length) {
          input.push(...message.raw.content)
        } else if (message.content) input.push({ role: 'assistant', content: message.content })
        break
    }
  }
  // Construct from scratch. Even LlmService.test() supplies unsupported generation options.
  return {
    model: request.model, ...(system.length && { instructions: system.join('\n\n') }), input,
    ...(effort && { reasoning: { effort } }), include: ['reasoning.encrypted_content'], store: false, stream: true,
  }
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function text(value: unknown) {
  return typeof value === 'string' ? value : undefined
}

function classify(code: string, status: number | undefined, message: string): ProviderErrorCode {
  if (/(?:^|_)(?:usage_limit_exceeded|quota_exceeded|quota_exhausted)$/.test(code)) return 'quota_exhausted'
  if (/(?:not_eligible|ineligible)$/.test(code)) return 'account_ineligible'
  if (/(?:unsupported_capability|route_not_supported)$/.test(code)) return 'unsupported_capability'
  if (/(?:invalid_user|scope_not_authorized|invalid_authorization_context)$/.test(code)) return 'authorization_required'
  if (/(?:usage|user|temporarily)_unavailable$/.test(code)) return 'temporarily_unavailable'
  return classifyProviderError({ code, status, message }, { billingMode: 'subscription' })?.code ?? 'protocol_error'
}

async function rejectUpstream(auth: ChatGptAuth, authorized: AuthorizedSession, response: Response, body: unknown): Promise<never> {
  const outer = fields(body)
  const detail = fields(outer.error ?? body)
  const upstreamCode = text(detail.code) ?? text(outer.error) ?? text(detail.type)
  const status = response.ok ? undefined : response.status
  const message = text(detail.message) ?? upstreamCode ?? `ChatGPT request failed (HTTP ${response.status})`
  const { accessToken, refreshToken, idToken } = authorized.session
  const error = failure(classify(upstreamCode ?? '', status, message), message, {
    status, upstreamCode, param: text(detail.param),
    requestId: response.headers.get('x-request-id') ?? text(detail.request_id),
  }, [accessToken, refreshToken, idToken])
  const reset = detail.reset_at ?? detail.resets_at
  const quotaResetAt = typeof reset === 'number' ? (reset < 1e12 ? reset * 1000 : reset) : undefined
  await auth.recordFailure(authorized, error, quotaResetAt)
  throw error
}

/** One native fetch (maxRetries: 0). Never replay a billable request, even via redirects. */
export async function requestApi(auth: ChatGptAuth, authorized: AuthorizedSession, route: '/models' | '/responses', signal?: AbortSignal, body?: object) {
  let response
  try {
    response = await fetch(auth.endpoints.apiBaseURL + route, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal,
      headers: {
        Authorization: `Bearer ${authorized.session.accessToken}`,
        ...(body && { 'Content-Type': 'application/json', Accept: 'text/event-stream' }),
      },
      body: body && JSON.stringify(body),
    })
  } catch {
    signal?.throwIfAborted()
    throw failure('temporarily_unavailable', 'Could not reach the ChatGPT API')
  }
  if (!response.ok) return rejectUpstream(auth, authorized, response, await response.json().catch(() => null))
  return response
}

function malformed(response: Response, message = 'Malformed ChatGPT SSE event') {
  return failure('protocol_error', message, { requestId: response.headers.get('x-request-id') ?? undefined })
}

function parseEvent(frame: string, response: Response) {
  const data: string[] = []
  let name: string | undefined
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
    if (line.startsWith('event:')) name = line.slice(6).trim()
  }
  if (!data.length) return
  if (data[0] === '[DONE]') throw malformed(response, 'ChatGPT stream ended without response.completed')
  let event
  try {
    event = fields(JSON.parse(data.join('\n')))
  } catch {
    throw malformed(response)
  }
  const type = text(event.type) ?? name
  if (!type) throw malformed(response)
  return { type, event }
}

/** SIWC streams may omit Content-Type. Decode UTF-8 incrementally across arbitrary HTTP chunks. */
async function* events(response: Response) {
  if (!response.body) throw malformed(response, 'Missing ChatGPT response stream')
  const decoder = new TextDecoder()
  const reader = response.body.getReader()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      const frames = buffer.split(/\r?\n\r?\n/)
      buffer = done ? '' : frames.pop()!
      for (const frame of frames) {
        const parsed = parseEvent(frame, response)
        if (parsed) yield parsed
      }
      if (done) return
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

const completed = z.object({
  output: z.array(z.looseObject({ type: z.string() })).optional(),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }).nullish(),
  status: z.literal('completed').optional(),
})

function result(response: Response, value: unknown, deltas: string): ChatResponse {
  const parsed = completed.safeParse(value)
  if (!parsed.success) throw malformed(response, 'Malformed ChatGPT response result')
  const { output, usage } = parsed.data
  let final = ''
  for (const item of output ?? []) {
    if (item.type !== 'message' || !Array.isArray(item.content)) continue
    for (const part of item.content) if (fields(part).type === 'output_text') final += text(fields(part).text) ?? ''
  }
  return {
    text: final || deltas, toolCalls: [], finishReason: 'stop',
    ...(usage && { usage: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens } }),
    ...(output?.length && { raw: { type: RAW, content: output } }),
  }
}

export class ChatGptClient implements ProviderClient {
  constructor(private auth: ChatGptAuth, private catalog: ModelCatalog, private accountId?: string) {}

  async listModels(signal?: AbortSignal) {
    return (await this.catalog.list(this.accountId, signal)).map((model) => model.id)
  }

  async *stream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    request.signal?.throwIfAborted()
    const authorized = await this.auth.ensureFreshSession(this.accountId)
    const effort = request.effort && this.catalog.reasoningEffort(authorized.accountId, request.model, request.effort)
    const response = await requestApi(this.auth, authorized, '/responses', request.signal, payload(request, effort))
    let deltas = ''
    try {
      for await (const { type, event } of events(response)) {
        request.signal?.throwIfAborted()
        if (type === 'response.output_text.delta') {
          if (typeof event.delta !== 'string') throw malformed(response)
          deltas += event.delta
          yield { type: 'delta', text: event.delta }
        } else if (type === 'response.completed') {
          const answer = result(response, event.response, deltas)
          if (request.effort && !effort) answer.effortIgnored = true
          await this.auth.clearQuota(authorized)
          yield { type: 'done', response: answer }
          return
        } else if (type === 'response.failed' || type === 'error') {
          await rejectUpstream(this.auth, authorized, response, event.response ?? event)
        } else if (type === 'response.incomplete') {
          throw malformed(response, 'ChatGPT returned an incomplete response')
        }
      }
    } catch (error) {
      request.signal?.throwIfAborted()
      if (error instanceof ProviderError) throw error
    }
    request.signal?.throwIfAborted()
    throw malformed(response, 'ChatGPT stream ended without response.completed')
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    for await (const event of this.stream(request)) {
      if (event.type === 'done') return event.response
    }
    throw failure('protocol_error', 'ChatGPT stream ended without response.completed')
  }
}
