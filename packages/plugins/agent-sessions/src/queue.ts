import type { AgentQueueOptions } from './types'

interface QueueOptions extends Pick<AgentQueueOptions, 'maxQueue' | 'queueTimeoutMs'> {
  signal?: AbortSignal
  onQueued?: (position: number) => void
  /** Session maintenance must serialize with turns but does not consume a turn slot. */
  sessionOnly?: boolean
}

type Release = () => void

const abortError = () => new DOMException('The queued turn was cancelled', 'AbortError')
const timeoutError = (message: string) => Object.assign(new Error(message), { code: 'queue_timeout' })

function wait(waiters: Release[], timeoutMs: number, message: string, signal?: AbortSignal, onQueued?: QueueOptions['onQueued']) {
  return new Promise<void>((resolve, reject) => {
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
    const timer = setTimeout(() => remove(timeoutError(message)), timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    waiters.push(run)
    try {
      onQueued?.(waiters.length)
    } catch (error) {
      remove(error)
    }
  })
}

export class SessionQueue {
  // An entry exists only while the key is held. Its array contains waiters, excluding the holder.
  private readonly pending = new Map<string, Release[]>()
  private readonly globalWaiters: Release[] = []
  private running = 0

  constructor(private readonly maxConcurrent = 0) {}

  isBusy(key: string) {
    return this.pending.has(key)
  }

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

  private releaseKey(key: string) {
    const next = this.pending.get(key)?.shift()
    if (next) next()
    else this.pending.delete(key)
  }

  /** Streaming callers hold both slots across yields and release them in their generator's finally. */
  async acquire(key: string, opts: QueueOptions = {}): Promise<Release> {
    const { maxQueue = 5, queueTimeoutMs = 120_000, signal, onQueued } = opts
    if (signal?.aborted) throw abortError()
    const deadline = Date.now() + queueTimeoutMs
    const waiters = this.pending.get(key)
    if (!waiters) {
      this.pending.set(key, [])
    } else {
      if (waiters.length >= maxQueue) {
        throw Object.assign(new Error('This session’s queue is full'), { code: 'queue_full' })
      }
      await wait(waiters, queueTimeoutMs, 'Timed out waiting for this session', signal, onQueued)
    }

    const limited = this.maxConcurrent > 0 && !opts.sessionOnly
    if (limited) {
      try {
        if (signal?.aborted) throw abortError()
        if (this.running < this.maxConcurrent) {
          this.running++
        } else {
          const remaining = deadline - Date.now()
          const message = 'Timed out waiting for an available turn slot'
          if (remaining <= 0) throw timeoutError(message)
          await wait(this.globalWaiters, remaining, message, signal, waiters ? undefined : onQueued)
        }
      } catch (error) {
        this.releaseKey(key)
        throw error
      }
    }

    let released = false
    return () => {
      if (released) return
      released = true
      if (limited) {
        // Transfer the slot directly so a new arrival cannot overtake the oldest waiter.
        const next = this.globalWaiters.shift()
        if (next) next()
        else this.running--
      }
      this.releaseKey(key)
    }
  }
}
