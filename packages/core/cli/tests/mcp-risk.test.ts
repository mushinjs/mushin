import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from '@mushinjs/core'
import { mcpPreview, needsMcpApproval } from '../../../plugins/console/src/mcp-risk'
import { startInstance, TOKEN, type TestInstance, waitFor } from './helpers/instance'

let app: TestInstance
let bot: string
beforeAll(async () => {
  app = await startInstance()
  bot = (await app.call('bots.create', {
    name: 'Offline', enabled: false, adapter: { type: 'onebot', config: {} },
  })).id
})
afterAll(async () => { await app?.stop() })

function asks(name: string, input: unknown = {}) {
  const action = app.ctx.actions.get(name)
  if (!action) throw new Error('Expected action ' + name)
  return needsMcpApproval(app.ctx, action, input)
}

describe('MCP approval by effect', () => {
  it('allows ordinary reads, simulations and stopped drafts, but confirms live actions', () => {
    expect(asks('bots.list')).toBe(false)
    expect(asks('flows.get', { id: 'example' })).toBe(false)
    expect(asks('bots.commands.run', { bot, command: '/help' })).toBe(false)
    expect(asks('bots.commands.run', { bot, command: '/help', target: 'master' })).toBe(true)
    expect(asks('bots.create', { enabled: false })).toBe(false)
    expect(asks('bots.create', { enabled: false, plugins: [{ package: 'code' }] })).toBe(true)
    expect(asks('bots.create')).toBe(true)
    for (const name of ['bots.send', 'bots.start', 'bots.stop', 'bots.delete', 'plugins.reload', 'bots.plugins.enable',
      'permissions.update', 'permissions.members.act', 'permissions.rules.create', 'providers.delete', 'flows.setTriggerOrder']) {
      expect(asks(name), name).toBe(true)
    }
  })

  it('checks both the current flow and the proposed patch, including first-time runner activation', async () => {
    const draft = { name: 'Scratch', enabled: false }
    expect(asks('flows.create', draft)).toBe(false)
    expect(asks('flows.create', { name: 'Unassigned' })).toBe(false)
    expect(asks('flows.create', { ...draft, bots: [bot] })).toBe(true)
    const { id } = await app.call('flows.create', { ...draft, bots: [bot] })
    expect(asks('flows.create', { ...draft, bots: [bot] })).toBe(false)
    expect(asks('flows.create', { name: 'Live', bots: [bot] })).toBe(true)
    expect(asks('flows.update', { id, nodes: [] })).toBe(false)
    expect(asks('flows.update', { id, enabled: true })).toBe(true)
    await app.call('flows.update', { id, enabled: true })
    expect(asks('flows.update', { id, nodes: [] })).toBe(true)
    expect(asks('flows.update', { id, bots: [], enabled: false })).toBe(true)
    const preview = mcpPreview(app.ctx, 'flows.update', { id, bots: ['other'] })
    expect(preview.target).toContain(bot)
    expect(preview.target).toContain('other')
  })

  it('permits edits in an inactive plugin but asks before enabling or changing loaded code', async () => {
    await app.call('plugins.enable', { package: '@mushinjs/plugin-terminal' })
    await waitFor(() => app.ctx.actions.has('files.write'))
    const plugin = { name: 'trial', enable: false }
    expect(asks('plugins.new', plugin)).toBe(false)
    expect(asks('plugins.new', { name: plugin.name })).toBe(true)
    const created = await app.call('plugins.new', plugin)
    const edit = { path: 'plugins/trial/src/index.ts', old: 'a', new: 'b' }
    expect(asks('files.edit', edit)).toBe(false)
    expect(asks('files.write', { path: 'mushin.config.json', content: '{}' })).toBe(true)
    expect(asks('plugins.enable', { package: created.package })).toBe(true)
    // Simulate the enabled record without importing any code from the temporary folder.
    const entries = app.ctx.manager.entries
    const count = entries.length
    entries.push({ id: 'trial', package: created.package }, { id: 'missing', package: 'mushin-plugin-missing' })
    try {
      expect(asks('files.edit', edit)).toBe(true)
      await expect(app.call('plugins.new', { name: 'missing', enable: false })).rejects.toThrow(/already enabled/)
      expect(existsSync(join(app.baseDir, 'plugins', 'missing'))).toBe(false)
    } finally {
      entries.length = count
    }
  })

  it('lists local drafts over MCP without importing their code or exposing unverified settings', async () => {
    async function draft(kind: 'app' | 'bot') {
      const name = 'mushin-plugin-draft-' + kind
      const dir = join(app.baseDir, 'plugins', name)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name, type: 'module', mushin: { kind } }))
      await writeFile(join(dir, 'index.js'), `import { writeFileSync } from 'node:fs'
        writeFileSync(new URL('./imported', import.meta.url), '')
        export function apply() {}`)
      return { package: name, enabled: false, config: { code: 'private-draft-setting' } }
    }
    const local = await draft('app')
    const item = await draft('bot')
    const entries = app.ctx.bots.get(bot).plugins
    app.ctx.manager.entries.push({ ...local, id: 'draft' })
    entries.push(item)
    try {
      await app.ctx.manager.graph(true)
      const imported = (name: string) => existsSync(join(app.baseDir, 'plugins', name, 'imported'))
      for (const [name, input, entry] of [['plugins.list', {}, local], ['bots.plugins.list', { id: bot }, item]] as const) {
        const result = await app.ctx.actions.call(name, input, { kind: 'mcp' })
        expect(result).toContainEqual(expect.objectContaining({ package: entry.package, enabled: false, config: {} }))
        expect(imported(entry.package)).toBe(false)
        await app.call(name, input)
        expect(imported(entry.package)).toBe(true)
      }
    } finally {
      entries.pop()
      app.ctx.manager.entries.pop()
    }
  })

  it('keeps long targets and changes intact while redacting credentials from nested and inline values', async () => {
    await app.ctx.storage.secrets.set('LOCAL_SECRET', 'private-test-value')
    const path = 'plugins/task-name/' + 'folder/'.repeat(60) + 'src/index.ts'
    const old = 'a'.repeat(501) + 'tail'
    const input = {
      path, old, new: 'apiKey = "local-key"\nconst count = 2',
      nodes: [{ config: { password: 'secret-password', token: 'ordinary-token', headers: { authorization: 'admin-key' } } }],
      messages: [TOKEN, 'private-test-value', 'Bearer other-key', 'mcp_at_device', 'https://user:pass@localhost/', 'http://localhost?token=query-value',
        '-----BEGIN PRIVATE KEY-----\nfake-pem-data\n-----END PRIVATE KEY-----'],
    }
    const preview = mcpPreview(app.ctx, 'files.edit', input)
    expect(preview.target).toBe(path)
    expect(JSON.parse(preview.parameters).old).toBe(old)
    expect(preview.parameters).toContain('const count = 2')
    for (const value of [TOKEN, 'local-key', 'secret-password', 'ordinary-token', 'admin-key', 'private-test-value',
      'other-key', 'mcp_at_device', 'user:pass', 'query-value', 'fake-pem-data']) expect(preview.parameters).not.toContain(value)
    expect(input.new).toContain('local-key')
    expect(mcpPreview(app.ctx, 'bots.send', { id: bot, channel: { type: 'private', id: '42' } }).target).toContain('private:42')
  })

  it('honors custom action risk checks and nested secret fields', () => {
    const name = 'example.save'
    const dispose = app.ctx.actions.define({
      name, description: 'Example action', risk: 'write',
      input: z.object({ publish: z.boolean(), items: z.array(z.object({ code: z.string().meta({ 'x-secret': true }) })) }),
      risky: input => input.publish, handler: () => {},
    })
    try {
      const draft = { publish: false, items: [{ code: 'private-code' }] }
      expect(asks(name, draft)).toBe(false)
      expect(asks(name, { ...draft, publish: true })).toBe(true)
      expect(mcpPreview(app.ctx, name, draft).parameters).not.toContain('private-code')
    } finally {
      dispose()
    }
  })
})
