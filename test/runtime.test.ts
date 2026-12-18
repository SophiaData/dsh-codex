import assert from 'node:assert/strict'
import test from 'node:test'
import { approvalGranted } from '../src/runtime.ts'
import { collect, createAdapterHarness, options, sentMessages, waitFor } from './helpers.ts'

test('runtime streams text deltas before the turn completes', { timeout: 5000 }, async t => {
  const { adapter, fake } = createAdapterHarness(['stream'])
  t.after(async () => { await adapter.close() })
  const iterator = adapter.stream(options('stream please'))[Symbol.asyncIterator]()
  const chunks = []
  while (!chunks.some(chunk => chunk.type === 'text-delta')) {
    const next = await iterator.next()
    assert.equal(next.done, false)
    chunks.push(next.value)
  }
  assert.equal(chunks.find(chunk => chunk.type === 'text-delta').text, '第一段')
  assert.equal(chunks.some(chunk => chunk.type === 'finish'), false)
  fake.spawns[0].child.stdin.write(`${JSON.stringify({ method: 'fake/release' })}\n`)
  while (true) {
    const next = await iterator.next()
    if (next.done) break
    chunks.push(next.value)
  }
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), '第一段第二段')
  assert.equal(chunks.at(-1).type, 'finish')
})

test('runtime aggregates tool output by itemId and streams reasoning, text and usage', async t => {
  const { adapter } = createAdapterHarness(['tools'])
  t.after(async () => { await adapter.close() })
  const chunks = await collect(adapter.stream(options('tools')))
  const starts = chunks.filter(chunk => chunk.type === 'block-start')
  assert.equal(starts.filter(chunk => chunk.blockType === 'text').length, 1)
  assert.equal(starts.filter(chunk => chunk.blockType === 'reasoning').length, 1)
  const toolStarts = starts.filter(chunk => chunk.blockType === 'tool-call')
  assert.equal(toolStarts.length, 2)
  const toolDeltas = chunks.filter(chunk => chunk.type === 'tool-call-delta')
  const commandDeltas = toolDeltas.filter(chunk => chunk.id === 'cmd-1')
  assert.equal(commandDeltas.length, 2)
  assert.deepEqual(commandDeltas.map(chunk => chunk.argumentsDelta), ['line1\n', 'line2\n'])
  assert.equal(new Set(commandDeltas.map(chunk => chunk.index)).size, 1)
  assert.ok(commandDeltas.every(chunk => chunk.name === 'command'))
  const mcpDeltas = toolDeltas.filter(chunk => chunk.id === 'mcp-2')
  assert.equal(mcpDeltas.length, 1)
  assert.equal(mcpDeltas[0].argumentsDelta, 'progress')
  const toolEnds = chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.equal(toolEnds.length, 2)
  assert.equal(toolEnds.find(chunk => chunk.block.id === 'cmd-1').block.arguments, 'line1\nline2\n')
  assert.equal(toolEnds.find(chunk => chunk.block.id === 'mcp-2').block.arguments, 'progress')
  assert.equal(chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text).join(''), 'think-more')
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'hello world')
  const usageIndex = chunks.findIndex(chunk => chunk.type === 'usage')
  assert.deepEqual(chunks[usageIndex].usage, { inputTokens: 3, outputTokens: 2 })
  assert.equal(chunks.at(-1).type, 'finish')
  assert.ok(usageIndex >= 0 && usageIndex < chunks.length - 1)
})

test('runtime passes the inherited environment to model catalog discovery', async t => {
  const marker = 'DSH_CODEX_TEST_ENV_MARKER'
  const previous = process.env[marker]
  process.env[marker] = 'preserved'
  const { adapter, fake } = createAdapterHarness(['models'])
  t.after(async () => {
    if (previous === undefined) delete process.env[marker]
    else process.env[marker] = previous
    await adapter.close()
  })
  const models = await adapter.listModels('dsh-codex')
  assert.deepEqual(models.map(model => model.id), ['default', 'gpt-6-astra'])
  assert.equal(fake.spawns.length, 1)
  assert.deepEqual(fake.spawns[0].options.argv, ['fake-codex', 'app-server'])
  assert.equal(fake.spawns[0].options.env?.[marker], 'preserved')
  assert.equal(models.find(model => model.id === 'gpt-6-astra').reasoning.efforts.length, 2)
})

test('runtime does not cache the fallback after a failed model catalog request', async t => {
  const { adapter, fake } = createAdapterHarness(['model-fail', 'models'])
  t.after(async () => { await adapter.close() })
  const first = await adapter.listModels('dsh-codex')
  assert.deepEqual(first.map(model => model.id), ['default'])
  const second = await adapter.listModels('dsh-codex')
  assert.deepEqual(second.map(model => model.id), ['default', 'gpt-6-astra'])
  assert.equal(fake.spawns.length, 2)
})

test('approval mapping covers every legal ApprovalOutcome', () => {
  assert.equal(approvalGranted('allowed-once'), true)
  assert.equal(approvalGranted('rejected'), false)
  assert.equal(approvalGranted('cancelled'), false)
  assert.equal(approvalGranted('unavailable'), false)
})

test('runtime passes the turn signal to approval and maps allowed-once to accept', async t => {
  const { adapter, fake, approvals } = createAdapterHarness(['approval-command'])
  t.after(async () => { await adapter.close() })
  const controller = new AbortController()
  const chunks = await collect(adapter.stream(options('approve', { signal: controller.signal })))
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].signal, controller.signal)
  assert.equal(approvals[0].reason, 'echo ok')
  const response = sentMessages(fake.spawns[0]).find(message => message.id === 900 && message.result && 'decision' in message.result)
  assert.deepEqual(response.result, { decision: 'accept' })
  assert.equal(chunks.at(-1).type, 'finish')
})

test('runtime maps rejected command approval to decline', async t => {
  const { adapter, fake } = createAdapterHarness(['approval-command'], () => Promise.resolve('rejected'))
  t.after(async () => { await adapter.close() })
  await collect(adapter.stream(options('decline')))
  const response = sentMessages(fake.spawns[0]).find(message => message.id === 900 && message.result && 'decision' in message.result)
  assert.deepEqual(response.result, { decision: 'decline' })
})

test('runtime maps allowed-once session permission to approved', async t => {
  const { adapter, fake, approvals } = createAdapterHarness(['approval-permission'])
  t.after(async () => { await adapter.close() })
  await collect(adapter.stream(options('permission')))
  assert.equal(approvals[0].reason, '测试权限')
  const response = sentMessages(fake.spawns[0]).find(message => message.id === 901 && message.result)
  assert.deepEqual(response.result, { outcome: { outcome: 'approved' } })
})

test('runtime cancels a pending approval when the turn signal aborts', { timeout: 5000 }, async t => {
  const { adapter, fake, approvals } = createAdapterHarness(['approval-command'], request => new Promise(resolve => {
    request.signal?.addEventListener('abort', () => resolve('cancelled'), { once: true })
  }))
  t.after(async () => { await adapter.close() })
  const controller = new AbortController()
  const iterator = adapter.stream(options('cancel approval', { signal: controller.signal }))[Symbol.asyncIterator]()
  const pending = iterator.next()
  await waitFor(() => approvals.length === 1, 2000, 'approval request')
  assert.equal(approvals[0].signal, controller.signal)
  controller.abort(new Error('user cancelled'))
  await assert.rejects(pending, /user cancelled/)
  const response = await waitFor(() => sentMessages(fake.spawns[0]).find(message => message.id === 900 && message.result && 'decision' in message.result), 2000, 'decline response')
  assert.deepEqual(response.result, { decision: 'decline' })
})

test('runtime yields partial text then fails cleanly and recovers on the next turn', { timeout: 5000 }, async t => {
  const { adapter } = createAdapterHarness(['fail-once'])
  t.after(async () => { await adapter.close() })
  const firstChunks = []
  await assert.rejects(async () => {
    for await (const chunk of adapter.stream(options('fail first'))) firstChunks.push(chunk)
  }, /dsh-codex turn failed/)
  assert.equal(firstChunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'partial')
  const second = await collect(adapter.stream(options('recover second')))
  assert.equal(second.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'recovered')
  assert.equal(second.at(-1).type, 'finish')
})
