import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  appFiles, compareVersions, createApp, dependencyRange, detectPackageManager, type Packument, packageName,
  registryUrl, resolveVersion, resolveVersions,
} from '../src'

const temps: string[] = []

afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('create-mushin', () => {
  it('writes the app folder with only the minimal core and dashboard/market plugins', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'create-mushin-'))
    temps.push(parent)
    const { dir, files } = await createApp(join(parent, 'My Bot'), {
      version: '1.0.0',
      plugins: { '@mushinjs/plugin-storage': '1.0.1', '@mushinjs/plugin-console': '1.0.2', '@mushinjs/plugin-market': '1.0.0' },
    })
    expect(files.sort()).toEqual(['.gitignore', '.mcp.json', 'package.json', 'plugins/.gitkeep', 'skills/.gitkeep', 'tsconfig.json'])
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    expect(pkg).toMatchObject({
      name: 'my-bot',
      private: true,
      scripts: { start: 'mushin start', upgrade: 'mushin upgrade' },
      dependencies: {
        '@mushinjs/cli': '^1.0.0',
        '@mushinjs/core': '^1.0.0',
        '@mushinjs/plugin-storage': '^1.0.1',
        '@mushinjs/plugin-console': '^1.0.2',
        '@mushinjs/plugin-market': '^1.0.0',
      },
    })
    const ignore = await readFile(join(dir, '.gitignore'), 'utf8')
    for (const line of ['.env', 'data/', 'cache/', 'logs/', 'node_modules/']) expect(ignore.split('\n')).toContain(line)
    expect((await readdir(dir)).sort()).toEqual(['.gitignore', '.mcp.json', 'package.json', 'plugins', 'skills', 'tsconfig.json'])
  })

  it('tells pnpm which install scripts to run', () => {
    expect(appFiles('x', '1.0.0', 'npm')['pnpm-workspace.yaml']).toBeUndefined()
    expect(appFiles('x', '1.0.0', 'pnpm')['pnpm-workspace.yaml']).toContain('ssh2: false')
  })

  it('refuses a folder that is not empty', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'create-mushin-'))
    temps.push(dir)
    await writeFile(join(dir, 'keep.txt'), 'mine')
    await expect(createApp(dir)).rejects.toThrow(/not empty/)
    await mkdir(join(dir, 'empty'))
    await expect(createApp(join(dir, 'empty'))).resolves.toBeTruthy()
  })

  it('writes caret ranges for releases', () => {
    expect(dependencyRange('1.0.1')).toBe('^1.0.1')
    expect(dependencyRange('^1.0.0')).toBe('^1.0.0')
  })

  it('names the package after the folder and installs with the package manager that ran it', () => {
    expect(packageName('/tmp/My Cool Bot!')).toBe('my-cool-bot')
    expect(packageName('/tmp/机器人')).toBe('mushin-app')
    expect(detectPackageManager('pnpm/11.23.0 npm/? node/v22.13.0 linux x64')).toBe('pnpm')
    expect(detectPackageManager('npm/10.9.0 node/v22.13.0 linux x64 workspaces/false')).toBe('npm')
    expect(detectPackageManager('')).toBe('npm')
  })

  describe('the versions it writes', () => {
    const registry = (docs: Record<string, Packument>) => async (name: string) => docs[name] ?? { tags: {}, versions: [] }

    it('resolves latest core and independent plugin versions from the registry', async () => {
      const result = await resolveVersions({
        version: '1.0.0',
        packument: registry({
          '@mushinjs/cli': { tags: { latest: '1.2.0' }, versions: ['1.0.0', '1.2.0'] },
          '@mushinjs/core': { tags: { latest: '1.2.0' }, versions: ['1.0.0', '1.2.0'] },
          '@mushinjs/plugin-storage': { tags: { latest: '1.0.3' }, versions: ['1.0.0', '1.0.3'] },
          '@mushinjs/plugin-console': { tags: { latest: '1.1.0' }, versions: ['1.0.0', '1.1.0'] },
          '@mushinjs/plugin-market': { tags: { latest: '1.0.1' }, versions: ['1.0.0', '1.0.1'] },
        }),
      })
      expect(result).toEqual({
        version: '1.2.0',
        plugins: {
          '@mushinjs/plugin-storage': '1.0.3',
          '@mushinjs/plugin-console': '1.1.0',
          '@mushinjs/plugin-market': '1.0.1',
        },
      })
    })

    it('falls back to a common release when latest was only partly published', async () => {
      const result = await resolveVersion({
        version: '1.0.0',
        packument: registry({
          '@mushinjs/cli': { tags: { latest: '1.1.0' }, versions: ['1.0.0', '1.1.0'] },
          '@mushinjs/core': { tags: { latest: '1.0.0' }, versions: ['1.0.0'] },
        }),
      })
      expect(result.version).toBe('1.0.0')
      expect(result.warning).toMatch(/not fully published/)
    })

    it('keeps its own version when the registry cannot be reached', async () => {
      const result = await resolveVersion({ version: '1.0.0', packument: async () => { throw new Error('offline') } })
      expect(result).toMatchObject({ version: '1.0.0', warning: expect.stringMatching(/offline/) })
    })

    it('does not require every default plugin to share a new CLI version when offline', async () => {
      const result = await resolveVersions({ version: '0.4.1', packument: async () => { throw new Error('offline') } })
      const files = appFiles('offline', result.version, 'npm', result.plugins)
      expect(JSON.parse(files['package.json']).dependencies).toMatchObject({
        '@mushinjs/cli': '^0.4.1', '@mushinjs/core': '^0.4.1',
        '@mushinjs/plugin-storage': '^0.4.0', '@mushinjs/plugin-market': '^0.4.0',
      })
    })

    it('ignores historical 1.x releases when tags are stale or missing', async () => {
      const result = await resolveVersions({
        version: '0.4.2',
        packument: async (name) => ({
          tags: { latest: '1.1.0' },
          versions: name.endsWith('storage') ? ['1.0.0'] : ['0.3.0', '0.4.1', '1.1.0'],
        }),
      })
      expect(result.version).toBe('0.4.1')
      expect(result.plugins).toEqual({
        '@mushinjs/plugin-storage': '0.4.0',
        '@mushinjs/plugin-market': '0.4.1',
        '@mushinjs/plugin-console': '0.4.1',
      })
    })

    it('fails when nothing usable is published', async () => {
      await expect(resolveVersion({ version: '9.0.0', packument: registry({}) })).rejects.toThrow(/No published version/)
    })

    it('orders versions like semver and asks the registry the package manager uses', () => {
      const sorted = ['1.1.0', '1.0.0', '1.0.2', '0.3.0'].sort(compareVersions)
      expect(sorted).toEqual(['0.3.0', '1.0.0', '1.0.2', '1.1.0'])
      expect(registryUrl({ npm_config_registry: 'https://registry.npmmirror.com' })).toBe('https://registry.npmmirror.com/')
      expect(registryUrl({})).toBe('https://registry.npmjs.org/')
    })
  })
})
