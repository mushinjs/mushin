// The notes of a GitHub release: collects the changes from every published package's CHANGELOG.md,
// each change once. Supports both `--from-log <publish.log> [fallbackVersion]` (for independent
// package versions) and `<version>` (when collecting a single version across packages).
//
// Usage:
//   tsx scripts/release-notes.ts --from-log publish.log [version]
//   tsx scripts/release-notes.ts <version>
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listWorkspacePackages, REPO_ROOT } from './workspace'

const KINDS = ['Major Changes', 'Minor Changes', 'Patch Changes'] as const

/** The entries of one version in one changelog, by kind, without the "Updated dependencies" lines. */
export function versionSection(changelog: string, version: string) {
  const lines = changelog.split(/\r?\n/)
  const start = lines.findIndex((line) => line.trim() === `## ${version}`)
  if (start < 0) return {}
  const entries: Partial<Record<typeof KINDS[number], string[]>> = {}
  let kind: typeof KINDS[number] | undefined
  let current: string[] | undefined
  for (const line of lines.slice(start + 1)) {
    if (/^## /.test(line)) break
    const heading = /^### (.+)$/.exec(line)?.[1]
    if (heading) {
      kind = KINDS.find((item) => item === heading.trim())
      current = undefined
      continue
    }
    if (!kind) continue
    if (/^- /.test(line)) {
      current = [line.replace(/^- (?:[0-9a-f]{7,}: )?/, '- ')]
      if (/^- Updated dependencies/.test(current[0]!)) {
        current = undefined
        continue
      }
      ;(entries[kind] ??= []).push('')
      entries[kind]!.splice(-1, 1, current.join('\n'))
    } else if (current && /^\s+\S/.test(line) && !/^\s+- @/.test(line)) {
      current.push(line)
      entries[kind]!.splice(-1, 1, current.join('\n'))
    }
  }
  return entries
}

/** Parses `New tag: <name>@<version>` lines emitted by changeset publish / publish.ts. */
export function parsePublishedTags(log: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const line of log.split(/\r?\n/)) {
    const match = /New tag:\s+((?:@[^/\s]+\/)?[^@\s]+)@(\S+)/.exec(line)
    if (match) map.set(match[1]!, match[2]!)
  }
  return map
}

export function releaseNotes(root: string, versionOrTags: string | Map<string, string>, fallbackVersion?: string) {
  const merged: Partial<Record<typeof KINDS[number], string[]>> = {}
  const packages = listWorkspacePackages(root).sort((a, b) => (a.name === '@mushinjs/cli' ? -1 : b.name === '@mushinjs/cli' ? 1 : a.name.localeCompare(b.name)))
  for (const pkg of packages) {
    const targetVersion = typeof versionOrTags === 'string' ? versionOrTags : versionOrTags.get(pkg.name)
    if (!targetVersion) continue
    const file = join(pkg.dir, 'CHANGELOG.md')
    if (!existsSync(file)) continue
    for (const [kind, items] of Object.entries(versionSection(readFileSync(file, 'utf8'), targetVersion))) {
      const list = (merged[kind as typeof KINDS[number]] ??= [])
      for (const item of items) if (!KINDS.some((other) => merged[other]?.includes(item))) list.push(item)
    }
  }
  for (const [index, kind] of KINDS.entries()) {
    merged[kind] = merged[kind]?.filter((item) => !KINDS.slice(0, index).some((bigger) => merged[bigger]?.includes(item)))
  }
  const parts = KINDS.filter((kind) => merged[kind]?.length).map((kind) => `### ${kind}\n\n${merged[kind]!.join('\n')}`)
  const label = typeof versionOrTags === 'string' ? versionOrTags : fallbackVersion ?? versionOrTags.get('@mushinjs/cli') ?? ''
  return parts.length ? parts.join('\n\n') + '\n' : `Mushin.js ${label}\n`
}

if (process.argv[1]?.endsWith('release-notes.ts')) {
  const args = process.argv.slice(2)
  if (args[0] === '--from-log' && args[1]) {
    const tags = parsePublishedTags(readFileSync(args[1], 'utf8'))
    process.stdout.write(releaseNotes(REPO_ROOT, tags.size ? tags : (args[2] ?? ''), args[2]))
  } else if (args[0]) {
    process.stdout.write(releaseNotes(REPO_ROOT, args[0]))
  } else {
    console.error('Usage: tsx scripts/release-notes.ts [--from-log <publish.log>] <version>')
    process.exit(1)
  }
}
