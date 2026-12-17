import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { MushinError } from '@mushinjs/core'

function invalidPath() {
  return new MushinError('invalid_input', 'Choose a separate directory for the agent workspace')
}

// Resolve existing aliases even when the caller intends to create the last few directories later.
function canonical(path: string, protectedRoot = false): string {
  try {
    return realpathSync.native(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // Restricted processes can use a private temp directory without access to the home directory itself.
    if (protectedRoot && (code === 'EACCES' || code === 'EPERM')) return path
    const parent = dirname(path)
    if (code !== 'ENOENT' || path === parent) throw invalidPath()
    return join(canonical(parent, protectedRoot), basename(path))
  }
}

function contains(parent: string, child: string) {
  const suffix = relative(parent, child)
  return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep)
}

export function assertSafeWorkspacePath(targetPath: string, forbiddenRoots: string[]): void {
  if (!targetPath.trim() || targetPath.includes('\0') || targetPath.split(/[\\/]/).includes('..')) throw invalidPath()
  const target = resolve(targetPath)
  const actual = canonical(target)
  if (dirname(target) === target || dirname(actual) === actual) throw invalidPath()
  for (const root of [homedir(), ...forbiddenRoots]) {
    if (contains(target, resolve(root)) || contains(actual, canonical(resolve(root), true))) throw invalidPath()
  }
}

export async function resolveIsolatedWorkspace(baseRoot: string, scopeId: string, forbiddenRoots: string[] = []) {
  if (!baseRoot.trim() || !scopeId.trim() || scopeId.split(/[\\/]/).includes('..') || isAbsolute(scopeId)) {
    throw invalidPath()
  }
  // Include the original spelling in the hash, including case on case-insensitive filesystems.
  const slug = scopeId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)
  const suffix = createHash('sha256').update(scopeId).digest('hex').slice(0, 16)
  const name = slug + '-' + suffix
  const root = resolve(baseRoot)
  const target = join(root, name)
  assertSafeWorkspacePath(target, forbiddenRoots)
  await mkdir(target, { recursive: true })
  // A pre-existing link or junction must not redirect a scope to a sibling or outside the root.
  if (relative(join(await realpath(root), name), await realpath(target))) throw invalidPath()
  return target
}
