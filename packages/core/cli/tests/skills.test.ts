import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { installSkills, SKILLS_SOURCE, SKILLS_TARGET } from '../src/skills'
import { startInstance } from './helpers/instance'

const temps: string[] = []

async function tempApp() {
  const app = await mkdtemp(join(tmpdir(), 'mushin-skills-'))
  temps.push(app)
  return app
}

async function writeGuide(app: string, name: string, text: string) {
  const folder = join(app, 'skills', name)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'SKILL.md'), text)
}

afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('official skills', () => {
  it('ships four skills, each with a name and a description', async () => {
    const names = (await readdir(SKILLS_SOURCE)).sort()
    expect(names).toEqual(['mushin-flows', 'mushin-operations', 'mushin-plugin-dev', 'mushin-troubleshoot'])
    for (const name of names) {
      // Git on Windows may check the files out with CRLF line ends.
      const text = (await readFile(join(SKILLS_SOURCE, name, 'SKILL.md'), 'utf8')).replace(/\r\n/g, '\n')
      const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? ''
      expect(front).toContain(`name: ${name}`)
      expect(front).toMatch(/description: .{40,}/)
    }
  })

  it('fills the app root without any client folders and keeps edits on refresh', async () => {
    const app = await tempApp()
    expect((await installSkills(app)).added).toHaveLength(4)
    expect(await readdir(app)).toEqual(['skills'])
    expect(await installSkills(app)).toEqual({ added: [], updated: [], kept: [] })

    const file = join(app, SKILLS_TARGET, 'mushin-flows', 'SKILL.md')
    await writeFile(file, 'edited')
    for (const update of [false, true]) {
      expect(await installSkills(app, { update })).toEqual({ added: [], updated: [], kept: ['mushin-flows'] })
      expect(await readFile(file, 'utf8')).toBe('edited')
    }
  })

  it('updates only a known previous copy and keeps custom skills, conflicts and legacy folders', async () => {
    const app = await tempApp()
    const old = 'previous official guide'
    await writeGuide(app, 'mushin-flows', old)
    await writeGuide(app, 'mushin-plugin-dev', 'user version')
    await writeGuide(app, 'my-rules', 'original')
    for (const folder of ['.claude', '.agents']) await writeGuide(join(app, folder), 'mushin-flows', 'legacy')
    const manifest = join(app, 'skills/.mushin-official.json')
    await writeFile(manifest, JSON.stringify({ 'mushin-flows': createHash('sha256').update(old).digest('hex') }))
    expect(await installSkills(app)).toEqual({
      added: ['mushin-operations', 'mushin-troubleshoot'], updated: [], kept: ['mushin-plugin-dev'],
    })
    const file = join(app, 'skills/mushin-flows/SKILL.md')
    expect(await readFile(file, 'utf8')).toBe(old)
    expect(await installSkills(app, { update: true })).toEqual({
      added: [], updated: ['mushin-flows'], kept: ['mushin-plugin-dev'],
    })
    expect(await readFile(file, 'utf8')).toBe(await readFile(join(SKILLS_SOURCE, 'mushin-flows/SKILL.md'), 'utf8'))
    expect((await installSkills(app, { update: true })).kept).toEqual(['mushin-plugin-dev'])
    expect(await readFile(join(app, 'skills/mushin-plugin-dev/SKILL.md'), 'utf8')).toBe('user version')
    expect(await readFile(join(app, 'skills/my-rules/SKILL.md'), 'utf8')).toBe('original')
    for (const folder of ['.claude', '.agents']) {
      expect(await readFile(join(app, folder, 'skills/mushin-flows/SKILL.md'), 'utf8')).toBe('legacy')
    }
  })

  it('never installs through a linked skills directory or a linked skill folder', async () => {
    const app = await tempApp()
    const outside = await tempApp()
    await symlink(outside, join(app, 'skills'), 'junction')
    await expect(installSkills(app)).rejects.toThrow('regular directory')
    const second = await tempApp()
    await mkdir(join(second, 'skills'))
    await symlink(outside, join(second, 'skills/mushin-flows'), 'junction')
    expect((await installSkills(second, { update: true })).kept).toEqual(['mushin-flows'])
    expect(await readdir(outside)).toEqual([])
    await link(join(second, 'skills/mushin-plugin-dev/SKILL.md'), join(outside, 'linked'))
    expect((await installSkills(second, { update: true })).kept).toEqual(['mushin-flows', 'mushin-plugin-dev'])
  })

  it('runs the CLI offline with no agent files and scaffolds an inactive plugin', async () => {
    const app = await tempApp()
    const bin = fileURLToPath(new URL('../bin/mushin.js', import.meta.url))
    const run = (...args: string[]) => promisify(execFile)(process.execPath, [bin, ...args], { cwd: app, windowsHide: true })
    await run('skills')
    const pluginGuide = await readFile(join(app, 'skills/mushin-plugin-dev/SKILL.md'), 'utf8')
    expect(pluginGuide).toContain('mushin new plugin weather --no-enable')
    await run('new', 'plugin', 'weather', '--no-enable')
    expect((await readdir(app)).sort()).toEqual(['plugins', 'skills'])
    expect(await readFile(join(app, 'plugins/weather/src/index.ts'), 'utf8')).toContain('weather.hello')
    await writeGuide(app, 'mushin-flows', 'mine')
    const { stderr } = await run('skills')
    expect(stderr).toContain('Kept local files in skills/ (mushin-flows)')
    expect(await readFile(join(app, 'skills/mushin-flows/SKILL.md'), 'utf8')).toBe('mine')
  })

  it('saves the offline example through actions and tests it without a live bot', async () => {
    const guide = await readFile(join(SKILLS_SOURCE, 'mushin-flows/SKILL.md'), 'utf8')
    const draft = JSON.parse(guide.split('```json')[1].split('```')[0])
    expect(draft).toMatchObject({ enabled: false, bots: [] })
    const app = await startInstance()
    try {
      const flow = await app.call('flows.create', draft)
      expect(flow.issues).toEqual([])
      expect(await app.call('flows.get', { id: flow.id })).toMatchObject({ enabled: false, bots: [] })
      expect((await app.call('flows.test', { id: flow.id, text: 'ping' })).trace.replies).toEqual(['pong'])
    } finally {
      await app.stop()
    }
  })
})
