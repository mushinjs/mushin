import type { AgentSessionClient } from '@mushinjs/plugin-agent-sessions'
import { type ApprovalMode, DELEGATE_TOOL } from '@mushinjs/plugin-fairy'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { startInstance, type TestInstance, waitFor } from './helpers/instance'
import { createMockOpenAI } from './helpers/mock-openai'

let app: TestInstance
let llm: Awaited<ReturnType<typeof createMockOpenAI>>

beforeAll(async () => {
  llm = await createMockOpenAI()
  app = await startInstance()
  await app.call('plugins.disable', { id: 'agent-antigravity' })
  await waitFor(() => !app.ctx.agentSessions.getClient('antigravity'))
  await app.call('providers.create', { name: 'Mock', type: 'openai', config: { baseURL: llm.baseURL, apiKey: 'sk-test-1234567890' }, models: ['mock-model'] })
})

afterAll(async () => {
  await app?.stop()
  await llm?.close()
})

const permission = { type: 'permission_request', requestId: 'permission-1', action: 'read', target: 'README.md', detail: 'Read the project overview' } as const
const answer = 'Found the overview.'
const fallback = 'Skipped README.md and used the file listing.'

function registerAgent() {
  const respondPermission = vi.fn<AgentSessionClient['respondPermission']>(async () => {})
  const client = {
    agentId: 'antigravity',
    createSession: vi.fn<AgentSessionClient['createSession']>(async () => ({ externalSessionId: 'acp-session' })),
    resumeSession: vi.fn<AgentSessionClient['resumeSession']>(async () => {}),
    closeSession: vi.fn<AgentSessionClient['closeSession']>(async () => {}),
    cancel: vi.fn<AgentSessionClient['cancel']>(async () => {}),
    respondPermission,
    send: vi.fn<AgentSessionClient['send']>(async function* () {
      yield { type: 'thinking_delta', text: 'Checking files' }
      yield { type: 'tool_start', callId: 'step', name: 'read', input: { path: 'README.md' } }
      yield permission
      if (respondPermission.mock.lastCall?.[2] === 'allow') {
        yield { type: 'tool_end', callId: 'step', output: 'Project overview' }
        yield { type: 'text_delta', text: 'Found ' }
        yield { type: 'text_delta', text: 'the overview.' }
        yield { type: 'completed', text: '' }
      } else {
        yield { type: 'tool_end', callId: 'step', error: 'Access denied' }
        yield { type: 'completed', text: fallback }
      }
    }),
  }
  const unregister = app.ctx.agentSessions.registerClient(client)
  onTestFinished(() => unregister())
  return client
}

async function start(approvals: ApprovalMode = 'default', reply = answer) {
  const dashboard = await app.connect()
  onTestFinished(() => dashboard.close())
  llm.enqueue({ toolCalls: [{ name: DELEGATE_TOOL, arguments: { role: 'antigravity', task: 'Inspect workspace', context: 'Start with README.md' } }] })
  llm.setFallback({ text: reply })
  const sending = dashboard.call('fairy.send', { text: 'Inspect workspace', approvals })
  const confirm = () => waitFor(() => dashboard.fairyEvents().find(event => event.type === 'confirm'))
  return { dashboard, sending, confirm }
}

describe('Fairy delegation to Antigravity', () => {
  it('only advertises a registered client and returns a useful report if it is unavailable', async () => {
    expect(app.ctx.fairy.roles().map(role => role.id)).toEqual(['debug', 'setup', 'builder', 'developer'])
    const { dashboard, sending } = await start('default', 'Please enable Antigravity.')
    const { session } = await sending
    expect(dashboard.fairyEvents(session).find(event => event.type === 'tool-result')).toMatchObject({
      ok: false, result: { status: 'failed', summary: expect.stringContaining('Antigravity agent is not available') },
    })
  })

  it('links approval, streamed steps and the saved child to the delegate call', async () => {
    const agent = registerAgent()
    expect(await app.call('fairy.roles.list')).toContainEqual(expect.objectContaining({ id: 'antigravity', ready: true, toolNames: [] }))
    const { dashboard, sending, confirm } = await start()
    const { session: child, parent, call, ...request } = await confirm()
    expect(request).toMatchObject({
      id: permission.requestId, action: 'antigravity.permission',
      input: { action: permission.action, target: permission.target, detail: permission.detail },
    })
    expect(dashboard.fairyEvents(parent)).toContainEqual(expect.objectContaining({ type: 'tool-call', id: call, action: 'fairy.delegate' }))
    expect(await app.call('fairy.sessions')).toContainEqual(expect.objectContaining({ id: parent, waiting: 'confirm' }))
    expect(await app.call('fairy.preview', { id: child })).toMatchObject({
      running: true, waiting: { action: 'antigravity.permission' }, steps: [{ action: 'antigravity.read', state: 'running' }],
    })
    expect(agent.respondPermission).not.toHaveBeenCalled()
    await dashboard.call('fairy.confirm', { session: child, id: request.id, approved: true })
    expect(await sending).toMatchObject({ session: parent })
    expect(agent.respondPermission).toHaveBeenCalledExactlyOnceWith('acp-session', request.id, 'allow')
    expect(agent.createSession).toHaveBeenCalledWith(expect.objectContaining({
      permissionPolicy: 'ask-bridge', mode: 'default', cwd: expect.stringContaining(`fairy-${parent}-`),
    }))
    expect(agent.send).toHaveBeenCalledWith('acp-session', { text: 'Inspect workspace\n\nStart with README.md' }, expect.any(AbortSignal))
    expect(await app.ctx.agentSessions.listMappings({ botId: 'fairy' })).toContainEqual(expect.objectContaining({
      key: { botId: 'fairy', platform: 'console', channelType: 'direct', channelId: parent, userId: 'fairy', agentId: 'antigravity' },
    }))
    const events = dashboard.fairyEvents(child)
    expect(events.every(event => event.parent === parent && event.call === call)).toBe(true)
    expect(events.map(event => event.type)).toEqual(['start', 'reasoning', 'tool-call', 'confirm', 'confirmed', 'tool-result', 'delta', 'delta', 'done'])
    expect(events[4]).toMatchObject({ id: request.id })
    expect(events[5]).toMatchObject({ id: 'step', ok: true, result: 'Project overview' })
    const report = JSON.parse(llm.requests.at(-1).messages.at(-1).content)
    expect(report).toEqual({ role: 'antigravity', task: child, status: 'done', summary: answer, findings: [], changes: [] })
    expect(dashboard.fairyEvents(parent).at(-1)).toMatchObject({ type: 'done', text: answer })
    expect(await app.call('fairy.preview', { id: report.task })).toMatchObject({
      running: false, steps: [{ action: 'antigravity.read', state: 'ok' }],
      messages: [{ role: 'user', text: 'Inspect workspace' }, { role: 'assistant', text: answer }],
    })
    const saved = await app.call('fairy.session', { id: report.task })
    expect(saved).toMatchObject({ role: 'antigravity', parent: { session: parent, call }, running: false, toolsStale: false })
    expect(saved.messages[0].content).toContain('Start with README.md')
    expect(saved.messages.at(-1)).toMatchObject({ role: 'assistant', content: answer })
  })

  it('keeps a permission pending in auto and lets the agent finish with a fallback after denial', async () => {
    const agent = registerAgent()
    const { dashboard, sending, confirm } = await start('ask', fallback)
    const { session, parent, id } = await confirm()
    await dashboard.call('fairy.approvals', { session: parent, mode: 'auto' })
    await dashboard.call('fairy.confirm', { session, id, approved: false })
    await sending
    expect(agent.respondPermission).toHaveBeenCalledExactlyOnceWith('acp-session', id, 'deny')
    expect(dashboard.fairyEvents(session)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'tool-result', id, ok: false, error: 'Declined by the user' }),
      expect.objectContaining({ type: 'tool-result', id: 'step', ok: false, error: 'Access denied' }),
    ]))
    expect(dashboard.fairyEvents(session).some(event => event.type === 'confirmed')).toBe(false)
    expect(JSON.parse(llm.requests.at(-1).messages.at(-1).content)).toMatchObject({ status: 'done', summary: fallback })
    expect(dashboard.fairyEvents(parent).at(-1)).toMatchObject({ type: 'done', text: fallback })
    expect(await app.call('fairy.preview', { id: session })).toMatchObject({ steps: [{ action: 'antigravity.read', state: 'error' }] })
  })

  it('denies a pending request and stops both turns when the parent is cancelled in auto', async () => {
    const agent = registerAgent()
    const { dashboard, sending, confirm } = await start('auto')
    const { session, parent, id } = await confirm()
    expect(await dashboard.call('fairy.cancel', { session: parent })).toEqual({ ok: true })
    await sending
    expect(agent.respondPermission).toHaveBeenCalledExactlyOnceWith('acp-session', id, 'deny')
    expect(agent.cancel).toHaveBeenCalledExactlyOnceWith('acp-session')
    for (const key of [parent, session]) {
      expect(dashboard.fairyEvents(key).at(-1)).toMatchObject({ type: 'error', error: 'Stopped' })
      expect(await app.call('fairy.session', { id: key })).toMatchObject({ running: false })
    }
    await expect(dashboard.call('fairy.confirm', { session, id, approved: true })).rejects.toMatchObject({ code: 'not_found' })
  })

  it('asks again after approve and auto, treating a written reply as a denial', async () => {
    const agent = registerAgent()
    agent.send.mockImplementationOnce(async function* () {
      yield permission
      yield { type: 'permission_request', requestId: 'permission-2', action: 'edit', target: 'README.md' }
      yield { type: 'completed', text: 'Left the file unchanged.' }
    })
    const { dashboard, sending, confirm } = await start('default', 'Left the file unchanged.')
    const { session, parent, id } = await confirm()
    await dashboard.call('fairy.confirm', { session, id, approved: true })
    await dashboard.call('fairy.approvals', { session: parent, mode: 'auto' })
    const next = await waitFor(() => dashboard.fairyEvents(session).find(event => event.type === 'confirm' && event.id === 'permission-2'))
    expect(next.input).toEqual({ action: 'edit', target: 'README.md' })
    await dashboard.call('fairy.send', { session: parent, text: 'Leave it unchanged.' })
    await sending
    expect(agent.respondPermission.mock.calls).toEqual([['acp-session', id, 'allow'], ['acp-session', next.id, 'deny']])
    const reply = llm.requests.at(-1).messages.at(-1)
    expect(reply.content).toContain('Leave it unchanged.')
    expect(reply.content).not.toContain('the helper at work got it too')
  })

  it('releases an outstanding request on switching to full and allows the next request without a card', async () => {
    const agent = registerAgent()
    agent.send.mockImplementationOnce(async function* () {
      yield permission
      yield { ...permission, requestId: 'permission-2' }
      yield { type: 'completed', text: answer }
    })
    const { dashboard, sending, confirm } = await start()
    const { session, parent } = await confirm()
    await dashboard.call('fairy.approvals', { session: parent, mode: 'full' })
    await sending
    expect(agent.respondPermission.mock.calls).toEqual([['acp-session', permission.requestId, 'allow'], ['acp-session', 'permission-2', 'allow']])
    expect(dashboard.fairyEvents(session).map(event => event.type)).toEqual(['start', 'confirm', 'confirmed', 'done'])
  })

  it.each([
    { partial: '', summary: 'CLI offline' },
    { partial: 'Found README.md.', summary: 'Found README.md.\n\nCLI offline' },
  ])('preserves agent errors in the report and child session after "$partial"', async ({ partial, summary }) => {
    const agent = registerAgent()
    agent.send.mockImplementationOnce(async function* () {
      if (partial) yield { type: 'text_delta', text: partial }
      yield { type: 'error', code: 'offline', message: 'CLI offline' }
    })
    const { dashboard, sending } = await start('default', 'CLI offline')
    const { session } = await sending
    const report = dashboard.fairyEvents(session).find(event => event.type === 'tool-result').result
    expect(report).toMatchObject({ status: 'failed', summary })
    expect((await app.call('fairy.session', { id: report.task })).messages.at(-1)).toMatchObject({ role: 'assistant', content: summary })
  })

  it('keeps the child link in saved history even when a long report is shortened for Fairy', async () => {
    const agent = registerAgent()
    const text = 'A detailed finding.\n'.repeat(1_000)
    agent.send.mockImplementationOnce(async function* () {
      yield { type: 'completed', text }
    })
    const { sending } = await start()
    const { session } = await sending
    const parent = await app.call('fairy.session', { id: session })
    const report = JSON.parse(parent.messages.at(-2).content)
    expect(report.summary.length).toBeLessThan(text.length)
    expect((await app.call('fairy.session', { id: report.task })).messages.at(-1).content).toBe(text)
  })
})
