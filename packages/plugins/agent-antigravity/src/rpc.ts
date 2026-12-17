import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

type Id = string | number
type Frame = Record<string, unknown>

export class JsonRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message)
    this.name = 'JsonRpcError'
  }
}

export interface TransportOptions {
  cwd: string
  env?: NodeJS.ProcessEnv
  requestTimeoutMs?: number
  onNotification?: (method: string, params: unknown) => void
  onRequest?: (id: Id, method: string, params: unknown) => Promise<unknown> | unknown
  onExit?: (error: Error) => void
  logger?: { warn: (message: string) => void }
}

function isFrame(value: unknown): value is Frame {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export class AcpStdioTransport {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly exited: Promise<void>
  private readonly pending = new Map<Id, (frame: Frame | Error) => void>()
  private nextId = 1
  private stderr = ''
  private failure?: Error
  private closing?: Promise<void>

  constructor(command: string, args: string[], private readonly options: TransportOptions) {
    const child = this.child = spawn(command, args, {
      cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    })
    const reportExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const detail = this.stderr.trim().split(/\r?\n/).slice(-20).join('\n')
      this.fail(new Error('Antigravity CLI exited (' + (signal ?? code) + ')' + (detail ? ': ' + detail : '')))
    }
    // Prefer close so the final stderr bytes are available. A descendant can
    // inherit the pipes and keep them open even after the ACP process exits.
    let drain: NodeJS.Timeout | undefined
    child.once('exit', (code, signal) => {
      drain = setTimeout(() => {
        reportExit(code, signal)
        child.stdout.destroy()
        child.stderr.destroy()
      }, 100)
    })
    this.exited = new Promise(resolve => child.once('close', (code, signal) => {
      clearTimeout(drain)
      reportExit(code, signal)
      resolve()
    }))
    const fail = (error: Error) => {
      this.fail(error)
      void this.close()
    }
    child.on('error', fail)
    child.stdin.on('error', fail)
    child.stderr.on('error', fail)
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-8192)
    })
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('error', fail)
    lines.on('line', line => this.receive(line))
  }

  get alive() {
    return !this.failure && !this.closing && this.child.exitCode === null && this.child.signalCode === null
  }

  private fail(error: Error) {
    if (this.failure) return
    this.failure = error
    for (const settle of this.pending.values()) settle(error)
    this.options.onExit?.(error)
  }

  private write(frame: Frame) {
    if (!this.alive) throw this.failure ?? new Error('Antigravity CLI connection is closed')
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  }

  notify(method: string, params: unknown) {
    this.write({ method, params })
  }

  async request(method: string, params: unknown, timeoutMs = this.options.requestTimeoutMs ?? 300_000): Promise<unknown> {
    const id = this.nextId++
    let timer: NodeJS.Timeout | undefined
    try {
      return await new Promise<unknown>((resolve, reject) => {
        this.pending.set(id, frame => {
          this.pending.delete(id)
          if (frame instanceof Error) return reject(frame)
          const error = frame.error
          if (isFrame(error) && typeof error.code === 'number' && typeof error.message === 'string') {
            reject(new JsonRpcError(error.code, error.message, error.data))
          } else if ('result' in frame && !('error' in frame)) {
            resolve(frame.result)
          } else {
            reject(new JsonRpcError(-32603, 'Invalid response for ' + method))
          }
        })
        if (timeoutMs > 0) {
          timer = setTimeout(() => reject(new Error('Antigravity timed out waiting for ' + method)), timeoutMs)
        }
        this.write({ id, method, params })
      })
    } finally {
      clearTimeout(timer)
      this.pending.delete(id)
    }
  }

  private receive(line: string) {
    if (!line.trim() || this.failure || this.closing) return
    let frame: unknown
    try {
      frame = JSON.parse(line)
    } catch {
      this.options.logger?.warn('Ignoring non-JSON output from Antigravity CLI')
      return
    }
    if (!isFrame(frame) || frame.jsonrpc !== '2.0') return
    const { id, method, params } = frame
    if (!('id' in frame)) {
      if (typeof method === 'string') this.options.onNotification?.(method, params)
    } else if (typeof id === 'string' || typeof id === 'number') {
      if (!('method' in frame)) this.pending.get(id)?.(frame)
      else if (typeof method === 'string') void this.reply(id, method, params)
    }
  }

  private async reply(id: Id, method: string, params: unknown) {
    try {
      if (!this.options.onRequest) throw new JsonRpcError(-32601, 'Method not found')
      const result = await this.options.onRequest(id, method, params)
      if (this.alive) this.write({ id, result: result ?? null })
    } catch (error) {
      const code = error instanceof JsonRpcError ? error.code : -32603
      const message = error instanceof Error ? error.message : 'Client request failed'
      if (this.alive) this.write({ id, error: { code, message } })
    }
  }

  close(): Promise<void> {
    return this.closing ??= this.shutdown()
  }

  private async shutdown() {
    this.child.stdin.end()
    await Promise.race([this.exited, delay(1500, undefined, { ref: false })])
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill()
      await Promise.race([this.exited, delay(500, undefined, { ref: false })])
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL')
    }
    this.fail(new Error('Antigravity CLI connection is closed'))
  }
}
