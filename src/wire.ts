import { Buffer } from 'node:buffer'
import type { Readable, Writable } from 'node:stream'
import type { SubprocessHandle, SubprocessOutcome, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'

export type RpcId = string | number
export type RpcInbound = { id?: RpcId; method: string; params: unknown }

export interface WireProcess {
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>
  notify(method: string, params: unknown): void
  send(value: unknown): void
  respond(id: RpcId, result: unknown): void
  respondError(id: RpcId, code: number, message: string): void
  onInbound(handler: (message: RpcInbound) => void): () => void
  onExit(handler: (error: Error) => void): () => void
  close(): Promise<void>
}

const REQUEST_TIMEOUT_MS = 10 * 60_000
const GRACE_MS = 2_000
const MAX_LINE_BYTES = 1024 * 1024

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function processExitError(handle: SubprocessHandle, outcome: SubprocessOutcome): Error {
  let stderr = ''
  try {
    const raw = handle.collected?.stderr?.readFrom(0).text ?? ''
    stderr = raw
      .replace(/(?:\x1b\]|\u009d)[^\x07\x1b\u009c]*(?:\x07|\x1b\\|\u009c)/g, '')
      .replace(/(?:\x1b\[|\u009b)[0-?]*[ -\/]*[@-~]/g, '')
      .replace(/\x1b[ -\/]*[@-Z\\-_]|\x1b[()*+]?[0-Z\\^_`-~]/g, '')
      .trim()
    if (stderr.length > 1000) stderr = '...' + stderr.slice(-1000)
  } catch { /* keep exit facts if the collector cannot be read */ }
  const status = `exitCode: ${outcome.exitCode}, signal: ${outcome.signal}`
  return new Error(stderr.length === 0 ? `dsh-codex process exited (${status})` : `dsh-codex process exited (${status}): ${stderr}`)
}

export class JsonLineProcess implements WireProcess {
  #handle: SubprocessHandle | undefined
  #started: Promise<void> | undefined
  #nextId = 1
  #buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  #pending = new Map<RpcId, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  #handlers = new Set<(message: RpcInbound) => void>()
  #exitHandlers = new Set<(error: Error) => void>()
  #closed = false
  #discardUntilNewline = false

  constructor(
    private readonly runtime: Pick<SubprocessRuntime, 'spawn'>,
    private readonly argv: readonly string[],
    private readonly cwd: string,
    private readonly env?: NodeJS.ProcessEnv,
  ) {}

  async start(): Promise<void> {
    if (this.#closed) throw new Error('dsh-codex process is closed')
    if (this.#handle !== undefined) return
    this.#started ??= this.#startOnce().catch(error => { this.#handle = undefined; throw error }).finally(() => { this.#started = undefined })
    return this.#started
  }

  request(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    const id = this.#nextId++
    const promise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`dsh-codex request timed out: ${method}`))
      }, timeoutMs)
      timer.unref?.()
      this.#pending.set(id, { resolve, reject, timer })
    })
    try {
      this.#write({ jsonrpc: '2.0', id, method, params })
    } catch (error) {
      const pending = this.#pending.get(id)
      if (pending !== undefined) {
        this.#pending.delete(id)
        clearTimeout(pending.timer)
        pending.reject(error instanceof Error ? error : new Error(String(error)))
      }
    }
    return promise
  }

  notify(method: string, params: unknown): void {
    this.#write({ jsonrpc: '2.0', method, params })
  }

  send(value: unknown): void {
    this.#write(value)
  }

  respond(id: RpcId, result: unknown): void {
    try { this.#write({ jsonrpc: '2.0', id, result }) } catch { /* upstream already exited */ }
  }

  respondError(id: RpcId, code: number, message: string): void {
    try { this.#write({ jsonrpc: '2.0', id, error: { code, message } }) } catch { /* upstream already exited */ }
  }

  onInbound(handler: (message: RpcInbound) => void): () => void {
    this.#handlers.add(handler)
    return () => this.#handlers.delete(handler)
  }

  onExit(handler: (error: Error) => void): () => void {
    this.#exitHandlers.add(handler)
    return () => this.#exitHandlers.delete(handler)
  }

  async close(): Promise<void> {
    this.#closed = true
    const handle = this.#handle
    this.#handle = undefined
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer)
      pending.reject(new Error('dsh-codex process closed'))
      this.#pending.delete(id)
    }
    if (handle === undefined) return
    handle.terminate()
    await handle.waitForExit().catch(() => undefined)
  }

  async #startOnce(): Promise<void> {
    const handle = this.runtime.spawn({
      argv: this.argv,
      cwd: this.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 8 * 1024 } },
      graceMs: GRACE_MS,
      ...(this.env === undefined ? {} : { env: this.env }),
    })
    if (handle.stdin === undefined || handle.stdout === undefined) {
      handle.terminate()
      throw new Error('dsh-codex runtime requires piped stdio')
    }
    this.#handle = handle
    handle.stdin?.on('error', error => this.#failPending(error instanceof Error ? error : new Error(String(error))))
    handle.stdout.on('data', chunk => this.#consume(Buffer.from(chunk as Uint8Array)))
    handle.stdout.on('error', error => this.#failPending(error instanceof Error ? error : new Error(String(error))))
    void handle.done.then(
      outcome => {
        const error = processExitError(handle, outcome)
        this.#failPending(error)
        for (const handler of this.#exitHandlers) handler(error)
      },
      error => {
        const failure = error instanceof Error ? error : new Error(String(error))
        this.#failPending(failure)
        for (const handler of this.#exitHandlers) handler(failure)
      },
    )
  }

  #write(value: unknown): void {
    const stdin = this.#handle?.stdin as Writable | undefined
    if (stdin === undefined || !stdin.writable) throw new Error('dsh-codex process is not running')
    stdin.write(`${JSON.stringify(value)}\n`)
  }

  #consume(chunk: Buffer<ArrayBufferLike>): void {
    let start = 0
    while (start < chunk.length) {
      if (this.#discardUntilNewline) {
        const newline = chunk.indexOf(0x0a, start)
        if (newline < 0) return
        this.#discardUntilNewline = false
        start = newline + 1
        continue
      }
      const newline = chunk.indexOf(0x0a, start)
      if (newline < 0) {
        const rest = chunk.subarray(start)
        if (this.#buffer.length + rest.length > MAX_LINE_BYTES) {
          this.#buffer = Buffer.alloc(0)
          this.#discardUntilNewline = true
          console.warn(`[dsh-codex] dropped oversized stdout line exceeding ${MAX_LINE_BYTES} bytes`)
        } else if (rest.length > 0) {
          this.#buffer = this.#buffer.length === 0 ? Buffer.from(rest) : Buffer.concat([this.#buffer, rest])
        }
        return
      }
      const part = chunk.subarray(start, newline)
      start = newline + 1
      if (this.#buffer.length + part.length > MAX_LINE_BYTES) {
        this.#buffer = Buffer.alloc(0)
        console.warn(`[dsh-codex] dropped oversized stdout line exceeding ${MAX_LINE_BYTES} bytes`)
        continue
      }
      const line = this.#buffer.length === 0 ? part : Buffer.concat([this.#buffer, part])
      this.#buffer = Buffer.alloc(0)
      if (line.length > 0) this.#line(line)
    }
  }

  #line(line: Buffer): void {
    let value: unknown
    try { value = JSON.parse(line.toString('utf8')) } catch { console.warn('[dsh-codex] ignored malformed JSON line from CLI'); return }
    if (!record(value)) return
    const id = typeof value.id === 'string' || typeof value.id === 'number' ? value.id : undefined
    if (id !== undefined && ('result' in value || 'error' in value)) {
      const pending = this.#pending.get(id)
      if (pending === undefined) return
      this.#pending.delete(id)
      clearTimeout(pending.timer)
      if (record(value.error)) pending.reject(new Error(typeof value.error.message === 'string' ? value.error.message : 'upstream JSON-RPC error'))
      else pending.resolve(value.result)
      return
    }
    if (typeof value.method !== 'string') return
    const message: RpcInbound = { method: value.method, params: value.params ?? {} }
    if (id !== undefined) message.id = id
    for (const handler of this.#handlers) handler(message)
  }

  #failPending(error: Error): void {
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
      this.#pending.delete(id)
    }
  }
}
