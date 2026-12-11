import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))

export interface WorkspacePackage {
  /** Absolute directory path of the package. */
  dir: string
  /** Path relative to repo root using forward slashes, e.g. `packages/adapters/qq`. */
  relDir: string
  /** Package name from package.json. */
  name: string
  /** Version from package.json. */
  version: string
  /** Whether `"private": true` is set. */
  private: boolean
  /** Parsed package.json. */
  pkg: Record<string, any>
}

/** Discovers all workspace packages under `packages/<group>/<pkg>`. */
export function listWorkspacePackages(root = REPO_ROOT): WorkspacePackage[] {
  const base = join(root, 'packages')
  const found: WorkspacePackage[] = []
  for (const group of readdirSync(base, { withFileTypes: true })) {
    if (!group.isDirectory()) continue
    const groupDir = join(base, group.name)
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(groupDir, entry.name)
      const manifest = join(dir, 'package.json')
      if (!existsSync(manifest)) continue
      const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as Record<string, any>
      if (!pkg.name) continue
      found.push({
        dir,
        relDir: relative(root, dir).replace(/\\/g, '/'),
        name: String(pkg.name),
        version: String(pkg.version ?? '0.0.0'),
        private: !!pkg.private,
        pkg,
      })
    }
  }
  return found.sort((a, b) => a.relDir.localeCompare(b.relDir))
}
