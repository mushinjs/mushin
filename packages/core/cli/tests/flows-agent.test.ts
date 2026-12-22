import type { Segment } from '@mushinjs/core'
import type { AgentSessionClient } from '@mushinjs/plugin-agent-sessions'
import type { RunTrace } from '@mushinjs/plugin-flows'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startInstance, type TestInstance, waitFor } from './helpers/instance'
import { createMockNapCat } from './helpers/mock-napcat'

let app: TestInstance
let napcat: Awaited<ReturnType<typeof createMockNapCat>>
let botId: string

beforeAll(async () => {
  napcat = await createMockNapCat()
  app = await startInstance()
  const bot = await app.call('bots.create', {
    name: 'Agent test',
    adapter: { type: 'onebot', config: { mode: 'forward', url: napcat.url } },
  })
  botId = bot.id
  await waitFor(async () => (await app.call('bots.get', { id: botId })).status === 'online')
  await app.call('permissions.update', { bot: botId, masters: ['42'] })
})

afterAll(async () => {
  await app?.stop()
  await napcat?.close()
})

function registerAgent(agentId: string) {
  let count = 0
  const client = {
    agentId,
    createSession: vi.fn<AgentSessionClient['createSession']>(async () => ({ externalSessionId: 'session-' + ++count })),
    resumeSession: vi.fn<AgentSessionClient['resumeSession']>(async () => {}),
    closeSession: vi.fn<AgentSessionClient['closeSession']>(async () => {}),
    cancel: vi.fn<AgentSessionClient['cancel']>(async () => {}),
    respondPermission: vi.fn<AgentSessionClient['respondPermission']>(async () => {}),
    send: vi.fn<AgentSessionClient['send']>(async function* (id, { text }) {
      yield { type: 'thinking_delta', text: 'checking' }
      yield { type: 'text_delta', text: id }
      yield { type: 'completed', text: id + ' ' + text }
    }),
  }
  app.ctx.agentSessions.registerClient(client)
  return client
}

function edge(source: string, target: string, output = 'next') {
  return { source, sourceHandle: 'exec:' + output, target, targetHandle: 'exec' }
}

async function say(id: string, user: string, text: string, group?: string, media: Segment[] = []) {
  const message = [{ type: 'text', data: { text } }, ...media]
  const runs = () => app.call<RunTrace[]>('flows.runs', { id })
  const previous = (await runs()).at(-1)?.id
  if (group) napcat.pushGroupMessage(group, user, message)
  else napcat.pushPrivateMessage(user, message)
  const trace = await waitFor(async () => {
    const latest = (await runs()).at(-1)
    return latest && latest.id !== previous && latest.botId === botId ? latest : undefined
  })
  expect(trace.error).toBeUndefined()
  return trace
}

describe('external agent flows', () => {
  it('gates DMs, resumes a conversation, and intercepts /reset before starting fresh', async () => {
    expect(app.ctx.agentSessions.getClient('antigravity')).toBeDefined()
    const agent = registerAgent('private-agent')
    const config = { agentId: agent.agentId }
    const flow = await app.call('flows.create', {
      name: 'Private agent', bots: [botId],
      nodes: [
        { id: 'trigger', type: 'trigger.message', config: { when: 'private' } },
        { id: 'guard', type: 'logic.permission', config: { allow: ['master'] } },
        { id: 'limit', type: 'logic.rateLimit', config: { limit: 5, seconds: 60, per: 'user' } },
        { id: 'quota', type: 'logic.dailyQuota', config: { times: 50, per: 'user' } },
        { id: 'agent', type: 'agent.chat', config: { ...config, model: '  ', effort: ' high ', workspaceScope: '  ' } },
        { id: 'reply', type: 'action.reply', inputs: { text: '{{agent.reply}}' } },
        { id: 'command', type: 'trigger.keyword', config: { when: 'private', keywords: ['/reset'], mode: 'exact' }, priority: 10, intercept: 'flow' },
        { id: 'owner', type: 'logic.permission', config: { allow: ['master'] } },
        { id: 'reset', type: 'agent.reset', config },
        { id: 'ack', type: 'action.reply', config: { text: 'Reset done' } },
      ],
      edges: [
        edge('trigger', 'guard'), edge('guard', 'limit', 'allow'), edge('limit', 'quota', 'ok'),
        edge('quota', 'agent', 'ok'), edge('agent', 'reply'),
        edge('command', 'owner'), edge('owner', 'reset', 'allow'), edge('reset', 'ack'),
      ],
    })
    expect(flow.issues).toEqual([])
    const denied = await say(flow.id, '7', 'blocked')
    expect(denied.steps.at(-1)).toMatchObject({ nodeId: 'guard', exec: 'deny' })
    expect(denied.replies).toEqual([])
    expect(agent.createSession).not.toHaveBeenCalled()
    expect(agent.send).not.toHaveBeenCalled()

    const first = await say(flow.id, '42', 'hello')
    expect(first.replies).toEqual(['session-1 hello'])
    expect(first.steps.find(step => step.nodeId === 'agent')?.outputs).toEqual({
      reply: 'session-1 hello', thinking: 'checking', sessionId: 'session-1', error: '',
    })
    expect(agent.createSession).toHaveBeenCalledWith(expect.objectContaining({
      permissionPolicy: 'deny-all', mode: 'default', model: undefined, effort: 'high',
    }))
    expect((await say(flow.id, '42', 'again')).replies).toEqual(['session-1 again'])
    expect(agent.resumeSession).toHaveBeenCalledExactlyOnceWith('session-1', expect.anything())
    expect(agent.createSession).toHaveBeenCalledTimes(1)

    const reset = await say(flow.id, '42', '/reset')
    expect(reset.replies).toEqual(['Reset done'])
    expect(reset.steps.find(step => step.nodeId === 'reset')?.outputs).toEqual({ reset: true, error: '' })
    expect(agent.closeSession).toHaveBeenCalledExactlyOnceWith('session-1')
    expect(await app.ctx.agentSessions.listMappings(config)).toEqual([])
    const fresh = await say(flow.id, '42', 'fresh', undefined, [
      { type: 'image', data: { url: 'data:image/png;base64,YWJj' } },
      { type: 'record', data: { dataUrl: 'data:audio/ogg;base64,YWJj' } },
      { type: 'file', data: { url: 'https://example.invalid/remote' } },
    ])
    expect(fresh.replies).toEqual(['session-2 fresh[image][record][file]'])
    expect(agent.send.mock.calls.at(-1)?.[1].attachments).toMatchObject([
      { kind: 'image', mimeType: 'image/png', path: expect.stringMatching(/\.png$/) },
      { kind: 'audio', mimeType: 'audio/ogg', path: expect.stringMatching(/\.ogg$/) },
    ])
    expect(agent.send).toHaveBeenCalledTimes(3)
    expect(agent.createSession).toHaveBeenCalledTimes(2)
  })

  it('shares a session across users only within the same group and routes agent errors', async () => {
    const agent = registerAgent('group-agent')
    const config = { agentId: agent.agentId, sessionScope: 'channel' }
    const [chat] = await app.call('flows.nodeTypes', { types: ['agent.chat'] })
    expect(chat.configSchema.properties).not.toHaveProperty('permissionPolicy')
    const flow = await app.call('flows.create', {
      name: 'Group agent', bots: [botId],
      nodes: [
        { id: 'trigger', type: 'trigger.message', config: { when: 'group' } },
        // Older flows could select a reserved MCP option. They still run with all permissions denied.
        { id: 'agent', type: 'agent.chat', config: { ...config, permissionPolicy: 'allow-scoped-mcp' } },
        { id: 'reply', type: 'action.reply', inputs: { text: '{{agent.reply}}' } },
        { id: 'failed', type: 'action.reply', inputs: { text: '{{agent.error}}' } },
        { id: 'command', type: 'trigger.keyword', config: { when: 'group', keywords: ['/reset'], mode: 'exact' }, priority: 10, intercept: 'flow' },
        { id: 'reset', type: 'agent.reset', config },
      ],
      edges: [edge('trigger', 'agent'), edge('agent', 'reply'), edge('agent', 'failed', 'error'), edge('command', 'reset')],
    })
    expect(flow.issues).toEqual([])
    expect((await say(flow.id, '42', 'one', '500')).replies).toEqual(['session-1 one'])
    expect(agent.createSession.mock.calls[0][0].permissionPolicy).toBe('deny-all')
    expect((await say(flow.id, '7', 'two', '500')).replies).toEqual(['session-1 two'])
    expect(agent.resumeSession).toHaveBeenCalledExactlyOnceWith('session-1', expect.anything())
    expect((await say(flow.id, '42', 'three', '501')).replies).toEqual(['session-2 three'])
    expect(agent.createSession).toHaveBeenCalledTimes(2)
    agent.send.mockImplementationOnce(async function* () {
      yield { type: 'text_delta', text: 'incomplete' }
      yield { type: 'error', code: 'offline', message: 'Agent unavailable' }
    })
    const failed = await say(flow.id, '7', 'four', '500')
    expect(failed.replies).toEqual(['Agent unavailable'])
    expect(failed.steps.find(step => step.nodeId === 'agent')).toMatchObject({
      exec: 'error', outputs: { reply: '', thinking: '', sessionId: '', error: 'Agent unavailable' },
    })
    await say(flow.id, '7', '/reset', '500')
    expect(agent.closeSession).toHaveBeenCalledExactlyOnceWith('session-1')
    expect((await say(flow.id, '42', 'five', '500')).replies).toEqual(['session-3 five'])
    expect((await say(flow.id, '7', 'six', '501')).replies).toEqual(['session-2 six'])
  })
})
