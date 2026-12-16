import { z } from '@mushinjs/core'
import { classifyProviderError, ProviderError } from '@mushinjs/plugin-providers'
import type { ChatRequest, ChatResponse, ProviderClient, ProviderErrorCode, StreamEvent } from '@mushinjs/plugin-providers'
import type { AuthorizedSession, ChatGptAuth } from './auth'
import type { ModelCatalog } from './models'
import { failure } from './redact'
import { MUSHIN_TOOL_NAMESPACE, packTools, RAW, toInput, type ToolNamespaceMap, unpackToolCall } from './tools'

function payload(request: ChatRequest, effort: string | undefined, packed: ReturnType<typeof packTools>) {
  // Construct from scratch. Even LlmService.test() supplies unsupported generation options.
  return {
    model: request.model, ...toInput(request.messages, packed),
    ...(packed.tools.length && { tools: packed.tools }),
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
  const status = response.ok ? (typeof detail.status === 'number' ? detail.status : undefined) : response.status
  const message = text(detail.message) ?? upstreamCode ?? `ChatGPT request failed (HTTP ${response.status})`
  const { accessToken, refreshToken, idToken } = authorized.session
  const error = failure(classify(upstreamCode ?? '', status, message), message, {
    status, upstreamCode, param: text(detail.param) ?? text(outer.param),
    requestId: response.headers.get('x-request-id') ?? text(detail.request_id) ?? text(outer.request_id),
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

const functionCall = z.object({
  id: z.string().optional(),
  call_id: z.string().min(1),
  namespace: z.literal(MUSHIN_TOOL_NAMESPACE).nullish(),
  name: z.string().min(1),
  arguments: z.string().nullish(),
})
const partialCall = functionCall.partial()
type PendingCall = z.infer<typeof partialCall> & { index?: number }

/** Some streams identify argument chunks by item ID, others only by output position. */
class StreamCalls {
  private readonly calls: PendingCall[] = []

  constructor(private readonly response: Response) {}

  private find(id?: string, index?: number, callId?: string) {
    const match = this.calls.find((call) => (id && call.id === id) || (callId && call.call_id === callId))
    if (match || index === undefined) return match
    // Use position only when it doesn't contradict explicit identifiers.
    return this.calls.find((call) => call.index === index
      && (!id || !call.id || id === call.id)
      && (!callId || !call.call_id || callId === call.call_id))
  }

  update(type: string, event: Record<string, unknown>) {
    const index = typeof event.output_index === 'number' ? event.output_index : undefined
    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      const item = fields(event.item)
      if (item.type !== 'function_call') return
      const parsed = partialCall.safeParse(item)
      if (!parsed.success) throw malformed(this.response, 'Malformed ChatGPT function call')
      const call = parsed.data
      const previous = this.find(call.id, index, call.call_id)
      if (previous) {
        Object.assign(previous, call, { index: index ?? previous.index, arguments: call.arguments || previous.arguments })
      } else this.calls.push({ ...call, index })
    } else if (type === 'response.function_call_arguments.delta' || type === 'response.function_call_arguments.done') {
      const id = text(event.item_id)
      const call = this.find(id, index)
      if (!call) return
      // A chunk can be the first event to carry both identifiers.
      call.id ??= id
      call.index ??= index
      if (type === 'response.function_call_arguments.delta') {
        if (typeof event.delta !== 'string') throw malformed(this.response)
        call.arguments = (call.arguments ?? '') + event.delta
      } else {
        if (typeof event.arguments !== 'string') throw malformed(this.response)
        call.arguments = event.arguments
      }
    }
  }

  unpack(output: Record<string, unknown>[], map: ToolNamespaceMap) {
    const final = output.flatMap((item, index) => {
      if (item.type !== 'function_call') return []
      const tracked = this.find(text(item.id), index, text(item.call_id))
      const args = item.arguments == null || item.arguments === '' ? tracked?.arguments : item.arguments
      return [{ ...tracked, ...item, arguments: args }]
    })
    const toolCalls = (final.length ? final : this.calls).map((item) => {
      const parsed = functionCall.safeParse(item)
      if (!parsed.success) throw malformed(this.response, 'Malformed ChatGPT function call')
      return unpackToolCall(parsed.data, map)
    })
    // Nonempty raw turns are replayed verbatim, so they must include calls recovered only from SSE.
    if (output.length && !final.length && toolCalls.length) {
      const recovered = toInput([{ role: 'assistant', content: '', toolCalls }], map)
      return { toolCalls, content: [...output, ...recovered.input] }
    }
    return { toolCalls, content: output }
  }
}

function result(response: Response, value: unknown, deltas: string, calls: StreamCalls, map: ToolNamespaceMap): ChatResponse {
  const parsed = completed.safeParse(value)
  if (!parsed.success) throw malformed(response, 'Malformed ChatGPT response result')
  const { output, usage } = parsed.data
  let final = ''
  for (const item of output ?? []) {
    if (item.type !== 'message' || !Array.isArray(item.content)) continue
    for (const part of item.content) if (fields(part).type === 'output_text') final += text(fields(part).text) ?? ''
  }
  const { toolCalls, content } = calls.unpack(output ?? [], map)
  return {
    text: final || deltas, toolCalls, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
    ...(usage && { usage: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens } }),
    ...(content.length && { raw: { type: RAW, content } }),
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
    const packed = packTools(request.tools)
    const response = await requestApi(this.auth, authorized, '/responses', request.signal, payload(request, effort, packed))
    const calls = new StreamCalls(response)
    let deltas = ''
    try {
      for await (const { type, event } of events(response)) {
        request.signal?.throwIfAborted()
        if (type === 'response.output_text.delta') {
          if (typeof event.delta !== 'string') throw malformed(response)
          deltas += event.delta
          yield { type: 'delta', text: event.delta }
        } else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
          if (typeof event.delta !== 'string') throw malformed(response)
          yield { type: 'reasoning', text: event.delta }
        } else if (type === 'response.completed') {
          const answer = result(response, event.response, deltas, calls, packed)
          if (request.effort && !effort) answer.effortIgnored = true
          await this.auth.clearQuota(authorized)
          yield { type: 'done', response: answer }
          return
        } else if (type === 'response.failed' || type === 'error') {
          await rejectUpstream(this.auth, authorized, response, event.response ?? event)
        } else if (type === 'response.incomplete') {
          throw malformed(response, 'ChatGPT returned an incomplete response')
        } else calls.update(type, event)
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
