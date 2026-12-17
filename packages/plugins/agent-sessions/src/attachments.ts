import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MushinError } from '@mushinjs/core'
import type { AgentAttachment } from './types'

const extensions = new Map([
  ['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/gif', 'gif'], ['image/webp', 'webp'],
  ['image/svg+xml', 'svg'], ['audio/mpeg', 'mp3'], ['audio/wav', 'wav'], ['audio/ogg', 'ogg'],
  ['audio/mp4', 'm4a'], ['audio/webm', 'webm'], ['application/pdf', 'pdf'], ['text/plain', 'txt'],
  ['application/json', 'json'], ['application/zip', 'zip'],
])

function safeFilename(attachment: AgentAttachment, index: number) {
  const name = attachment.filename?.replace(/[<>:"/\\|?*\x00-\x1f]|\.\.+/g, '_')
    .slice(0, 80).trim().replace(/[. ]+$/, '')
  if (name && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) return name
  return 'attachment-' + index + '.' + (extensions.get(attachment.mimeType.toLowerCase()) ?? 'bin')
}

function decode(attachment: AgentAttachment) {
  const match = /^data:([^;,\s]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(attachment.dataUrl ?? '')
  if (match && match[1].toLowerCase() === attachment.mimeType.toLowerCase()) {
    // Buffer.from also accepts malformed and truncated base64. Check the full payload.
    const bytes = Buffer.from(match[2], 'base64')
    const encoded = bytes.toString('base64')
    if (match[2] === encoded || match[2] === encoded.replace(/=+$/, '')) return bytes
  }
  throw new MushinError('invalid_input', 'Provide a local file or a valid base64 data URL matching the attachment type')
}

async function removeDirectory(path: string) {
  await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
}

export class AttachmentStore {
  private readonly active = new Set<string>()

  constructor(readonly root: string) {}

  async stage(turnId: string, attachments: AgentAttachment[] = []) {
    if (!/^[A-Za-z0-9_-]+$/.test(turnId)) throw new MushinError('invalid_input', 'Invalid attachment turn ID')
    const dir = join(this.root, turnId)
    const staged: AgentAttachment[] = []
    let owned = false
    const cleanup = async () => {
      if (!owned) return
      owned = false
      try {
        await removeDirectory(dir)
      } finally {
        this.active.delete(turnId)
      }
    }

    try {
      const names = new Set<string>()
      for (const attachment of attachments) {
        if (attachment.path) {
          const file = await stat(attachment.path).catch(() => undefined)
          if (!file?.isFile()) throw new MushinError('invalid_input', 'The attachment must be a readable local file')
          staged.push({ ...attachment })
          continue
        }
        const bytes = decode(attachment)
        if (!owned) {
          await mkdir(this.root, { recursive: true })
          // Never take ownership of an existing directory or follow a link at the turn ID.
          await mkdir(dir, { mode: 0o700 })
          owned = true
          this.active.add(turnId)
        }
        const original = safeFilename(attachment, staged.length + 1)
        let filename = original
        for (let n = 2; names.has(filename.toLowerCase()); n++) filename = n + '-' + original
        names.add(filename.toLowerCase())
        const path = join(dir, filename)
        await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
        staged.push({ kind: attachment.kind, mimeType: attachment.mimeType, filename, path })
      }
      return { staged, cleanup }
    } catch (error) {
      await cleanup()
      throw error
    }
  }

  async sweepExpired(ttlMs = 30 * 60 * 1000): Promise<number> {
    const cutoff = Date.now() - ttlMs
    const entries = await readdir(this.root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    let removed = 0
    for (const entry of entries) {
      if (!entry.isDirectory() || this.active.has(entry.name)) continue
      const path = join(this.root, entry.name)
      const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
      if (info && info.mtimeMs < cutoff) {
        await removeDirectory(path)
        removed++
      }
    }
    return removed
  }
}
