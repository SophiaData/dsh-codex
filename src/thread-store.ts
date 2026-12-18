import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export interface ThreadRecord {
  threadId: string
  cwd: string
  updatedAt: number
}

export interface ThreadStoreOptions {
  filePath?: string
  maxEntries?: number
  now?: () => number
}

export const MAX_THREAD_RECORDS = 500

export function defaultThreadStorePath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME && env.DSH_HOME.trim().length > 0 ? env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'dsh-codex', 'threads.json')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function threadRecord(value: unknown): ThreadRecord | undefined {
  if (!isRecord(value)) return undefined
  const { threadId, cwd, updatedAt } = value
  if (typeof threadId !== 'string' || threadId.length === 0) return undefined
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return undefined
  return { threadId, cwd, updatedAt }
}

export class ThreadStore {
  readonly #filePath: string
  readonly #maxEntries: number
  readonly #now: () => number
  #entries: Map<string, ThreadRecord> | undefined
  #pending: Promise<void> = Promise.resolve()

  constructor(options: ThreadStoreOptions = {}) {
    this.#filePath = options.filePath ?? defaultThreadStorePath()
    this.#maxEntries = Math.max(1, Math.floor(options.maxEntries ?? MAX_THREAD_RECORDS))
    this.#now = options.now ?? Date.now
  }

  get filePath(): string { return this.#filePath }

  get(agentId: string): ThreadRecord | undefined {
    const record = this.#load().get(agentId)
    return record === undefined ? undefined : { ...record }
  }

  async set(agentId: string, threadId: string, cwd: string): Promise<void> {
    const entries = this.#load()
    entries.set(agentId, { threadId, cwd, updatedAt: this.#now() })
    this.#prune(entries)
    await this.#enqueuePersist()
  }

  async delete(agentId: string): Promise<void> {
    const entries = this.#load()
    if (!entries.delete(agentId)) return
    await this.#enqueuePersist()
  }

  #load(): Map<string, ThreadRecord> {
    if (this.#entries !== undefined) return this.#entries
    const entries = new Map<string, ThreadRecord>()
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.#filePath, 'utf8'))
      if (!isRecord(parsed)) throw new Error('expected a JSON object')
      let invalid = 0
      for (const [agentId, value] of Object.entries(parsed)) {
        const record = threadRecord(value)
        if (agentId.length === 0 || record === undefined) { invalid += 1; continue }
        entries.set(agentId, record)
      }
      if (invalid > 0) console.warn(`[dsh-codex] ignored ${invalid} invalid thread mapping(s) in ${this.#filePath}`)
      this.#prune(entries)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        const reason = error instanceof Error ? error.message : String(error)
        console.warn(`[dsh-codex] ignoring thread store ${this.#filePath}; starting with an empty mapping (${reason})`)
      }
      entries.clear()
    }
    this.#entries = entries
    return entries
  }

  #prune(entries: Map<string, ThreadRecord>): void {
    if (entries.size <= this.#maxEntries) return
    const keep = [...entries.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, this.#maxEntries)
    entries.clear()
    for (const [agentId, record] of keep) entries.set(agentId, record)
  }

  #enqueuePersist(): Promise<void> {
    const task = this.#pending.then(() => this.#write())
    this.#pending = task.catch(() => undefined)
    return task
  }

  async #write(): Promise<void> {
    const entries = this.#load()
    const directory = dirname(this.#filePath)
    await mkdir(directory, { recursive: true })
    const temporary = join(directory, `.${basename(this.#filePath)}.${process.pid}.${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`, 'utf8')
      await rename(temporary, this.#filePath)
    } catch (error) {
      await unlink(temporary).catch(() => undefined)
      throw error
    }
  }
}
