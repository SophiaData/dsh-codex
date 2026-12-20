import { randomUUID } from 'node:crypto'
import readline from 'node:readline'

const scenario = process.env.DSH_CODEX_FAKE_SCENARIO ?? 'models'
const input = readline.createInterface({ input: process.stdin })
const pendingServerRequests = new Map()
let releaseStream
const streamReleased = new Promise(resolve => { releaseStream = resolve })
let turnCount = 0

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}
function event(method, params) {
  send({ jsonrpc: '2.0', method, params })
}
function completeTurn(turnId = `turn-${turnCount}`) {
  event('turn/completed', { turn: { id: turnId, status: 'completed' } })
}
function modelList(id) {
  if (scenario === 'model-fail') {
    send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'temporary model catalog failure' } })
    return
  }
  send({
    jsonrpc: '2.0',
    id,
    result: {
      data: [{
        id: 'gpt-6-astra',
        model: 'gpt-6-astra',
        displayName: 'GPT-6 Astra',
        description: 'test model',
        inputModalities: ['text', 'image'],
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: 'low' },
          { reasoningEffort: 'high', description: 'high' },
        ],
        defaultReasoningEffort: 'high',
      }],
    },
  })
}

input.on('line', line => {
  if (!line.trim()) return
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message.method === 'fake/release') { releaseStream(); return }
  if (message.method === undefined && message.id !== undefined) {
    const onResponse = pendingServerRequests.get(message.id)
    if (onResponse !== undefined) {
      pendingServerRequests.delete(message.id)
      onResponse(message.result)
    }
    return
  }
  if (message.method === 'turn/interrupt') {
    if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, result: {} })
    return
  }
  if (message.id === undefined) return
  const { id, method, params } = message
  switch (method) {
    case 'initialize':
      send({ jsonrpc: '2.0', id, result: {} })
      break
    case 'thread/start':
      send({ jsonrpc: '2.0', id, result: { thread: { id: `thread-${randomUUID()}`, cwd: params?.cwd ?? null, turns: [] } } })
      break
    case 'thread/resume': {
      if (scenario === 'resume-fail') {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'thread not found' } })
        break
      }
      const threadId = params?.threadId
      if (typeof threadId !== 'string' || threadId.length === 0) {
        send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'invalid threadId' } })
        break
      }
      if (scenario === 'resume-without-id') {
        send({ jsonrpc: '2.0', id, result: { cwd: params?.cwd ?? null, model: 'gpt-6-astra', modelProvider: 'codexfree' } })
        break
      }
      send({ jsonrpc: '2.0', id, result: { thread: { id: threadId, cwd: params?.cwd ?? null, turns: [] }, cwd: params?.cwd ?? null, model: 'gpt-6-astra', modelProvider: 'codexfree' } })
      break
    }
    case 'model/list':
      modelList(id)
      break
    case 'account/rateLimits/read':
      send({ jsonrpc: '2.0', id, result: { rateLimits: { status: 'ok' } } })
      break
    case 'turn/start': {
      turnCount += 1
      send({ jsonrpc: '2.0', id, result: { turn: { id: `turn-${turnCount}` } } })
      if (scenario === 'stream') {
        event('item/agentMessage/delta', { delta: '第一段' })
        void streamReleased.then(() => {
          event('item/agentMessage/delta', { delta: '第二段' })
          completeTurn()
        })
      } else if (scenario === 'tools') {
        event('item/reasoning/summaryTextDelta', { delta: 'think-' })
        event('item/commandExecution/outputDelta', { itemId: 'cmd-1', delta: 'line1\n' })
        event('item/agentMessage/delta', { delta: 'hello ' })
        event('item/reasoning/summaryTextDelta', { delta: 'more' })
        event('item/commandExecution/outputDelta', { itemId: 'cmd-1', delta: 'line2\n' })
        event('item/mcpToolCall/progress', { itemId: 'mcp-2', message: 'progress' })
        event('item/fileChange/outputDelta', { itemId: 'file-3', delta: 'edited\n' })
        event('item/agentMessage/delta', { delta: 'world' })
        event('account/rateLimits/updated', { inputTokens: 3, outputTokens: 2 })
        completeTurn()
      } else if (scenario === 'many-tool-progress') {
        for (let n = 1; n <= 160; n += 1) {
          event('item/commandExecution/outputDelta', { itemId: `cmd-${n}`, delta: `tool-${n}\n` })
        }
        event('account/rateLimits/updated', { inputTokens: 3, outputTokens: 2 })
        completeTurn()
      } else if (scenario === 'capacity-tool-progress') {
        for (let n = 1; n <= 1366; n += 1) {
          event('item/commandExecution/outputDelta', { itemId: `cmd-${n}`, delta: `tool-${n}\n` })
        }
        event('account/rateLimits/updated', { inputTokens: 3, outputTokens: 2 })
        completeTurn()
      } else if (scenario === 'overflow-tool-progress') {
        for (let n = 1; n <= 1367; n += 1) {
          event('item/commandExecution/outputDelta', { itemId: `cmd-${n}`, delta: `tool-${n}\n` })
        }
        completeTurn()
      } else if (scenario === 'image-input') {
        const input = Array.isArray(params?.input) ? params.input : []
        const summary = input.map(part => {
          if (part?.type === 'text') return `text:${part.text}`
          if (part?.type === 'localImage') return `localImage:${typeof part.path === 'string' && part.path.length > 0 ? 'path' : 'missing'}`
          if (part?.type === 'image') return `image:${typeof part.url === 'string' && part.url.startsWith('data:image/') ? 'data' : 'url'}`
          return `other:${String(part?.type)}`
        }).join('|')
        event('item/agentMessage/delta', { delta: summary })
        completeTurn()
      } else if (scenario === 'approval-command') {
        pendingServerRequests.set(900, () => { completeTurn() })
        send({ jsonrpc: '2.0', id: 900, method: 'item/commandExecution/requestApproval', params: { command: 'echo ok' } })
      } else if (scenario === 'approval-permission') {
        pendingServerRequests.set(901, () => { completeTurn() })
        send({ jsonrpc: '2.0', id: 901, method: 'session/request_permission', params: { reason: '测试权限', command: 'echo ok' } })
      } else if (scenario === 'fail-with-reason') {
        event('item/agentMessage/delta', { delta: 'partial' })
        event('turn/failed', { turn: { id: `turn-${turnCount}`, status: 'failed', error: { message: 'model quota exceeded' } } })
      } else if (scenario === 'fail-once' && turnCount === 1) {
        event('item/agentMessage/delta', { delta: 'partial' })
        event('turn/failed', { turn: { id: `turn-${turnCount}`, status: 'failed' } })
      } else if (scenario === 'fail-once') {
        event('item/agentMessage/delta', { delta: 'recovered' })
        completeTurn()
      } else {
        event('item/agentMessage/delta', { delta: 'OK' })
        completeTurn()
      }
      break
    }
    default:
      if (message.id !== undefined) send({ jsonrpc: '2.0', id, result: {} })
      break
  }
})
