import type { AgentQueueOptions } from './types'

interface QueueOptions extends Pick<AgentQueueOptions, 'maxQueue' | 'queueTimeoutMs'> {
  signal?: AbortSignal
  onQueued?: (position: number) => void
}

type Release = () => void

export class SessionQueue {
  // An entry exists only while the key is held. Its array contains waiters, excluding the holder.
  private readonly pending = new Map<string, (() => void)[]>()

  async enqueue<T>(queueKey: string, task: (signal: AbortSignal) => Promise<T>, opts: QueueOptions = {}): Promise<T> {
    const release = await this.acquire(queueKey, opts)
    try {
      const signal = opts.signal ?? new AbortController().signal
      signal.throwIfAborted()
      return await task(signal)
    } finally {
      release()
    }
  }

  /** Streaming callers hold the same slot across yields and release it in their generator's finally. */
  async acquire(key: string, opts: QueueOptions = {}): Promise<Release> {
    const { maxQueue = 5, queueTimeoutMs = 120_000, signal, onQueued } = opts
    const abortError = () => new DOMException('The queued turn was cancelled', 'AbortError')
    if (signal?.aborted) throw abortError()

    const waiters = this.pending.get(key)
    if (!waiters) {
      this.pending.set(key, [])
    } else {
      if (waiters.length >= maxQueue) {
        throw Object.assign(new Error('This session’s queue is full'), { code: 'queue_full' })
      }
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
        }
        const run = () => {
          cleanup()
          resolve()
        }
        const remove = (error: unknown) => {
          const index = waiters.indexOf(run)
          if (index < 0) return
          waiters.splice(index, 1)
          cleanup()
          reject(error)
        }
        const abort = () => remove(abortError())
        const timer = setTimeout(() => {
          remove(Object.assign(new Error('Timed out waiting for this session'), { code: 'queue_timeout' }))
        }, queueTimeoutMs)
        signal?.addEventListener('abort', abort, { once: true })
        waiters.push(run)
        try {
          onQueued?.(waiters.length)
        } catch (error) {
          remove(error)
        }
      })
    }

    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.pending.get(key)?.shift()
      if (next) next()
      else this.pending.delete(key)
    }
  }
}
