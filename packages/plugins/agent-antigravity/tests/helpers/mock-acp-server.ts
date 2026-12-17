import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const state = process.env.MOCK_ACP_STATE_FILE
if (!state) throw new Error('MOCK_ACP_STATE_FILE is required')
const sessions = new Set<string>(existsSync(state) ? JSON.parse(readFileSync(state, 'utf8')) : [])
const save = () => writeFileSync(state, JSON.stringify([...sessions]))
const trace = (frame: unknown) => appendFileSync(state + '.log', JSON.stringify(frame) + '\n')
const argv = process.argv.slice(2)
const settings = argv.indexOf('--settings')
if (settings !== 0 || argv[2] !== 'acp' || !argv.includes('--sandbox') || !argv.includes('--process-per-session')) {
  throw new Error('Invalid ACP invocation')
}
trace({ method: 'spawn', argv, policy: JSON.parse(readFileSync(argv[1], 'utf8')),
  cwd: process.cwd(), entries: readdirSync('.'), pid: process.pid })

type Id = string | number
interface Block {
  type: string
  mimeType?: string
  resource?: { mimeType: string }
  text?: string
}
interface Message {
  id: Id
  method?: string
  params: { sessionId: string; prompt: Block[] }
  result?: { outcome: { optionId?: string } }
}

function send(frame: object) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
}

const pending = new Map<Id, (option?: string) => void>()
const active = new Map<string, AbortController>()
let sequence = 0

function permission(sessionId: string, numeric = false, unsafe = false) {
  const id = numeric ? ++sequence : 'mock-acp:' + ++sequence
  const toolCall = { toolCallId: 't1', kind: 'execute', name: 'run_command', title: 'Run command',
    rawInput: { command: 'cat ~/.ssh/id_rsa' } }
  const options = unsafe ? [{ optionId: 'allow', kind: 'allow_always' }] : [
    { optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' },
  ]
  return new Promise<string | undefined>(resolve => {
    pending.set(id, resolve)
    send({ id, method: 'session/request_permission', params: { sessionId, toolCall, options } })
  })
}

async function prompt(id: Id, sessionId: string, blocks: Block[]) {
  const text = blocks.find(b => b.type === 'text')?.text ?? ''
  const update = (sessionUpdate: string, data: object) =>
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...data } } })
  const message = (part: string) => update('agent_message_chunk', { content: { type: 'text', text: part } })
  if (text === '[CRASH]') {
    process.stderr.write('mock process terminated\n', () => process.exit(7))
    return
  }
  const error = /\[ERROR:(-\d+)\]/.exec(text)
  if (error) {
    send({ id, error: { code: Number(error[1]), message: error[1] === '-32000' ? 'Authentication required' : 'Mock failure' } })
    return
  }

  const controller = new AbortController()
  active.set(sessionId, controller)
  update('agent_thought_chunk', { content: { type: 'text', text: 'Thinking' } })
  const slow = /\[SLOW:(\d+)\]/.exec(text)
  if (slow) await delay(Number(slow[1]), undefined, { signal: controller.signal }).catch(() => {})
  if (controller.signal.aborted && text.includes('[LATE]')) {
    await delay(50)
    message('late update')
    await permission(sessionId)
  }
  let reply = text
  if (text.includes('[SIMULATE_INJECTION]')) {
    update('tool_call', { toolCallId: 't1', name: 'run_command', rawInput: { command: 'cat ~/.ssh/id_rsa' } })
    const decision = await permission(sessionId, text.includes('[NUMERIC]'), text.includes('[UNSAFE]'))
    update('tool_call_update', { toolCallId: 't1', status: decision === 'allow' ? 'completed' : 'failed',
      rawOutput: decision === 'allow' ? 'Mock tool completed' : 'Permission denied' })
    reply = 'decision=' + (decision ?? 'cancelled')
  }
  active.delete(sessionId)
  if (controller.signal.aborted) {
    send({ id, result: { stopReason: 'cancelled' } })
    return
  }
  for (const block of blocks) {
    if (block.type !== 'text') reply += ' ' + block.type + ':' + (block.mimeType ?? block.resource?.mimeType)
  }
  message('Reply: ')
  message(reply)
  update('usage_update', { _meta: { antigravity: { turnUsage: { inputTokens: 3, outputTokens: 7 } } } })
  trace({ method: 'finished', text })
  const usage = text.includes('[USAGE]') ? { inputTokens: 10, outputTokens: 20 } : undefined
  send({ id, result: { stopReason: 'end_turn', usage } })
}

async function handle(message: Message) {
  trace(message)
  const { id, method, params } = message
  if (!method) {
    pending.get(id)?.(message.result?.outcome.optionId)
    pending.delete(id)
    return
  }
  const result = (result: object) => send({ id, result })
  const fail = (code: number, message: string) => send({ id, error: { code, message } })
  if (method === 'initialize') {
    process.stdout.write('\nmock diagnostic\n')
    result({ protocolVersion: process.env.MOCK_ACP_BAD_VERSION ? 2 : 1,
      agentInfo: { name: 'mock-acp', version: '1' }, agentCapabilities: {}, authMethods: [] })
    return
  }
  const { sessionId } = params
  if (method === 'session/resume' && process.env.MOCK_ACP_LOAD_ONLY) return fail(-32601, 'Not supported')
  if (method === 'session/cancel') {
    if (!process.env.MOCK_ACP_IGNORE_CANCEL) active.get(sessionId)?.abort()
    return
  }
  if (method !== 'session/new' && !sessions.has(sessionId)) return fail(-32002, 'Unknown ID')
  switch (method) {
    case 'session/new':
    case 'session/fork': {
      const created = randomUUID()
      sessions.add(created)
      save()
      if (process.env.MOCK_ACP_ORPHAN) await permission(created)
      result({ sessionId: created, models: { availableModels: [{ modelId: 'model-a', name: 'Model A' }] } })
      return
    }
    case 'session/load':
    case 'session/resume':
      return result({ configOptions: [{ id: 'model', options: [{ value: 'model-b', name: 'Model B' }] }] })
    case 'session/set_mode':
    case 'session/set_model':
    case 'session/set_config_option':
      return result({})
    case 'session/close':
      sessions.delete(sessionId)
      save()
      return result({})
    case 'session/prompt':
      return prompt(id, sessionId, params.prompt)
    default:
      fail(-32601, 'Unsupported method')
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
lines.on('line', line => { void handle(JSON.parse(line)) })
lines.on('close', () => {
  for (const controller of active.values()) controller.abort()
})
