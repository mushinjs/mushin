import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { MushinError } from '@mushinjs/core'

async function isFile(path: string) {
  return (await stat(path).catch(() => undefined))?.isFile()
}

export async function resolveAgyBinary(configuredPath?: string): Promise<string> {
  if (configuredPath?.trim()) {
    const path = resolve(configuredPath.trim())
    if (await isFile(path)) return path
    throw new MushinError('not_found', 'The configured agy path does not exist or is not a file: ' + path)
  }

  const windows = process.platform === 'win32'
  const names = windows ? ['agy.exe', 'agy.com'] : ['agy']
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1')
    if (!dir) continue
    for (const name of names) {
      const path = resolve(dir, name)
      if (await isFile(path)) return path
    }
  }
  const local = join(homedir(), '.local', 'bin')
  const fallback = windows ? [join(local, 'agy.exe')] : [join(local, 'agy'), '/usr/local/bin/agy', '/opt/homebrew/bin/agy']
  for (const path of fallback) {
    if (await isFile(path)) return path
  }
  throw new MushinError('not_found', 'Antigravity CLI (agy) was not found. Install it or set binaryPath in plugin settings.')
}
