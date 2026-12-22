import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { installSkills } from '../src/skills'
import { listPage } from '../../../plugins/console/src/mcp-list'
import { startInstance, type TestInstance, TOKEN } from './helpers/instance'
import { createMockNapCat } from './helpers/mock-napcat'

let app: TestInstance
let mock: Awaited<ReturnType<typeof createMockNapCat>>
let allowed: string
let other: string

beforeAll(async () => {
  mock = await createMockNapCat()
  app = await startInstance()
  const bot = async (name: string) => (await app.call('bots.create', {
    name, enabled: false, adapter: { type: 'onebot', config: { mode: 'forward', url: mock.url } },
  })).id as string
  allowed = await bot('Permitted')
  other = await bot('Other bot')
  await app.call('flows.create', { name: 'Mine', bots: [allowed], description: 'Private notes' })
  await app.call('flows.create', { name: 'Shared', bots: [allowed, other] })
  await app.call('flows.create', { name: 'Other', bots: [other] })
  await app.call('flows.create', { name: 'Unassigned', bots: [] })
})

afterAll(async () => {
  await app?.stop()
  await mock?.close()
})

async function pair(allowControl = false, botIds = [allowed], skillNames: string[] = []) {
  const send = async (action: string, input: unknown) => {
    const response = await fetch(`${app.base}/mcp/pair/${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
    })
    expect(response.status).toBe(200)
    return await response.json() as any
  }
  const { code, ticket } = await send('start', { client: 'Test client', device: 'Local PC' })
  const { id, skills } = await app.call('pairing.review', { code })
  await app.call('pairing.decide', { id, approve: true, botIds, allowControl, skillNames })
  const grant = await send('poll', { ticket })
  expect(grant.status).toBe('approved')
  return { id: id as string, token: grant.accessToken as string, skills }
}

function post(token: string, method: string, params: unknown = {}, headers = {}) {
  return fetch(`${app.base}/mcp`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
}

async function rpc(token: string, method: string, params?: unknown) {
  const response = await post(token, method, params)
  expect(response.status).toBe(200)
  return (await response.json() as any).result
}

async function invoke(token: string, name: string, input: unknown = {}) {
  const reply = await rpc(token, 'tools/call', { name, arguments: input })
  return { error: !!reply.isError, text: reply.content[0].text as string }
}

describe('MCP paired devices', () => {
  it('shares exactly the selected local guides without a bot, a dashboard or a size cut', async () => {
    const previous = await pair()
    await installSkills(app.baseDir)
    const dir = join(app.baseDir, 'skills')
    const rules = '# Rules\n' + 'x'.repeat(60_100) + 'END'
    await mkdir(join(dir, 'my-rules'))
    await writeFile(join(dir, 'my-rules', 'SKILL.md'), rules)
    await writeFile(join(dir, 'mushin-operations', 'SKILL.md'), 'Customized version')
    await symlink(join(dir, 'my-rules'), join(dir, 'alias'), 'junction')
    const { token, skills } = await pair(false, [], ['mushin-flows', 'my-rules'])
    expect(skills).toContainEqual({ name: 'mushin-flows', official: true })
    expect(skills).toContainEqual({ name: 'mushin-operations', official: false })
    expect(skills).toContainEqual({ name: 'my-rules', official: false })
    expect(skills).not.toContainEqual(expect.objectContaining({ name: 'alias' }))
    expect((await invoke(previous.token, 'skills.list')).error).toBe(true)
    expect((await invoke(token, 'bots.list')).error).toBe(true)
    expect(JSON.parse((await invoke(token, 'skills__list')).text)).toEqual(['mushin-flows', 'my-rules'])
    expect((await invoke(token, 'skills__get', { name: 'mushin-flows' })).text)
      .toBe(await readFile(join(dir, 'mushin-flows', 'SKILL.md'), 'utf8'))
    expect((await invoke(token, 'call_tool', { name: 'skills.get', input: { name: 'my-rules' } })).text).toBe(rules)
    expect((await invoke(token, 'call_tool', { name: 'skills.get', input: { name: 'mushin-operations' } })).error).toBe(true)
    for (const name of ['alias', '../skills/my-rules', '..\\skills\\my-rules']) {
      expect((await invoke(TOKEN, 'skills.get', { name })).error).toBe(true)
    }
    await app.call('fairy.policy.set', { policies: { 'skills.get': 'off' } })
    try {
      expect((await invoke(token, 'skills.get', { name: 'my-rules' })).error).toBe(true)
    } finally {
      await app.call('fairy.policy.set', { policies: { 'skills.get': null } })
    }
  })

  it('paginates after scoping and filtering and never splits a JSON row', async () => {
    const { token } = await pair()
    const page = JSON.parse((await invoke(token, 'flows__list', { limit: 1 })).text)
    expect(page).toMatchObject({ items: [{ name: 'Mine' }], total: 1, nextOffset: null })
    expect(JSON.parse((await invoke(token, 'bots.list', { query: 'Other', offset: 0 })).text))
      .toEqual({ items: [], total: 0, nextOffset: null })
    const plugins = await invoke(TOKEN, 'call_tool', {
      name: 'plugins.list', input: { query: 'PLUGIN-CONSOLE', status: 'active', summary: true, limit: 1 },
    })
    const list = JSON.parse(plugins.text)
    expect(list).toMatchObject({ items: [{ package: '@mushinjs/plugin-console', status: 'active' }], total: 1, nextOffset: null })
    expect(list.items[0]).not.toHaveProperty('config')
    const rows = ['a'.repeat(40_000), 'b'.repeat(40_000)]
    expect(listPage(rows, {}, 60_000)).toEqual({ items: [rows[0]], total: 2, nextOffset: 1 })
    expect(listPage(rows, { offset: 1 }, 60_000)).toEqual({ items: [rows[1]], total: 2, nextOffset: null })
  })

  it('lets an administrator save and read a draft without a dashboard, then confirms publication exactly once', async () => {
    const draft = await invoke(TOKEN, 'flows__create', { name: 'Work in progress', enabled: false, bots: [] })
    expect(draft.error).toBe(false)
    const { id } = JSON.parse(draft.text)
    expect((await invoke(TOKEN, 'flows.update', { id, name: 'Revised' })).error).toBe(false)
    const questions: any[] = []
    const dashboard = await app.connect((_action, input) => {
      questions.push(input)
      return { choice: 1 }
    })
    try {
      const publish = await invoke(TOKEN, 'call_tool', {
        name: 'flows.update', input: { id, enabled: true, bots: [allowed], description: 'token=hidden-value ' + 'a'.repeat(900) + 'END' },
      })
      expect(publish.text).toContain('declined')
      expect(questions).toHaveLength(1)
      const preview = questions[0].mcpPreview
      expect(preview.action).toBe('flows.update')
      expect(preview.target).toContain(allowed)
      expect(JSON.parse(preview.parameters).description).toMatch(/END$/)
      expect(preview.parameters).not.toContain('hidden-value')
      expect(JSON.parse((await invoke(TOKEN, 'flows.get', { id })).text)).toMatchObject({ enabled: false, name: 'Revised', bots: [] })
    } finally {
      dashboard.close()
    }
  })

  it('serves status and flow summaries for granted bots without connection details or shared flows', async () => {
    const { token } = await pair()
    const expected = { id: allowed, name: 'Permitted', enabled: false, status: 'offline' }
    const list = await invoke(token, 'bots__list')
    expect(JSON.parse(list.text)).toEqual([expected])
    const own = await invoke(token, 'call_tool', { name: 'bots.get', input: { id: allowed } })
    expect(JSON.parse(own.text)).toEqual(expected)
    const flows = await invoke(token, 'flows__list')
    expect(JSON.parse(flows.text)).toMatchObject([{ name: 'Mine', bots: [allowed] }])
    expect(flows.text).not.toContain('Private notes')
    expect((await invoke(token, 'bots.get', { id: other })).error).toBe(true)
    expect((await invoke(token, 'bots__get', { id: allowed, extra: 'rejected' })).error).toBe(true)
    expect((await post(token, 'tools/list', {}, { origin: app.base })).status).not.toBe(200)
    expect((await post(token, 'tools/list', {}, { 'x-forwarded-for': '127.0.0.1' })).status).not.toBe(200)
  })

  it('applies the same scope to list, search, direct and nested calls', async () => {
    const { token } = await pair()
    const names = (await rpc(token, 'tools/list')).tools.map((tool: any) => tool.name)
    expect(names.sort()).toEqual(['bots__get', 'bots__list', 'call_tool', 'flows__list', 'search_tools'])
    const search = await invoke(token, 'call_tool', { name: 'search_tools' })
    expect(JSON.parse(search.text).tools.map((tool: any) => tool.name)).toEqual(['bots__get', 'bots__list', 'flows__list'])
    for (const name of ['bots.stop', 'bots__start', 'system.info', 'providers.list', 'kb.search', 'pairing.revoke']) {
      expect((await invoke(token, name, { id: allowed })).error).toBe(true)
      expect((await invoke(token, 'call_tool', { name: 'call_tool', input: { name, input: { id: allowed } } })).error).toBe(true)
    }
    const empty = await pair(true, [])
    expect((await invoke(empty.token, 'bots.list')).error).toBe(true)
    expect((await invoke(empty.token, 'bots.start', { id: allowed })).error).toBe(true)
  })

  it('honors disabled tools but does not inherit Fairy confirmation prompts for low-risk reads', async () => {
    const { token } = await pair()
    await app.call('fairy.policy.set', { policies: { 'bots.list': 'off', 'bots.get': 'confirm' } })
    try {
      expect((await rpc(token, 'tools/list')).tools.map((tool: any) => tool.name)).not.toContain('bots__list')
      expect((await invoke(token, 'search_tools')).text).not.toContain('bots__list')
      expect((await invoke(token, 'bots.list')).error).toBe(true)
      expect((await invoke(token, 'bots.get', { id: allowed })).error).toBe(false)
      expect((await invoke(token, 'call_tool', { name: 'bots.get', input: { id: allowed } })).error).toBe(false)
    } finally {
      await app.call('fairy.policy.set', { policies: { 'bots.list': null, 'bots.get': null } })
    }
  })

  it('requires a fresh approval for every control action and audits the outcome without credentials', async () => {
    const { id, token } = await pair(true)
    expect((await invoke(token, 'bots__start', { id: allowed })).error).toBe(true)
    const questions: { question: string; mcpDevice: unknown }[] = []
    const dashboard = await app.connect((_action, input) => {
      questions.push(input)
      return { choice: questions.length === 1 ? 1 : 0 }
    })
    try {
      expect((await invoke(token, 'bots.start', { id: other })).error).toBe(true)
      expect(questions).toHaveLength(0)
      expect((await invoke(token, 'bots.start', { id: allowed })).error).toBe(true)
      expect((await app.call('bots.get', { id: allowed })).enabled).toBe(false)
      const started = await invoke(token, 'call_tool', { name: 'bots__start', input: { id: allowed } })
      expect(started.error).toBe(false)
      expect(Object.keys(JSON.parse(started.text)).sort()).toEqual(['id', 'status'])
      expect((await app.call('bots.get', { id: allowed })).enabled).toBe(true)
      expect((await invoke(token, 'bots.stop', { id: allowed })).error).toBe(false)
      expect((await app.call('bots.get', { id: allowed })).enabled).toBe(false)
      expect(questions).toHaveLength(3)
      for (const value of ['Local PC', 'Test client', 'bots.start', allowed]) expect(questions[0].question).toContain(value)
      expect(questions[0].mcpDevice).toEqual({ client: 'Test client', device: 'Local PC', action: 'bots.start', botId: allowed })
      const audit = (await app.ctx.storage.tail<any>('console/mcp-audit', 20)).filter(entry => entry.deviceId === id)
      expect(audit).toContainEqual(expect.objectContaining({ action: 'bots.start', botId: allowed, outcome: 'denied' }))
      expect(audit).toContainEqual(expect.objectContaining({ action: 'bots.stop', botId: allowed, outcome: 'succeeded' }))
      expect(JSON.stringify(audit)).not.toContain(token)
    } finally {
      dashboard.close()
    }
  })

  it('checks revocation again after approval, without invalidating other credentials', async () => {
    const { id, token } = await pair(true)
    const second = await pair()
    const dashboard = await app.connect(async () => {
      await app.call('pairing.revoke', { id })
      return { choice: 0 }
    })
    try {
      expect((await invoke(token, 'bots.start', { id: allowed })).text).toMatch(/no longer valid/)
      expect((await app.call('bots.get', { id: allowed })).enabled).toBe(false)
      expect((await post(token, 'tools/list')).status).toBe(401)
      expect((await invoke(second.token, 'bots.list')).error).toBe(false)
      expect((await invoke(TOKEN, 'bots.list')).text).toContain(other)
    } finally {
      dashboard.close()
    }
  })

  it('keeps the bot stopped when the tool is disabled while approval is pending', async () => {
    const { token } = await pair(true)
    const dashboard = await app.connect(async () => {
      await app.call('fairy.policy.set', { policies: { 'bots.start': 'off' } })
      return { choice: 0 }
    })
    try {
      expect((await invoke(token, 'bots.start', { id: allowed })).text).toContain('no longer available')
      expect((await app.call('bots.get', { id: allowed })).enabled).toBe(false)
    } finally {
      dashboard.close()
      await app.call('fairy.policy.set', { policies: { 'bots.start': null } })
    }
  })

  it('does not accept a decision after the dashboard request times out', async () => {
    const { token } = await pair(true)
    let expired = false
    const dashboard = await app.connect(() => {
      // Fire only the approval deadline, without advancing socket or device expiry timers.
      const index = timers.mock.calls.findIndex(([, delay]) => delay === 15 * 60_000)
      if (index >= 0) {
        expired = true
        clearTimeout(timers.mock.results[index].value)
        timers.mock.calls[index][0]()
      }
      return { choice: 0 }
    })
    const timers = vi.spyOn(globalThis, 'setTimeout')
    try {
      expect((await invoke(token, 'bots.start', { id: allowed })).error).toBe(true)
      expect(expired).toBe(true)
      expect((await app.call('bots.get', { id: allowed })).enabled).toBe(false)
    } finally {
      timers.mockRestore()
      dashboard.close()
    }
  })

  it('denies a pending control when the approval tab closes', async () => {
    const { token } = await pair(true)
    let asked = false
    const dashboard = await app.connect(() => {
      asked = true
      dashboard.close()
    })
    try {
      expect((await invoke(token, 'bots.start', { id: allowed })).text).toContain('no dashboard is open')
      expect(asked).toBe(true)
      expect((await app.call('bots.get', { id: allowed })).enabled).toBe(false)
      expect((await invoke(token, 'bots.list')).error).toBe(false)
    } finally {
      dashboard.close()
    }
  })
})
