import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, PreparedAdapterCall, ResolvedRetryPolicy, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { LlmAdapter, offloadedImageText } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import { Buffer } from 'node:buffer'
import { JsonLineProcess, type RpcInbound } from './wire.ts'
import { codexChildEnv } from './user-env.ts'
import { ThreadStore } from './thread-store.ts'
import { CODEX_CLIENT_INFO } from './client-info.ts'

export type Backend = 'codex'
export const PROVIDER_IDS = ['dsh-codex'] as const
export const PRESET_IDS = ['codex'] as const
export function providerFor(_backend: Backend): typeof PROVIDER_IDS[number] { return 'dsh-codex' }
export function backendFor(provider: string): Backend | undefined { return provider === 'dsh-codex' ? 'codex' : undefined }

const NO_RETRY: ResolvedRetryPolicy = Object.freeze({ mode: 'normal', maxRetries: 0, retryableCodes: Object.freeze([]), initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1 })
const STREAM_QUEUE_CAPACITY = 4096

interface SessionState {
  backend: Backend
  cwd: string
  session: BackendSession
  queue: Promise<void>
}

type ToolBlock = { index: number; name: string; output: string }
type TurnInput = { type: 'text'; text: string } | { type: 'localImage'; path: string } | { type: 'image'; url: string }
interface ImageAttachmentRefLike { attachmentId?: unknown; mediaType?: unknown; name?: unknown }
interface ImageAttachments {
  imageHostPath?(ref: ImageAttachmentRefLike): string | undefined
  readImage?(ref: ImageAttachmentRefLike, signal?: AbortSignal): Promise<{ data?: unknown; ref?: ImageAttachmentRefLike }>
}
const CODEX_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const CODEX_MODEL_MODALITIES = ['text', 'image'] as const

function toolProgressHeading(name: string, id: string): string {
  const kind = name === 'file-change' ? 'file change' : name === 'mcp-tool' ? 'MCP tool' : name
  return `[Codex ${kind} progress: ${id}]\n`
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function errorMessage(value: unknown): string | undefined {
  return isRecord(value) ? nonEmptyString(value.message) : undefined
}

function turnFailureReason(params: unknown): string | undefined {
  if (!isRecord(params)) return undefined
  const turn = isRecord(params.turn) ? params.turn : undefined
  return errorMessage(turn?.error) ?? errorMessage(params.error) ?? nonEmptyString(params.message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function textOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (!isRecord(value)) return undefined
  if (typeof value.text === 'string') return value.text
  if (typeof value.delta === 'string') return value.delta
  if (isRecord(value.content) && typeof value.content.text === 'string') return value.content.text
  if (Array.isArray(value.content)) return value.content.map(textOf).filter((x): x is string => x !== undefined).join('') || undefined
  return undefined
}
async function imageTurnInput(attachment: unknown, attachments: ImageAttachments | undefined, signal: AbortSignal | undefined): Promise<TurnInput | undefined> {
  if (!isRecord(attachment)) {
    console.warn('[dsh-codex] skipping image without an attachment reference')
    return undefined
  }
  const mediaType = typeof attachment.mediaType === 'string' ? attachment.mediaType.trim().toLowerCase() : undefined
  if (typeof mediaType !== 'string' || !CODEX_IMAGE_MEDIA_TYPES.has(mediaType)) {
    console.warn(`[dsh-codex] skipping unsupported image format ${String(mediaType ?? 'unknown')}`)
    return undefined
  }
  const ref = attachment as ImageAttachmentRefLike
  // DSH returns undefined when host paths are unavailable; the local provider throws
  // INVALID_ATTACHMENT_REF only for an invalid durable attachmentId, so skip a thrown reference.
  try {
    const hostPath = attachments?.imageHostPath?.(ref)
    if (typeof hostPath === 'string' && hostPath.length > 0) return { type: 'localImage', path: hostPath }
    if (attachments?.readImage === undefined) {
      console.warn(`[dsh-codex] skipping image; attachments service is unavailable (${mediaType})`)
      return undefined
    }
    const stored = await attachments.readImage(ref, signal)
    if (!(stored.data instanceof Uint8Array) || stored.data.byteLength === 0) throw new Error('attachment read returned no image bytes')
    const storedMediaType = isRecord(stored.ref) && typeof stored.ref.mediaType === 'string' ? stored.ref.mediaType : mediaType
    const storedType = storedMediaType.trim().toLowerCase()
    if (!CODEX_IMAGE_MEDIA_TYPES.has(storedType)) {
      console.warn(`[dsh-codex] skipping unsupported image format ${storedType}`)
      return undefined
    }
    return { type: 'image', url: `data:${storedType};base64,${Buffer.from(stored.data.buffer, stored.data.byteOffset, stored.data.byteLength).toString('base64')}` }
  } catch (error) {
    if (signal?.aborted) throw error
    console.warn(`[dsh-codex] skipping image; failed to resolve attachment (${error instanceof Error ? error.message : String(error)})`)
    return undefined
  }
}

function offloadedImageInput(attachment: unknown, attachments: ImageAttachments | undefined): TurnInput {
  if (!isRecord(attachment)) return { type: 'text', text: '[image omitted to fit request image limits; attachment metadata unavailable]' }
  let access: { readonlyPath: string } | undefined
  try {
    const hostPath = attachments?.imageHostPath?.(attachment as ImageAttachmentRefLike)
    if (typeof hostPath === 'string' && hostPath.length > 0) access = { readonlyPath: hostPath }
  } catch { /* the placeholder remains useful without a local path */ }
  return { type: 'text', text: offloadedImageText(attachment as Parameters<typeof offloadedImageText>[0], access) }
}

async function newestTurnInput(messages: GenerateOptions['messages'], attachments: ImageAttachments | undefined, signal: AbortSignal | undefined): Promise<TurnInput[]> {
  const message = [...messages].reverse().find(item => item.role === 'user' && (!isRecord(item.source) || item.source.kind === 'user'))
  if (message === undefined) throw new Error('dsh-codex: no direct user prompt')
  const input: TurnInput[] = []
  let texts: string[] = []
  const flushText = () => {
    const text = texts.join('\n').trim()
    if (text.length > 0) input.push({ type: 'text', text })
    texts = []
  }
  for (const block of message.content) {
    if (block.type === 'text') {
      texts.push(block.text)
      continue
    }
    if (block.type !== 'image') continue
    flushText()
    if (block.offloaded === true) {
      input.push(offloadedImageInput(block.attachment, attachments))
      continue
    }
    const image = await imageTurnInput(block.attachment, attachments, signal)
    if (image !== undefined) input.push(image)
  }
  flushText()
  if (input.length === 0) throw new Error('dsh-codex: no supported text or image input')
  return input
}
function asString(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined }

export function approvalGranted(outcome: ApprovalOutcome): boolean {
  switch (outcome) {
    case 'allowed-once': return true
    case 'rejected':
    case 'cancelled':
    case 'unavailable': return false
  }
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('aborted')
}

function tokenUsage(value: unknown): TokenUsage | undefined {
  if (!isRecord(value)) return undefined
  const inputTokens = typeof value.input_tokens === 'number' ? value.input_tokens : typeof value.inputTokens === 'number' ? value.inputTokens : undefined
  const outputTokens = typeof value.output_tokens === 'number' ? value.output_tokens : typeof value.outputTokens === 'number' ? value.outputTokens : undefined
  if (inputTokens === undefined && outputTokens === undefined) return undefined
  return { inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0 }
}

class ChunkQueue {
  readonly #items: StreamChunk[] = []
  readonly #waiters: Array<{ resolve: (chunk: StreamChunk | undefined) => void; reject: (error: Error) => void }> = []
  readonly #capacity: number
  readonly #sealing: boolean
  #ended = false
  #error: Error | undefined

  constructor(capacity: number, sealing = false) {
    this.#capacity = capacity
    this.#sealing = sealing
  }

  push(chunk: StreamChunk, closing = false): void {
    if (this.#ended || this.#error !== undefined) return
    const waiter = this.#waiters.shift()
    if (waiter !== undefined) { waiter.resolve(chunk); return }
    if (this.#items.length >= this.#capacity && !(closing && this.#sealing && (chunk.type === 'block-end' || chunk.type === 'usage' || chunk.type === 'finish'))) {
      if (!this.#coalesce(chunk)) this.fail(new Error('dsh-codex: stream queue overflow'))
      return
    }
    this.#items.push(chunk)
  }

  next(): Promise<StreamChunk | undefined> {
    const chunk = this.#items.shift()
    if (chunk !== undefined) return Promise.resolve(chunk)
    if (this.#error !== undefined) return Promise.reject(this.#error)
    if (this.#ended) return Promise.resolve(undefined)
    return new Promise((resolve, reject) => { this.#waiters.push({ resolve, reject }) })
  }

  end(): void {
    if (this.#ended || this.#error !== undefined) return
    this.#ended = true
    for (const waiter of this.#waiters.splice(0)) waiter.resolve(undefined)
  }

  fail(error: Error): void {
    if (this.#ended || this.#error !== undefined) return
    this.#error = error
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error)
  }

  #coalesce(chunk: StreamChunk): boolean {
    for (let index = this.#items.length - 1; index >= 0; index--) {
      const queued = this.#items[index]
      if (queued === undefined) continue
      if (queued.type === 'text-delta' && chunk.type === 'text-delta' && queued.index === chunk.index) {
        queued.text += chunk.text
        return true
      }
      if (queued.type === 'reasoning-delta' && chunk.type === 'reasoning-delta' && queued.index === chunk.index) {
        queued.text += chunk.text
        return true
      }
    }
    return false
  }
}

class TurnOutput {
  readonly #queue = new ChunkQueue(STREAM_QUEUE_CAPACITY, true)
  readonly #nextIndex: () => number
  readonly #toolBlocks: Map<string, ToolBlock>
  #text: { index: number; text: string } | undefined
  #reasoning: { index: number; text: string } | undefined
  #usage: TokenUsage | undefined
  #ended = false

  constructor(nextIndex: () => number, toolBlocks: Map<string, ToolBlock>) {
    this.#nextIndex = nextIndex
    this.#toolBlocks = toolBlocks
  }

  next(): Promise<StreamChunk | undefined> { return this.#queue.next() }

  text(delta: string): void {
    if (this.#ended || delta.length === 0) return
    if (this.#text === undefined) {
      const index = this.#nextIndex()
      this.#text = { index, text: '' }
      this.#queue.push({ type: 'block-start', index, blockType: 'text' })
    }
    this.#text.text += delta
    this.#queue.push({ type: 'text-delta', index: this.#text.index, text: delta })
  }

  reasoning(delta: string): void {
    if (this.#ended || delta.length === 0) return
    if (this.#reasoning === undefined) {
      const index = this.#nextIndex()
      this.#reasoning = { index, text: '' }
      this.#queue.push({ type: 'block-start', index, blockType: 'reasoning' })
    }
    this.#reasoning.text += delta
    this.#queue.push({ type: 'reasoning-delta', index: this.#reasoning.index, text: delta })
  }

  tool(id: string, name: string, delta: string): void {
    if (this.#ended || delta.length === 0) return
    let block = this.#toolBlocks.get(id)
    if (block === undefined) {
      block = { index: this.#nextIndex(), name, output: '' }
      this.#toolBlocks.set(id, block)
      // Codex executes its native tools itself. DSH treats every `tool-call`
      // block as executable, so stream progress in its own reasoning block.
      this.#queue.push({ type: 'block-start', index: block.index, blockType: 'reasoning' })
      this.#queue.push({ type: 'reasoning-delta', index: block.index, text: toolProgressHeading(name, id) })
    }
    block.output += delta
    this.#queue.push({ type: 'reasoning-delta', index: block.index, text: delta })
  }

  usage(usage: TokenUsage): void {
    if (!this.#ended) this.#usage = usage
  }

  finish(): void {
    if (this.#ended) return
    this.#ended = true
    if (this.#reasoning !== undefined) this.#queue.push({ type: 'block-end', index: this.#reasoning.index, block: { type: 'reasoning', text: this.#reasoning.text } }, true)
    if (this.#text !== undefined) this.#queue.push({ type: 'block-end', index: this.#text.index, block: { type: 'text', text: this.#text.text } }, true)
    for (const [id, block] of this.#toolBlocks) this.#queue.push({ type: 'block-end', index: block.index, block: { type: 'reasoning', text: toolProgressHeading(block.name, id) + block.output } }, true)
    if (this.#usage !== undefined) this.#queue.push({ type: 'usage', usage: this.#usage }, true)
    this.#queue.push({ type: 'finish', reason: { kind: 'stop' } }, true)
    this.#queue.end()
  }

  fail(error: Error): void {
    if (this.#ended) return
    this.#ended = true
    this.#queue.fail(error)
  }
}

class BackendSession {
  readonly #cwd: string
  readonly #agent: Agent
  readonly #agentId: string
  readonly #threadStore: ThreadStore
  readonly #approval: { request(req: { agent: Agent; toolName: string; reason?: string; signal?: AbortSignal }): Promise<ApprovalOutcome> }
  readonly #process: JsonLineProcess
  #threadId?: string
  #turnId: string | undefined
  #started = false
  #nextBlockIndex = 0
  readonly #toolBlocks = new Map<string, ToolBlock>()
  #output: TurnOutput | undefined
  #turnSignal: AbortSignal | undefined

  constructor(ctx: Context, agent: Agent, cwd: string, executable: string, threadStore: ThreadStore, onExit: () => void) {
    this.#agent = agent
    this.#agentId = String(agent.id)
    this.#cwd = cwd
    this.#threadStore = threadStore
    this.#approval = ctx.approval
    this.#process = new JsonLineProcess(ctx.subprocess, [executable, 'app-server'], cwd, codexChildEnv())
    this.#process.onExit(error => { this.#output?.fail(error); onExit() })
  }

  async start(): Promise<void> {
    if (this.#started) return
    await this.#process.start()
    await this.#process.request('initialize', {
      clientInfo: CODEX_CLIENT_INFO,
      capabilities: { experimentalApi: true, mcpServerOpenaiFormElicitation: false },
    })
    this.#process.notify('initialized', {})
    this.#started = true
  }

  async *prompt(input: TurnInput[], signal: AbortSignal | undefined, model = 'default', reasoningEffort?: string): AsyncGenerator<StreamChunk> {
    await this.start()
    if (signal?.aborted) throw abortError(signal)
    this.#toolBlocks.clear()
    this.#turnId = undefined
    this.#turnSignal = signal
    const output = new TurnOutput(() => this.#nextBlockIndex++, this.#toolBlocks)
    this.#output = output
    const unsubscribe = this.#process.onInbound(message => this.#handleInbound(message))
    const abort = () => {
      output.fail(signal === undefined ? new Error('aborted') : abortError(signal))
      void this.#interrupt()
    }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      await this.#ensureThread()
      if (signal?.aborted) throw abortError(signal)
      const response = await this.#process.request('turn/start', { threadId: this.#threadId, input, ...(model === 'default' ? {} : { model }), ...(reasoningEffort === undefined ? {} : { effort: reasoningEffort }) })
      this.#turnId = this.#extractId(response, 'turn')
      if (signal?.aborted) throw abortError(signal)
      const fromResponse = textOf(response)
      if (fromResponse !== undefined) output.text(fromResponse)
      while (true) {
        const chunk = await output.next()
        if (chunk === undefined) break
        yield chunk
      }
    } finally {
      signal?.removeEventListener('abort', abort)
      unsubscribe()
      this.#output = undefined
      this.#turnId = undefined
      this.#turnSignal = undefined
    }
  }

  async #ensureThread(): Promise<void> {
    if (this.#threadId !== undefined) return
    const saved = this.#threadStore.get(this.#agentId)
    if (saved !== undefined && saved.cwd === this.#cwd) {
      try {
        const resumed = await this.#process.request('thread/resume', { threadId: saved.threadId, cwd: this.#cwd })
        this.#threadId = this.#threadIdFrom(resumed) ?? saved.threadId
        await this.#rememberThread(this.#threadId)
        return
      } catch (error) {
        console.warn(`[dsh-codex] thread/resume failed; starting a new thread (${error instanceof Error ? error.message : String(error)})`)
      }
    }
    const created = await this.#process.request('thread/start', { cwd: this.#cwd })
    this.#threadId = this.#extractId(created, 'thread')
    await this.#rememberThread(this.#threadId)
  }

  async #rememberThread(threadId: string): Promise<void> {
    try {
      await this.#threadStore.set(this.#agentId, threadId, this.#cwd)
    } catch (error) {
      console.warn(`[dsh-codex] failed to persist thread mapping (${error instanceof Error ? error.message : String(error)})`)
    }
  }

  async close(): Promise<void> {
    this.#output?.fail(new Error('dsh-codex session closed'))
    await this.#process.close()
  }

  async #interrupt(): Promise<void> {
    try {
      if (this.#threadId !== undefined && this.#turnId !== undefined) {
        await this.#process.request('turn/interrupt', { threadId: this.#threadId, turnId: this.#turnId }, 5_000)
      } else {
        await this.#process.close()
      }
    } catch { /* cancellation is best effort; the owning signal remains authoritative */ }
  }

  #handleInbound(message: RpcInbound): void {
    const output = this.#output
    if (message.method === 'turn/completed' || message.method === 'turn/failed') {
      const failed = message.method === 'turn/failed' || (isRecord(message.params) && isRecord(message.params.turn) && message.params.turn.status === 'failed')
      if (failed) {
        const reason = turnFailureReason(message.params)
        output?.fail(new Error(reason === undefined ? 'dsh-codex turn failed' : `dsh-codex turn failed: ${reason}`))
      } else output?.finish()
      return
    }
    if (message.method === 'item/reasoning/summaryTextDelta' || message.method === 'item/reasoning/textDelta' || message.method === 'item/plan/delta') {
      const text = textOf(message.params)
      if (text !== undefined) output?.reasoning(text)
      return
    }
    if (message.method === 'item/commandExecution/outputDelta' || message.method === 'item/fileChange/outputDelta' || message.method === 'item/mcpToolCall/progress') {
      const params = isRecord(message.params) ? message.params : {}
      const id = asString(params.itemId) ?? message.method
      const name = message.method.includes('commandExecution') ? 'command' : message.method.includes('fileChange') ? 'file-change' : 'mcp-tool'
      const text = textOf(params) ?? asString(params.message) ?? ''
      output?.tool(id, name, text)
      return
    }
    if (message.method === 'account/rateLimits/updated') {
      const usage = tokenUsage(message.params)
      if (usage !== undefined) output?.usage(usage)
      return
    }
    if (message.id !== undefined) {
      const id = message.id
      const signal = this.#turnSignal
      if (message.method === 'session/request_permission') {
        const params = isRecord(message.params) ? message.params : {}
        const reason = textOf(params.reason) ?? textOf(params.command) ?? textOf(params.description)
        void this.#approval.request({ agent: this.#agent, toolName: 'Codex permission request', ...(reason === undefined ? {} : { reason }), ...(signal === undefined ? {} : { signal }) }).then(outcome => {
          this.#process.respond(id, { outcome: { outcome: approvalGranted(outcome) ? 'approved' : 'cancelled' } })
        }).catch(() => { this.#process.respond(id, { outcome: { outcome: 'cancelled' } }) })
        return
      }
      if (message.method === 'item/commandExecution/requestApproval' || message.method === 'item/fileChange/requestApproval') {
        const params = isRecord(message.params) ? message.params : {}
        const toolName = message.method.includes('fileChange') ? 'Codex file change' : 'Codex command'
        const reason = textOf(params.command) ?? textOf(params.reason)
        void this.#approval.request({ agent: this.#agent, toolName, ...(reason === undefined ? {} : { reason }), ...(signal === undefined ? {} : { signal }) }).then(outcome => {
          this.#process.respond(id, { decision: approvalGranted(outcome) ? 'accept' : 'decline' })
        }).catch(() => { this.#process.respond(id, { decision: 'decline' }) })
        return
      }
      this.#process.respondError(id, -32601, `Unsupported upstream request: ${message.method}`)
      return
    }
    if (message.method.includes('agentMessage') || message.method.includes('agent_message') || message.method === 'item/agentMessage/delta') {
      const text = textOf(message.params)
      if (text !== undefined) output?.text(text)
    }
  }

  #extractId(value: unknown, key: string): string {
    if (!isRecord(value)) throw new Error(`dsh-codex: ${key} creation returned no id`)
    const id = this.#threadIdFrom(value, key)
    if (id !== undefined) return id
    throw new Error(`dsh-codex: ${key} creation returned no id`)
  }

  #threadIdFrom(value: unknown, key = 'thread'): string | undefined {
    if (!isRecord(value)) return undefined
    const candidate = value[key]
    if (isRecord(candidate) && typeof candidate.id === 'string') return candidate.id
    if (typeof value[`${key}Id`] === 'string') return value[`${key}Id`] as string
    if (typeof value.id === 'string') return value.id
    if (typeof value.sessionId === 'string') return value.sessionId
    return undefined
  }
}

export class CodeAgentsAdapter extends LlmAdapter {
  readonly #ctx: Context
  readonly #executables: Partial<Record<Backend, string>>
  readonly #threadStore: ThreadStore
  readonly #agents = new Map<string, SessionState>()
  readonly #modelCache = new Map<string, { expiresAt: number; value?: readonly LlmModelInfo[]; pending?: Promise<readonly LlmModelInfo[]> }>()
  constructor(ctx: Context, executables: Partial<Record<Backend, string>>, threadStore: ThreadStore | string = new ThreadStore()) {
    super()
    this.#ctx = ctx
    this.#executables = executables
    this.#threadStore = typeof threadStore === 'string' ? new ThreadStore({ filePath: threadStore }) : threadStore
  }

  providerInfo(provider: string): LlmProviderInfo { return { id: provider, name: 'Codex CLI' } }
  providerRetryPolicy(): ResolvedRetryPolicy { return NO_RETRY }
  async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const backend = backendFor(provider)
    const executable = backend === undefined ? undefined : this.#executables[backend]
    if (backend === undefined || executable === undefined) return []
    const cached = this.#modelCache.get(provider)
    if (cached?.pending !== undefined) return cached.pending
    if (cached?.value !== undefined && cached.expiresAt > Date.now()) return cached.value
    const fallback: readonly LlmModelInfo[] = [{ provider, id: 'default', name: this.providerInfo(provider).name, inputModalities: [...CODEX_MODEL_MODALITIES] }]
    let pending!: Promise<readonly LlmModelInfo[]>
    pending = this.#loadModels(provider, executable).then(value => {
      const loaded = [fallback[0]!, ...value.filter(entry => entry.id !== 'default')]
      if (value.length > 0) this.#modelCache.set(provider, { expiresAt: Date.now() + 60_000, value: loaded })
      else if (this.#modelCache.get(provider)?.pending === pending) this.#modelCache.delete(provider)
      return loaded
    }, () => {
      if (this.#modelCache.get(provider)?.pending === pending) this.#modelCache.delete(provider)
      return fallback
    })
    this.#modelCache.set(provider, { expiresAt: 0, pending })
    return pending
  }

  async #loadModels(provider: string, executable: string): Promise<readonly LlmModelInfo[]> {
    const appServer = new JsonLineProcess(this.#ctx.subprocess, [executable, 'app-server'], this.#cwdForProbe(), codexChildEnv())
    try {
      await appServer.start()
      await appServer.request('initialize', { clientInfo: CODEX_CLIENT_INFO, capabilities: { experimentalApi: true } })
      appServer.notify('initialized', {})
      const result = await appServer.request('model/list', { limit: 100, includeHidden: false })
      const data = isRecord(result) && Array.isArray(result.data) ? result.data : []
      return data.filter(isRecord).flatMap(source => {
        const id = asString(source.model) ?? asString(source.id)
        if (id === undefined || source.hidden === true) return []
        const efforts = Array.isArray(source.supportedReasoningEfforts) ? source.supportedReasoningEfforts.filter(isRecord).flatMap(effort => {
          const effortId = asString(effort.reasoningEffort)
          return effortId === undefined ? [] : [{ id: effortId, name: effortId, description: asString(effort.description) }]
        }) : []
        return [{ provider, id, name: asString(source.displayName) ?? id, description: asString(source.description), inputModalities: Array.isArray(source.inputModalities) ? source.inputModalities.filter((x): x is 'text' | 'image' => x === 'text' || x === 'image') : [...CODEX_MODEL_MODALITIES], ...(efforts.length === 0 ? {} : { reasoning: { efforts, defaultEffort: asString(source.defaultReasoningEffort) } }) } as LlmModelInfo]
      })
    } finally { await appServer.close().catch(() => undefined) }
  }

  #cwdForProbe(): string { return process.cwd() }
  async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const entries = await this.listModels(provider)
    const selected = entries.find(entry => entry.id === model) ?? entries[0]
    if (selected === undefined) return { provider, id: model || 'default', name: this.providerInfo(provider).name, inputModalities: [...CODEX_MODEL_MODALITIES] }
    return model === 'default' ? { ...selected, id: 'default' } as LlmResolvedModelInfo : selected as LlmResolvedModelInfo
  }
  async prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
    return { model: await this.resolveModel(provider, model), stream: options => this.stream(options) }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const backend = backendFor(options.provider)
    if (backend === undefined) throw new Error(`dsh-codex: unsupported provider ${options.provider}`)
    const agent = this.#ctx.agents.currentInitiator() ?? (options.sessionId === undefined ? undefined : this.#ctx.agents.get(options.sessionId))
    if (agent === undefined) throw new Error('dsh-codex: model request has no owning agent')
    const agentPresets = this.#ctx.agentPresets ?? this.#ctx.get?.('agentPresets')
    if (agentPresets !== undefined && agentPresets.composedPreset(agent.ctx) !== 'codex') {
      throw new Error(`dsh-codex: provider ${options.provider} is available only to the codex preset`)
    }
    const cwd = this.#cwd(agent)
    const key = String(agent.id)
    let state = this.#agents.get(key)
    if (state === undefined || state.backend !== backend || state.cwd !== cwd) {
      if (state !== undefined) await state.session.close().catch(() => undefined)
      const executable = this.#executables[backend]
      if (executable === undefined) throw new Error(`dsh-codex: ${backend} CLI is not available`)
      let session!: BackendSession
      session = new BackendSession(this.#ctx, agent, cwd, executable, this.#threadStore, () => { if (this.#agents.get(key)?.session === session) this.#agents.delete(key) })
      state = { backend, cwd, session, queue: Promise.resolve() }
      this.#agents.set(key, state)
    }
    const session = state.session
    let release!: () => void
    const previous = state.queue
    state.queue = new Promise(resolve => { release = resolve })
    await previous
    try {
      if (options.signal?.aborted) throw abortError(options.signal)
      const attachments = typeof this.#ctx.get === 'function' ? this.#ctx.get('attachments') as ImageAttachments | undefined : undefined
      yield* session.prompt(await newestTurnInput(options.messages, attachments, options.signal), options.signal, options.model, options.reasoningEffort)
    } finally { release() }
  }

  async disposeAgent(agentId: string): Promise<void> {
    const state = this.#agents.get(agentId)
    if (state !== undefined) {
      this.#agents.delete(agentId)
      await state.session.close().catch(() => undefined)
    }
    try {
      await this.#threadStore.delete(agentId)
    } catch (error) {
      console.warn(`[dsh-codex] failed to delete thread mapping (${error instanceof Error ? error.message : String(error)})`)
    }
  }

  async close(): Promise<void> {
    for (const state of this.#agents.values()) await state.session.close().catch(() => undefined)
    this.#agents.clear()
  }

  #cwd(agent: Agent): string {
    const value = (agent as Agent & { session?: { header?: { cwd?: string } } }).session?.header?.cwd
    return typeof value === 'string' && value.length > 0 ? value : process.cwd()
  }
}
