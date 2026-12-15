import { mkdir, open, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export function errorCode(error: unknown) {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined
}

function windowsContention(error: unknown) {
  return process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(String(errorCode(error)))
}

async function abandoned(path: string) {
  // A successor can replace the path between reads. Inspect one inode throughout.
  const fh = await open(path, 'r')
  try {
    const info = await fh.stat()
    let owner: unknown
    try {
      owner = JSON.parse(await fh.readFile('utf8'))
    } catch (error) {
      // The creator may still be between open('wx') and writing the owner.
      if (!(error instanceof SyntaxError)) throw error
    }
    if (owner && typeof owner === 'object' && 'pid' in owner && typeof owner.pid === 'number'
      && Number.isSafeInteger(owner.pid) && owner.pid > 0) {
      try {
        process.kill(owner.pid, 0)
        return false
      } catch (error) {
        // EPERM also means there is a live owner. Never steal a slow refresh.
        return errorCode(error) === 'ESRCH'
      }
    }
    return Date.now() - info.mtimeMs > 10_000
  } finally {
    await fh.close()
  }
}

/** A failed cleanup must not replace the result of a completed token rotation. */
async function release(path: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await unlink(path)
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || !windowsContention(error) || attempt >= 5) return
      await sleep(10 * 2 ** attempt)
    }
  }
}

export async function withFileLock<T>(lockPath: string, work: () => Promise<T>, timeoutMs = 30_000): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + timeoutMs
  for (let delay = 10; ; delay = Math.min(delay * 2, 200)) {
    let handle
    try {
      handle = await open(lockPath, 'wx', 0o600)
    } catch (error) {
      const exists = errorCode(error) === 'EEXIST'
      if (!exists && !windowsContention(error)) throw error
      if (Date.now() >= deadline) throw new Error('Timed out waiting for the ChatGPT session lock')
      try {
        if (exists && await abandoned(lockPath)) {
          // Recheck under a second exclusive lock so two contenders cannot unlink
          // a successor. This guard must itself be recoverable after a crash.
          await withFileLock(lockPath + '.reap', async () => {
            if (await abandoned(lockPath)) await unlink(lockPath)
          }, deadline - Date.now())
        }
      } catch (cause) {
        if (errorCode(cause) !== 'ENOENT' && !windowsContention(cause)) throw cause
      }
      await sleep(delay)
      continue
    }
    try {
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, timestamp: Date.now() }))
        await handle.sync()
      } finally {
        await handle.close()
      }
      return await work()
    } finally {
      await release(lockPath)
    }
  }
}
