import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJson, writeJsonAtomic, writeTextAtomic } from '@mushinjs/core'

/** The official skills, shipped in this package's `skills/` folder, one folder each with a `SKILL.md`. */
export const SKILLS_SOURCE = fileURLToPath(new URL('../skills', import.meta.url))

/** Official and custom skills share one folder in the app, independent of the client. */
export const SKILLS_TARGET = 'skills'
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

async function entry(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** Only create one directory at a time. A pre-existing link must never become a write target. */
async function ensureDirectory(path: string) {
  const stat = await entry(path)
  if (stat) return stat.isDirectory()
  await mkdir(path)
  return true
}

/**
 * Starts fill gaps. Explicit refreshes and upgrades can also update a skill whose content
 * still matches the last installed copy. Leave all other files and legacy directories alone.
 */
export async function installSkills(baseDir: string, options: { update?: boolean } = {}) {
  const root = join(baseDir, SKILLS_TARGET)
  if (!await ensureDirectory(root)) throw new Error(`Expected a regular directory at ${root}`)
  const manifest = join(root, '.mushin-official.json')
  const stat = await entry(manifest)
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error(`Expected a regular file at ${manifest}`)
  const installed = await readJson<Record<string, string>>(manifest) ?? {}
  const next = { ...installed }
  const added: string[] = []
  const updated: string[] = []
  const kept: string[] = []
  for (const name of (await readdir(SKILLS_SOURCE)).sort()) {
    const source = join(SKILLS_SOURCE, name, 'SKILL.md')
    if (!(await entry(source))?.isFile()) continue
    const dir = join(root, name)
    const target = join(dir, 'SKILL.md')
    if (!await ensureDirectory(dir)) {
      kept.push(name)
      continue
    }
    const file = await entry(target)
    const content = await readFile(source, 'utf8')
    if (!file) {
      await writeFile(target, content, { flag: 'wx' })
      added.push(name)
    } else {
      const current = file.isFile() && file.nlink === 1 ? await readFile(target, 'utf8') : undefined
      if (current !== content) {
        if (current === undefined || digest(current) !== installed[name]) {
          kept.push(name)
          continue
        }
        if (!options.update) continue
        await writeTextAtomic(target, content)
        updated.push(name)
      }
    }
    next[name] = digest(content)
  }
  if (JSON.stringify(next) !== JSON.stringify(installed)) await writeJsonAtomic(manifest, next)
  return { added, updated, kept }
}
