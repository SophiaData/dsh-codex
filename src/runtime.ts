import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, PreparedAdapterCall, ResolvedRetryPolicy, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { JsonLineProcess, type RpcInbound } from './wire.ts'
import { runProbe } from './probe.ts'
import { codexChildEnv } from './user-env.ts'

export type Backend = 'codex'
export const PROVIDER_IDS = ['dsh-codex'] as const
export const PRESET_IDS = ['codex'] as const
export function providerFor(_backend: Backend): typeof PROVIDER_IDS[number] { return 'dsh-codex' }
export function backendFor(provider: string): Backend | undefined { return provider === 'dsh-codex' ? 'codex' : undefined }

const NO_RETRY: ResolvedRetryPolicy = Object.freeze({ mode: 'normal', maxRetries: 0, retryableCodes: Object.freeze([]), initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1 })

interface SessionState {
  backend: Backend
  cwd: string
  session: BackendSession
  queue: Promise<void>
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
function newestPrompt(messages: GenerateOptions['messages']): string {
  const message = [...messages].reverse().find(item => item.role === 'user')
  if (message === undefined) throw new Error('code-agents: no direct user prompt')
  return message.content.filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text').map(block => block.text).join('\n').trim()
}
function asString(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined }

type ObservedBlock =
  | { type: 'reasoning'; text: string }
  | { type: 'tool'; id: string; name: string; arguments: string }

function tokenUsage(value: unknown): TokenUsage | undefined {
  if (!isRecord(value)) return undefined
  const inputTokens = typeof value.input_tokens === 'number' ? value.input_tokens : typeof value.inputTokens === 'number' ? value.inputTokens : undefined
  const outputTokens = typeof value.output_tokens === 'number' ? value.output_tokens : typeof value.outputTokens === 'number' ? value.outputTokens : undefined
  if (inputTokens === undefined && outputTokens === undefined) return undefined
  return { inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0 }
}

function runtimeArgs(_backend: Backend): string[] { return ['app-server'] }

class BackendSession {
  readonly #backend: Backend
  readonly #cwd: string
  readonly #agent: Agent
  readonly #approval: { request(req: { agent: Agent; toolName: string; reason?: string; signal?: AbortSignal }): Promise<ApprovalOutcome> }
  readonly #process: JsonLineProcess
  #threadId?: string
  #turnId: string | undefined
  #sessionId?: string
  #started = false
  #nextTextBlock = 0
  #completion: { resolve: () => void; reject: (error: Error) => void } | undefined
  #terminalOutcome: { failed: boolean } | undefined
  #agyInit: unknown
  #blockIndex = 0
  #toolBlocks = new Map<string, { index: number; name: string; args: string }>()
  #observed: ObservedBlock[] = []
  #usage: TokenUsage | undefined

  constructor(ctx: Context, backend: Backend, agent: Agent, cwd: string, executable: string, onExit: () => void) {
    this.#backend = backend
    this.#agent = agent
    this.#cwd = cwd
    this.#approval = ctx.approval
    this.#process = new JsonLineProcess(ctx.subprocess, [executable, ...runtimeArgs(backend)], cwd, backend === 'codex' ? codexChildEnv() : undefined)
    this.#process.onInbound(message => {
      if (message.method === 'agy/event' && isRecord(message.params) && message.params.event === 'init') this.#agyInit = message.params
    })
    this.#process.onExit(() => { this.#completion?.reject(new Error('code-agents process exited')); onExit() })
  }

  async start(): Promise<void> {
    if (this.#started) return
    await this.#process.start()
    if (this.#backend === 'codex') {
      await this.#process.request('initialize', {
        clientInfo: { name: 'dsh-code-agents', title: 'DeepSeek Harness Code Agents', version: '0.1.0' },
        capabilities: { experimentalApi: true, mcpServerOpenaiFormElicitation: false },
      })
      this.#process.notify('initialized', {})
    }
    this.#started = true
  }

  async #waitForAgyInit(): Promise<unknown> {
    if (this.#agyInit !== undefined) return this.#agyInit
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error('agy init timed out')) }, 20_000)
      timer.unref?.()
      const off = this.#process.onInbound(message => {
        if (message.method !== 'agy/event' || !isRecord(message.params) || message.params.event !== 'init') return
        clearTimeout(timer); off(); resolve(message.params)
      })
    })
  }

  async *prompt(prompt: string, signal: AbortSignal | undefined, model = 'default', reasoningEffort?: string): AsyncGenerator<StreamChunk> {
    await this.start()
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('aborted')
    const chunks: string[] = []
    this.#observed = []
    this.#usage = undefined
    this.#toolBlocks.clear()
    const unsubscribe = this.#process.onInbound(message => this.#handleInbound(message, chunks))
    const abort = () => { void this.#interrupt() }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      if (this.#backend === 'codex') {
        if (this.#threadId === undefined) {
          const created = await this.#process.request('thread/start', { cwd: this.#cwd })
          this.#threadId = this.#extractId(created, 'thread')
        }
        this.#terminalOutcome = undefined
        let complete!: () => void
        const completion = new Promise<void>((resolve, reject) => { complete = resolve; this.#completion = { resolve, reject } })
        completion.catch(() => undefined)
        const response = await this.#process.request('turn/start', { threadId: this.#threadId, input: [{ type: 'text', text: prompt }], ...(model === 'default' ? {} : { model }), ...(reasoningEffort === undefined ? {} : { effort: reasoningEffort }) })
        this.#turnId = this.#extractId(response, 'turn')
        if (signal?.aborted) { await this.#interrupt(); throw signal.reason instanceof Error ? signal.reason : new Error('aborted') }
        const terminal = this.#takeTerminalOutcome()
        if (terminal?.failed) throw new Error('code-agents turn failed')
        if (terminal !== undefined) complete()
        const fromResponse = textOf(response)
        if (fromResponse !== undefined) chunks.push(fromResponse)
        await this.#raceSignal(completion, signal)
        this.#completion = undefined
      } else {
        if (this.#sessionId === undefined) {
          const created = await this.#requestWithAbort('session/new', { cwd: this.#cwd, mcpServers: [] }, signal)
          this.#sessionId = this.#extractId(created, 'session')
        }
        const response = await this.#requestWithAbort('session/prompt', { sessionId: this.#sessionId, prompt: [{ type: 'text', text: prompt }] }, signal)
        const fromResponse = textOf(response)
        if (fromResponse !== undefined) chunks.push(fromResponse)
      }
      const text = chunks.join('')
      for (const block of this.#observed) {
        const index = this.#nextTextBlock++
        if (block.type === 'reasoning') {
          yield { type: 'block-start', index, blockType: 'reasoning' }
          yield { type: 'reasoning-delta', index, text: block.text }
          yield { type: 'block-end', index, block: { type: 'reasoning', text: block.text } }
        } else {
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id: ToolCallId(block.id), name: block.name, argumentsDelta: block.arguments }
          yield { type: 'block-end', index, block: { type: 'tool-call', id: ToolCallId(block.id), name: block.name, arguments: block.arguments } }
        }
      }
      if (text.length > 0) {
        const index = this.#nextTextBlock++
        yield { type: 'block-start', index, blockType: 'text' }
        yield { type: 'text-delta', index, text }
        yield { type: 'block-end', index, block: { type: 'text', text } }
      }
      if (this.#usage !== undefined) yield { type: 'usage', usage: this.#usage }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      signal?.removeEventListener('abort', abort)
      this.#completion = undefined
      this.#terminalOutcome = undefined
      this.#turnId = undefined
      unsubscribe()
    }
  }

  #takeTerminalOutcome(): { failed: boolean } | undefined {
    const value = this.#terminalOutcome
    this.#terminalOutcome = undefined
    return value
  }

  async close(): Promise<void> {
    this.#completion?.reject(new Error('code-agents session closed'))
    await this.#process.close()
  }

  async #interrupt(): Promise<void> {
    try {
      if (this.#backend === 'codex' && this.#threadId !== undefined && this.#turnId !== undefined) {
        await this.#process.request('turn/interrupt', { threadId: this.#threadId, turnId: this.#turnId }, 5_000)
      } else {
        await this.#process.close()
      }
    } catch { /* cancellation is best effort; the owning signal remains authoritative */ }
  }

  async #requestWithAbort(method: string, params: unknown, signal: AbortSignal | undefined): Promise<unknown> {
    return this.#raceSignal(this.#process.request(method, params), signal)
  }

  async #raceSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (signal === undefined) return promise
    if (signal.aborted) { void promise.catch(() => undefined); await this.#interrupt(); throw signal.reason instanceof Error ? signal.reason : new Error('aborted') }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => { void this.#interrupt(); reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')) }
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(value => { signal.removeEventListener('abort', onAbort); resolve(value) }, error => { signal.removeEventListener('abort', onAbort); reject(error) })
    })
  }

  #agyCompletion(chunks: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const off = this.#process.onInbound(message => {
        if (message.method !== 'agy/event' || !isRecord(message.params)) return
        const event = message.params
        if (event.event === 'step_update' && isRecord(event.step_update)) {
          const step = event.step_update
          const kind = asString(step.step_type)
          const text = asString(step.text_delta)
          if (kind === 'agent_response' && text !== undefined) chunks.push(text)
          if ((kind === 'thought' || kind === 'reasoning') && text !== undefined) this.#observed.push({ type: 'reasoning', text })
          if (kind === 'tool') {
            const toolInfo = isRecord(step.tool_info) ? step.tool_info : {}
            const id = String(step.step_index ?? this.#observed.length)
            const name = asString(step.tool_name) ?? asString(toolInfo.name) ?? 'tool'
            if (step.state === 'ACTIVE') this.#observed.push({ type: 'tool', id, name, arguments: JSON.stringify(toolInfo.parameters ?? {}) })
          }
          const usage = tokenUsage(step.usage)
          if (usage !== undefined) this.#usage = usage
        }
        if (event.event !== 'result' || !isRecord(event.result)) return
        off()
        if (event.result.status === 'SUCCESS') resolve()
        else reject(new Error(typeof event.result.error === 'string' ? event.result.error : 'agy turn failed'))
      })
    })
  }

  #handleInbound(message: RpcInbound, chunks: string[]): void {
    if (message.method === 'turn/completed' || message.method === 'turn/failed') {
      const failed = message.method === 'turn/failed' || (isRecord(message.params) && isRecord(message.params.turn) && message.params.turn.status === 'failed')
      this.#terminalOutcome = { failed }
      if (failed) this.#completion?.reject(new Error('code-agents turn failed'))
      else this.#completion?.resolve()
      return
    }
    if (message.method === 'item/reasoning/summaryTextDelta' || message.method === 'item/reasoning/textDelta' || message.method === 'item/plan/delta') {
      const text = textOf(message.params)
      if (text !== undefined) this.#observed.push({ type: 'reasoning', text })
      return
    }
    if (message.method === 'item/commandExecution/outputDelta' || message.method === 'item/fileChange/outputDelta' || message.method === 'item/mcpToolCall/progress') {
      const params = isRecord(message.params) ? message.params : {}
      const id = asString(params.itemId) ?? `tool:${this.#observed.length}`
      const name = message.method.includes('commandExecution') ? 'command' : message.method.includes('fileChange') ? 'file-change' : 'mcp-tool'
      const text = textOf(params) ?? asString(params.message) ?? ''
      this.#observed.push({ type: 'tool', id, name, arguments: text })
      return
    }
    if (message.method === 'account/rateLimits/updated') {
      const usage = tokenUsage(message.params)
      if (usage !== undefined) this.#usage = usage
      return
    }
    if (message.method === 'session/update') {
      const params = isRecord(message.params) ? message.params : {}
      const update = isRecord(params.update) ? params.update : params
      const kind = asString(update.sessionUpdate)
      if (kind === 'agent_message_chunk') {
        const text = textOf(update.content)
        if (text !== undefined) chunks.push(text)
      }
      return
    }
    if (message.id !== undefined) {
      if (message.method === 'session/request_permission') {
        const params = isRecord(message.params) ? message.params : {}
        const reason = textOf(params.reason) ?? textOf(params.command) ?? textOf(params.description)
        void this.#approval.request({ agent: this.#agent, toolName: 'Codex permission request', ...(reason === undefined ? {} : { reason }) }).then(outcome => {
          this.#process.respond(message.id!, { outcome: { outcome: outcome === 'allowed-once' ? 'approved' : 'cancelled' } })
        }).catch(() => { this.#process.respond(message.id!, { outcome: { outcome: 'cancelled' } }) })
        return
      }
      if (message.method === 'item/commandExecution/requestApproval' || message.method === 'item/fileChange/requestApproval') {
        const params = isRecord(message.params) ? message.params : {}
        const toolName = message.method.includes('fileChange') ? 'Codex file change' : 'Codex command'
        const reason = textOf(params.command) ?? textOf(params.reason)
        void this.#approval.request({ agent: this.#agent, toolName, ...(reason === undefined ? {} : { reason }) }).then(outcome => {
          this.#process.respond(message.id!, { decision: outcome === 'allowed-once' ? 'accept' : 'decline' })
        }).catch(() => { this.#process.respond(message.id!, { decision: 'decline' }) })
        return
      }
      this.#process.respondError(message.id, -32601, `Unsupported upstream request: ${message.method}`)
      return
    }
    if (message.method.includes('agentMessage') || message.method.includes('agent_message') || message.method === 'item/agentMessage/delta') {
      const text = textOf(message.params)
      if (text !== undefined) chunks.push(text)
    }
  }

  #extractId(value: unknown, key: string): string {
    if (!isRecord(value)) throw new Error(`code-agents: ${key} creation returned no id`)
    const candidate = value[key]
    if (isRecord(candidate) && typeof candidate.id === 'string') return candidate.id
    if (typeof value[`${key}Id`] === 'string') return value[`${key}Id`] as string
    if (typeof value.id === 'string') return value.id
    if (typeof value.sessionId === 'string') return value.sessionId
    throw new Error(`code-agents: ${key} creation returned no id`)
  }
}

export class CodeAgentsAdapter extends LlmAdapter {
  readonly #ctx: Context
  readonly #executables: Partial<Record<Backend, string>>
  readonly #agents = new Map<string, SessionState>()
  readonly #modelCache = new Map<string, { expiresAt: number; value?: readonly LlmModelInfo[]; pending?: Promise<readonly LlmModelInfo[]> }>()
  constructor(ctx: Context, executables: Partial<Record<Backend, string>>) { super(); this.#ctx = ctx; this.#executables = executables }

  providerInfo(provider: string): LlmProviderInfo { return { id: provider, name: provider === 'dsh-codex' ? 'Codex CLI' : 'Antigravity CLI' } }
  providerRetryPolicy(): ResolvedRetryPolicy { return NO_RETRY }
  async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const backend = backendFor(provider)
    const executable = backend === undefined ? undefined : this.#executables[backend]
    if (backend === undefined || executable === undefined) return []
    const cached = this.#modelCache.get(provider)
    if (cached?.pending !== undefined) return cached.pending
    if (cached?.value !== undefined && cached.expiresAt > Date.now()) return cached.value
    const fallback: readonly LlmModelInfo[] = [{ provider, id: 'default', name: this.providerInfo(provider).name, inputModalities: ['text'] }]
    const pending = this.#loadModels(provider, backend, executable).then(value => {
      const loaded = [fallback[0]!, ...value.filter(entry => entry.id !== 'default')]
      this.#modelCache.set(provider, { expiresAt: Date.now() + 60_000, value: loaded })
      return loaded
    }, () => {
      this.#modelCache.set(provider, { expiresAt: Date.now() + 60_000, value: fallback })
      return fallback
    })
    this.#modelCache.set(provider, { expiresAt: Date.now() + 60_000, value: fallback, pending })
    return pending
  }

  async #loadModels(provider: string, backend: Backend, executable: string): Promise<readonly LlmModelInfo[]> {
    if (false) {
      const result = await runProbe(this.#ctx.subprocess, [executable, 'models'], this.#cwdForProbe())
      return result.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean).flatMap(line => {
        const [rawId, ...name] = line.split(/\s{2,}/)
        const id = rawId?.trim()
        if (!id) return []
        return [{ provider, id, name: name.join('  ').trim() || id, inputModalities: ['text'] as const }]
      })
    }
    const appServer = new JsonLineProcess(this.#ctx.subprocess, [executable, 'app-server'], this.#cwdForProbe())
    try {
      await appServer.start()
      await appServer.request('initialize', { clientInfo: { name: 'dsh-code-agents', version: '0.1.0' }, capabilities: { experimentalApi: true } })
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
        return [{ provider, id, name: asString(source.displayName) ?? id, description: asString(source.description), inputModalities: Array.isArray(source.inputModalities) ? source.inputModalities.filter((x): x is 'text' | 'image' => x === 'text' || x === 'image') : ['text'], ...(efforts.length === 0 ? {} : { reasoning: { efforts, defaultEffort: asString(source.defaultReasoningEffort) } }) } as LlmModelInfo]
      })
    } finally { await appServer.close().catch(() => undefined) }
  }

  #cwdForProbe(): string { return process.cwd() }
  async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const entries = await this.listModels(provider)
    const selected = entries.find(entry => entry.id === model) ?? entries[0]
    if (selected === undefined) return { provider, id: model || 'default', name: this.providerInfo(provider).name, inputModalities: ['text'] }
    return model === 'default' ? { ...selected, id: 'default' } as LlmResolvedModelInfo : selected as LlmResolvedModelInfo
  }
  async prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
    return { model: await this.resolveModel(provider, model), stream: options => this.stream(options) }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const backend = backendFor(options.provider)
    if (backend === undefined) throw new Error(`code-agents: unsupported provider ${options.provider}`)
    const agent = this.#ctx.agents.currentInitiator() ?? (options.sessionId === undefined ? undefined : this.#ctx.agents.get(options.sessionId))
    if (agent === undefined) throw new Error('code-agents: model request has no owning agent')
    const cwd = this.#cwd(agent)
    const key = String(agent.id)
    let state = this.#agents.get(key)
    if (state === undefined || state.backend !== backend || state.cwd !== cwd) {
      if (state !== undefined) await state.session.close().catch(() => undefined)
      const executable = this.#executables[backend]
      if (executable === undefined) throw new Error(`code-agents: ${backend} CLI is not available`)
      let session!: BackendSession
       session = new BackendSession(this.#ctx, backend, agent, cwd, executable, () => { if (this.#agents.get(key)?.session === session) this.#agents.delete(key) })
      state = { backend, cwd, session, queue: Promise.resolve() }
      this.#agents.set(key, state)
    }
    const session = state.session
    let release!: () => void
    const previous = state.queue
    state.queue = new Promise(resolve => { release = resolve })
    await previous
    try { yield* session.prompt(newestPrompt(options.messages), options.signal, options.model, options.reasoningEffort) } finally { release() }
  }

  async disposeAgent(agentId: string): Promise<void> {
    const state = this.#agents.get(agentId)
    if (state === undefined) return
    this.#agents.delete(agentId)
    await state.session.close().catch(() => undefined)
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
