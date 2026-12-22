import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type Context, MushinError, z } from '@mushinjs/core'

// Only expose direct children of the app's skills/ folder, never arbitrary paths or links.
export const skillName = z.string().min(1).max(255).regex(/^[^.\\/:\p{Cc}][^\\/:\p{Cc}]*$/u)

async function skillFile(root: string, name: string) {
  if (!skillName.safeParse(name).success) return
  const dir = join(root, name)
  if (!(await lstat(dir).catch(() => null))?.isDirectory()) return
  const file = join(dir, 'SKILL.md')
  const stat = await lstat(file).catch(() => null)
  if (stat?.isFile() && stat.nlink === 1) return file
}

export async function appSkills(baseDir: string) {
  const root = join(baseDir, 'skills')
  if (!(await lstat(root).catch(() => null))?.isDirectory()) return []
  const names: string[] = []
  for (const name of (await readdir(root)).sort()) {
    if (await skillFile(root, name)) names.push(name)
  }
  return names
}

async function readSkill(baseDir: string, name: string) {
  const root = join(baseDir, 'skills')
  if ((await lstat(root).catch(() => null))?.isDirectory()) {
    const file = await skillFile(root, name)
    if (file) {
      const text = await readFile(file, 'utf8').catch(() => null)
      if (text !== null) return text
    }
  }
  throw new MushinError('not_found', 'Skill unavailable. Check skills.list for a valid name.')
}

/** This manifest only sets initial selections in the review form. Grants always use explicit names. */
export async function reviewSkills(baseDir: string) {
  const names = await appSkills(baseDir)
  const path = join(baseDir, 'skills', '.mushin-official.json')
  const manifest = names.length && (await lstat(path).catch(() => null))?.isFile()
    ? await readFile(path, 'utf8').then(text => JSON.parse(text)).catch(() => null)
    : null
  return Promise.all(names.map(async name => {
    const hash = manifest?.[name]
    const official = typeof hash === 'string' && createHash('sha256').update(await readSkill(baseDir, name)).digest('hex') === hash
    return { name, official }
  }))
}

export function* skillActions(home: Context) {
  yield home.actions.define({
    name: 'skills.list', risk: 'read',
    description: 'List available development guides from this app’s skills/ directory. Read a guide with skills.get.',
    input: z.strictObject({}),
    handler: () => appSkills(home.baseDir),
  })
  yield home.actions.define({
    name: 'skills.get', risk: 'read',
    description: 'Read one complete SKILL.md by directory name. Use mushin-flows for flow drafts or mushin-plugin-dev for plugins. You can work offline after reading it.',
    input: z.strictObject({ name: skillName }),
    handler: ({ name }) => readSkill(home.baseDir, name),
  })
}
