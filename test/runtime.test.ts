import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { approvalGranted } from '../src/runtime.ts'
import { ThreadStore } from '../src/thread-store.ts'
import { PACKAGE_VERSION } from '../src/version.ts'
import { collect, createAdapterHarness, options, sentMessages, waitFor } from './helpers.ts'

function tempThreadStore(t, now = Date.now) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-codex-runtime-store-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true }) })
  const filePath = join(dir, 'threads.json')
  writeFileSync(filePath, '{}\n')
  return new ThreadStore({ filePath, now })
}

function captureWarnings(t) {
  const warnings = []
  const original = console.warn
  console.warn = (...args) => { warnings.push(args.join(' ')) }
  t.after(() => { console.warn = original })
  return warnings
}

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

test('runtime ignores injected reminders and forwards the latest real user prompt', { timeout: 5000 }, async t => {
  const { adapter, fake } = createAdapterHarness(['models'])
  t.after(async () => { await adapter.close() })
  const chunks = await collect(adapter.stream(options('ignored', {
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'remember 7391' }] },
      { role: 'user', source: { kind: 'system-reminder' }, content: [{ type: 'text', text: 'injected reminder' }] },
    ],
  })))
  assert.equal(chunks.at(-1).type, 'finish')
  const turn = sentMessages(fake.spawns[0]).find(message => message.method === 'turn/start')
  assert.deepEqual(turn.params.input, [{ type: 'text', text: 'remember 7391' }])
})

test('runtime forwards text and images in order using a local attachment path', { timeout: 5000 }, async t => {
  const seen = []
  const attachments = {
    imageHostPath(ref) {
      seen.push(ref)
      return 'E:\\attachments\\picture.png'
    },
  }
  const { adapter, fake } = createAdapterHarness(['image-input'], undefined, { attachments })
  t.after(async () => { await adapter.close() })
  const chunks = await collect(adapter.stream(options('ignored', {
    messages: [{
      role: 'user',
      source: { kind: 'user' },
      content: [
        { type: 'text', text: 'describe this image' },
        { type: 'image', attachment: { attachmentId: 'att-png', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
      ],
    }],
  })))
  const turn = sentMessages(fake.spawns[0]).find(message => message.method === 'turn/start')
  assert.deepEqual(turn.params.input, [
    { type: 'text', text: 'describe this image' },
    { type: 'localImage', path: 'E:\\attachments\\picture.png' },
  ])
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'text:describe this image|localImage:path')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].attachmentId, 'att-png')
  assert.equal(chunks.at(-1).type, 'finish')
})

test('runtime forwards a pure image message without text as a data URL fallback', { timeout: 5000 }, async t => {
  const bytes = Uint8Array.from([137, 80, 78, 71])
  let reads = 0
  const attachments = {
    async readImage(ref) {
      reads += 1
      return { ref, data: bytes }
    },
  }
  const { adapter, fake } = createAdapterHarness(['image-input'], undefined, { attachments })
  t.after(async () => { await adapter.close() })
  const chunks = await collect(adapter.stream(options('ignored', {
    messages: [{
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'image', attachment: { attachmentId: 'att-pure', mediaType: 'image/png', bytes: 4, width: 1, height: 1 } }],
    }],
  })))
  const turn = sentMessages(fake.spawns[0]).find(message => message.method === 'turn/start')
  assert.deepEqual(turn.params.input, [{ type: 'image', url: `data:image/png;base64,${Buffer.from(bytes).toString('base64')}` }])
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'image:data')
  assert.equal(reads, 1)
  assert.equal(chunks.at(-1).type, 'finish')
})

test('runtime warns and skips unsupported image formats while keeping the text', { timeout: 5000 }, async t => {
  const warnings = captureWarnings(t)
  const attachments = { imageHostPath: () => 'E:\\attachments\\unsupported.bmp' }
  const { adapter, fake } = createAdapterHarness(['image-input'], undefined, { attachments })
  t.after(async () => { await adapter.close() })
  const chunks = await collect(adapter.stream(options('ignored', {
    messages: [{
      role: 'user',
      source: { kind: 'user' },
      content: [
        { type: 'text', text: 'see this image' },
        { type: 'image', attachment: { attachmentId: 'att-bmp', mediaType: 'image/bmp', bytes: 2, width: 1, height: 1 } },
      ],
    }],
  })))
  const turn = sentMessages(fake.spawns[0]).find(message => message.method === 'turn/start')
  assert.deepEqual(turn.params.input, [{ type: 'text', text: 'see this image' }])
  assert.equal(chunks.at(-1).type, 'finish')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /skipping unsupported image format image\/bmp/)
})

test('runtime rejects a pure image message when the only image format is unsupported', { timeout: 5000 }, async t => {
  const warnings = captureWarnings(t)
  const attachments = { imageHostPath: () => 'E:\\attachments\\unsupported.bmp' }
  const { adapter, fake } = createAdapterHarness(['image-input'], undefined, { attachments })
  t.after(async () => { await adapter.close() })
  await assert.rejects(
    collect(adapter.stream(options('ignored', {
      messages: [{
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'image', attachment: { attachmentId: 'att-bmp', mediaType: 'image/bmp', bytes: 2, width: 1, height: 1 } }],
      }],
    }))),
    /dsh-codex: no supported text or image input/,
  )
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /skipping unsupported image format image\/bmp/)
  assert.equal(fake.spawns.length, 0)
})

test('runtime propagates an abort raised while readImage is in flight', { timeout: 5000 }, async t => {
  const warnings = captureWarnings(t)
  const controller = new AbortController()
  const abortReason = new Error('cancelled during image read')
  let reads = 0
  const attachments = {
    async readImage() {
      reads += 1
      controller.abort(abortReason)
      throw abortReason
    },
  }
  const { adapter, fake } = createAdapterHarness(['image-input'], undefined, { attachments })
  t.after(async () => { await adapter.close() })
  await assert.rejects(
    collect(adapter.stream(options('ignored', {
      signal: controller.signal,
      messages: [{
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'image', attachment: { attachmentId: 'att-pure', mediaType: 'image/png', bytes: 4, width: 1, height: 1 } }],
      }],
    }))),
    error => {
      assert.equal(error, abortReason)
      return true
    },
  )
  assert.equal(reads, 1)
  assert.equal(warnings.length, 0)
  assert.equal(fake.spawns.length, 0)
})

test('runtime keeps images through the DSH LlmRuntime projection for the default model', { timeout: 10000 }, async t => {
  const attachments = { imageHostPath: () => 'E:\\attachments\\default-route.png' }
  const { adapter, fake } = createAdapterHarness(['image-input'], undefined, { attachments })
  const prepared = await adapter.prepareCall('dsh-codex', 'default')
  assert.ok(prepared.model.inputModalities?.includes('image'))
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  const dispose = llm.registerAdapter(['dsh-codex'], adapter)
  t.after(async () => { dispose(); await adapter.close() })
  const chunks = await collect(llm.stream({
    provider: 'dsh-codex',
    model: 'default',
    sessionId: 'agent-1',
    messages: [{
      role: 'user',
      source: { kind: 'user' },
      content: [
        { type: 'text', text: 'describe default route' },
        { type: 'image', attachment: { attachmentId: 'att-default', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
      ],
    }],
  }))
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'text:describe default route|localImage:path')
  const turns = fake.spawns.flatMap(spawn => sentMessages(spawn)).filter(message => message.method === 'turn/start')
  assert.equal(turns.length, 1)
  assert.deepEqual(turns[0].params.input, [
    { type: 'text', text: 'describe default route' },
    { type: 'localImage', path: 'E:\\attachments\\default-route.png' },
  ])
})

test('runtime warns and skips an image when attachment path resolution throws', { timeout: 5000 }, async t => {
  const warnings = captureWarnings(t)
  const attachments = { imageHostPath() { throw new Error('invalid attachment reference') } }
  const { adapter, fake } = createAdapterHarness(['image-input'], undefined, { attachments })
  t.after(async () => { await adapter.close() })
  const chunks = await collect(adapter.stream(options('ignored', {
    messages: [{
      role: 'user',
      source: { kind: 'user' },
      content: [
        { type: 'text', text: 'still send this text' },
        { type: 'image', attachment: { attachmentId: 'att-broken', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
      ],
    }],
  })))
  const turn = sentMessages(fake.spawns[0]).find(message => message.method === 'turn/start')
  assert.deepEqual(turn.params.input, [{ type: 'text', text: 'still send this text' }])
  assert.equal(chunks.at(-1).type, 'finish')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /failed to resolve attachment \(invalid attachment reference\)/)
})

test('runtime sends a placeholder for an offloaded image instead of forwarding bytes', { timeout: 5000 }, async t => {
  const attachments = { imageHostPath: () => 'E:\\attachments\\large.png' }
  const { adapter, fake } = createAdapterHarness(['image-input'], undefined, { attachments })
  t.after(async () => { await adapter.close() })
  await collect(adapter.stream(options('ignored', {
    messages: [{
      role: 'user',
      source: { kind: 'user' },
      content: [{
        type: 'image',
        offloaded: true,
        attachment: { attachmentId: 'attachment-1', mediaType: 'image/png', bytes: 3, width: 1, height: 1, name: 'large.png' },
      }],
    }],
  })))
  const turn = sentMessages(fake.spawns[0]).find(message => message.method === 'turn/start')
  assert.equal(turn.params.input.length, 1)
  assert.equal(turn.params.input[0].type, 'text')
  assert.match(turn.params.input[0].text, /image omitted to fit request image limits/)
  assert.match(turn.params.input[0].text, /large\.png.*attachment-1/)
  assert.match(turn.params.input[0].text, /Normalized copy/)
})

test('runtime reports Codex tool progress without executable tool-call blocks and keeps reasoning, text and usage', async t => {
  const { adapter } = createAdapterHarness(['tools'])
  t.after(async () => { await adapter.close() })
  const chunks = await collect(adapter.stream(options('tools')))
  const starts = chunks.filter(chunk => chunk.type === 'block-start')
  assert.equal(starts.filter(chunk => chunk.blockType === 'text').length, 1)
  assert.equal(starts.filter(chunk => chunk.blockType === 'reasoning').length, 4)
  assert.equal(starts.filter(chunk => chunk.blockType === 'tool-call').length, 0)
  assert.equal(chunks.filter(chunk => chunk.type === 'tool-call-delta').length, 0)
  const ends = chunks.filter(chunk => chunk.type === 'block-end')
  assert.equal(ends.filter(chunk => chunk.block.type === 'tool-call').length, 0)
  const reasoningEnds = ends.filter(chunk => chunk.block.type === 'reasoning')
  assert.equal(reasoningEnds.length, 4)

  const modelReasoning = reasoningEnds.find(chunk => chunk.block.text === 'think-more')
  assert.ok(modelReasoning)
  assert.deepEqual(
    chunks.filter(chunk => chunk.type === 'reasoning-delta' && chunk.index === modelReasoning.index).map(chunk => chunk.text),
    ['think-', 'more'],
  )
  const progressDeltas = heading => {
    const end = reasoningEnds.find(chunk => chunk.block.text.startsWith(heading))
    assert.ok(end, `missing tool progress block ${heading}`)
    return chunks.filter(chunk => chunk.type === 'reasoning-delta' && chunk.index === end.index).map(chunk => chunk.text)
  }
  assert.deepEqual(progressDeltas('[Codex command progress: cmd-1]\n'), [
    '[Codex command progress: cmd-1]\n',
    'line1\n',
    'line2\n',
  ])
  assert.deepEqual(progressDeltas('[Codex MCP tool progress: mcp-2]\n'), [
    '[Codex MCP tool progress: mcp-2]\n',
    'progress',
  ])
  assert.deepEqual(progressDeltas('[Codex file change progress: file-3]\n'), [
    '[Codex file change progress: file-3]\n',
    'edited\n',
  ])
  assert.deepEqual(reasoningEnds.map(chunk => chunk.block.text), [
    'think-more',
    '[Codex command progress: cmd-1]\nline1\nline2\n',
    '[Codex MCP tool progress: mcp-2]\nprogress',
    '[Codex file change progress: file-3]\nedited\n',
  ])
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

test('runtime initializes app-server with the shared Codex client identity', async t => {
  const { adapter, fake } = createAdapterHarness(['models'])
  t.after(async () => { await adapter.close() })

  await adapter.listModels('dsh-codex')
  assert.equal(fake.spawns.length, 1)
  const catalogInitialize = sentMessages(fake.spawns[0]).find(message => message.method === 'initialize')
  assert.ok(catalogInitialize)
  assert.deepEqual(catalogInitialize.params.clientInfo, { name: 'codex_cli_rs', version: PACKAGE_VERSION })

  await collect(adapter.stream(options('hello')))
  assert.equal(fake.spawns.length, 2)
  const sessionInitialize = sentMessages(fake.spawns[1]).find(message => message.method === 'initialize')
  assert.ok(sessionInitialize)
  assert.deepEqual(sessionInitialize.params.clientInfo, { name: 'codex_cli_rs', version: PACKAGE_VERSION })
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

test('runtime surfaces the upstream error message when a turn fails', { timeout: 5000 }, async t => {
  const { adapter } = createAdapterHarness(['fail-with-reason'])
  t.after(async () => { await adapter.close() })
  await assert.rejects(collect(adapter.stream(options('fail with reason'))), error => {
    assert.equal(error.message, 'dsh-codex turn failed: model quota exceeded')
    return true
  })
})

test('runtime resumes the saved native thread after an adapter restart', { timeout: 5000 }, async t => {
  const times = [1000, 2000]
  const store = tempThreadStore(t, () => times.shift() ?? 2000)
  const first = createAdapterHarness(['models'], undefined, { threadStore: store })
  t.after(async () => { await first.adapter.close() })
  await collect(first.adapter.stream(options('first process')))
  const saved = store.get('agent-1')
  assert.match(saved.threadId, /^thread-/)
  assert.equal(saved.cwd, process.cwd())
  assert.equal(saved.updatedAt, 1000)
  await first.adapter.close()
  assert.deepEqual(store.get('agent-1'), saved)

  const second = createAdapterHarness(['models'], undefined, { threadStore: store })
  t.after(async () => { await second.adapter.close() })
  const chunks = await collect(second.adapter.stream(options('second process')))
  assert.equal(chunks.at(-1).type, 'finish')
  assert.equal(second.fake.spawns.length, 1)
  const messages = sentMessages(second.fake.spawns[0])
  assert.deepEqual(messages.filter(message => message.method === 'thread/resume').map(message => message.params), [
    { threadId: saved.threadId, cwd: process.cwd() },
  ])
  assert.equal(messages.some(message => message.method === 'thread/start'), false)
  assert.equal(messages.find(message => message.method === 'turn/start').params.threadId, saved.threadId)
  assert.deepEqual(store.get('agent-1'), { threadId: saved.threadId, cwd: process.cwd(), updatedAt: 2000 })
})

test('runtime uses the saved threadId when a successful resume response omits the thread id', { timeout: 5000 }, async t => {
  const store = tempThreadStore(t)
  const first = createAdapterHarness(['models'], undefined, { threadStore: store })
  t.after(async () => { await first.adapter.close() })
  await collect(first.adapter.stream(options('create before minimal resume')))
  const saved = store.get('agent-1')
  await first.adapter.close()

  const second = createAdapterHarness(['resume-without-id'], undefined, { threadStore: store })
  t.after(async () => { await second.adapter.close() })
  const chunks = await collect(second.adapter.stream(options('resume without returned id')))
  assert.equal(chunks.at(-1).type, 'finish')
  const messages = sentMessages(second.fake.spawns[0])
  assert.equal(messages.some(message => message.method === 'thread/start'), false)
  assert.equal(messages.find(message => message.method === 'thread/resume').params.threadId, saved.threadId)
  assert.equal(messages.find(message => message.method === 'turn/start').params.threadId, saved.threadId)
  assert.equal(store.get('agent-1')?.threadId, saved.threadId)
})

test('runtime falls back to thread/start when resume fails and overwrites the mapping', { timeout: 5000 }, async t => {
  const times = [1000, 2000]
  const store = tempThreadStore(t, () => times.shift() ?? 2000)
  const warnings = captureWarnings(t)
  const first = createAdapterHarness(['models'], undefined, { threadStore: store })
  t.after(async () => { await first.adapter.close() })
  await collect(first.adapter.stream(options('create before failure')))
  await first.adapter.close()
  const saved = store.get('agent-1')

  const second = createAdapterHarness(['resume-fail'], undefined, { threadStore: store })
  t.after(async () => { await second.adapter.close() })
  const chunks = await collect(second.adapter.stream(options('resume should fall back')))
  assert.equal(chunks.at(-1).type, 'finish')
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'OK')
  const messages = sentMessages(second.fake.spawns[0])
  const resumeIndex = messages.findIndex(message => message.method === 'thread/resume')
  const startIndex = messages.findIndex(message => message.method === 'thread/start')
  const turnIndex = messages.findIndex(message => message.method === 'turn/start')
  assert.ok(resumeIndex >= 0 && resumeIndex < startIndex && startIndex < turnIndex)
  assert.equal(messages[resumeIndex].params.threadId, saved.threadId)
  const replacementId = messages[turnIndex].params.threadId
  assert.notEqual(replacementId, saved.threadId)
  assert.deepEqual(store.get('agent-1'), { threadId: replacementId, cwd: process.cwd(), updatedAt: 2000 })
  assert.ok(warnings.some(warning => warning.includes('thread/resume failed')))
})

test('runtime starts a fresh thread and updates the mapping when cwd changes', { timeout: 5000 }, async t => {
  const store = tempThreadStore(t)
  const { adapter, fake, agent } = createAdapterHarness(['models'], undefined, { threadStore: store })
  t.after(async () => { await adapter.close() })
  await collect(adapter.stream(options('first cwd')))
  const firstThreadId = store.get('agent-1')?.threadId

  const changedCwd = join(process.cwd(), 'test')
  agent.session.header.cwd = changedCwd
  await collect(adapter.stream(options('second cwd')))
  assert.equal(fake.spawns.length, 2)
  const messages = sentMessages(fake.spawns[1])
  assert.equal(messages.some(message => message.method === 'thread/resume'), false)
  const start = messages.find(message => message.method === 'thread/start')
  assert.deepEqual(start.params, { cwd: changedCwd })
  const turn = messages.find(message => message.method === 'turn/start')
  assert.notEqual(turn.params.threadId, firstThreadId)
  const updated = store.get('agent-1')
  assert.equal(updated?.threadId, turn.params.threadId)
  assert.equal(updated?.cwd, changedCwd)
})

test('runtime resumes the thread after its app-server exits unexpectedly', { timeout: 5000 }, async t => {
  const store = tempThreadStore(t)
  const { adapter, fake } = createAdapterHarness(['models', 'models'], undefined, { threadStore: store })
  t.after(async () => { await adapter.close() })
  await collect(adapter.stream(options('before crash')))
  const saved = store.get('agent-1')
  fake.spawns[0].handle.terminate()
  await fake.spawns[0].handle.waitForExit()
  await new Promise(resolve => setImmediate(resolve))

  const chunks = await collect(adapter.stream(options('after crash')))
  assert.equal(chunks.at(-1).type, 'finish')
  assert.equal(fake.spawns.length, 2)
  const messages = sentMessages(fake.spawns[1])
  assert.deepEqual(messages.filter(message => message.method === 'thread/resume').map(message => message.params), [
    { threadId: saved.threadId, cwd: process.cwd() },
  ])
  assert.equal(messages.some(message => message.method === 'thread/start'), false)
  assert.equal(messages.find(message => message.method === 'turn/start').params.threadId, saved.threadId)
})

test('disposeAgent removes the persisted mapping and the next request starts a fresh thread', { timeout: 5000 }, async t => {
  const store = tempThreadStore(t)
  const { adapter, fake } = createAdapterHarness(['models', 'models'], undefined, { threadStore: store })
  t.after(async () => { await adapter.close() })
  await collect(adapter.stream(options('before dispose')))
  const saved = store.get('agent-1')

  await adapter.disposeAgent('agent-1')
  assert.equal(store.get('agent-1'), undefined)
  assert.equal(new ThreadStore({ filePath: store.filePath }).get('agent-1'), undefined)
  await collect(adapter.stream(options('after dispose')))
  assert.equal(fake.spawns.length, 2)
  assert.equal(sentMessages(fake.spawns[1]).some(message => message.method === 'thread/resume'), false)
  assert.ok(sentMessages(fake.spawns[1]).some(message => message.method === 'thread/start'))
  assert.notEqual(store.get('agent-1')?.threadId, saved.threadId)
})

test('runtime drains 160 distinct tool progress items and finishes when the consumer is paused', { timeout: 5000 }, async t => {
  const { adapter, fake } = createAdapterHarness(['many-tool-progress'])
  t.after(async () => { await adapter.close() })
  const chunks = []
  for await (const chunk of adapter.stream(options('many tool blocks'))) {
    chunks.push(chunk)
    if (chunks.length === 1) {
      assert.equal(chunk.type, 'block-start')
      await waitFor(() => fake.spawns[0]?.sent.length === 4, 3000, 'turn/start')
    }
  }
  const ends = chunks.filter(chunk => chunk.type === 'block-end')
  assert.equal(ends.length, 160)
  for (let n = 1; n <= 160; n += 1) {
    const block = ends[n - 1]?.type === 'block-end' ? ends[n - 1].block : undefined
    assert.equal(block?.type === 'reasoning' ? block.text : '', `[Codex command progress: cmd-${n}]\ntool-${n}\n`)
  }
  assert.deepEqual(chunks.find(chunk => chunk.type === 'usage'), { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } })
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(fake.spawns.length, 1)
})

test('runtime rejects non-codex presets before creating a session', async t => {
  for (const preset of ['ptc', undefined]) {
    const { adapter, fake, presetContext, threadStore, agent } = createAdapterHarness(['models'], undefined, { preset })
    t.after(async () => { await adapter.close() })
    assert.equal(presetContext.composedPreset(agent.ctx), preset)
    await assert.rejects(collect(adapter.stream(options('wrong preset'))), {
      message: 'dsh-codex: provider dsh-codex is available only to the codex preset',
    })
    assert.equal(fake.spawns.length, 0)
    assert.equal(threadStore.get('agent-1'), undefined)
  }
})

test('runtime rechecks the preset before reusing an existing session', async t => {
  const harness = createAdapterHarness(['models'])
  const { adapter, fake, presetContext: presets, threadStore } = harness
  t.after(async () => { await adapter.close() })
  assert.equal((await collect(adapter.stream(options('first turn')))).at(-1)?.type, 'finish')
  assert.equal(fake.spawns.length, 1)
  const saved = threadStore.get('agent-1')
  for (const preset of ['ptc', undefined]) {
    presets.composedPreset = value => { assert.equal(value, harness.agent.ctx); return preset }
    await assert.rejects(collect(adapter.stream(options('wrong preset'))), {
      message: 'dsh-codex: provider dsh-codex is available only to the codex preset',
    })
    assert.equal(fake.spawns.length, 1)
    assert.equal(sentMessages(fake.spawns[0]).filter(message => message.method === 'turn/start').length, 1)
    assert.deepEqual(threadStore.get('agent-1'), saved)
  }
})

test('runtime drains 1366 tool blocks without overflowing and preserves terminal frames at full capacity', { timeout: 5000 }, async t => {
  const { adapter, fake } = createAdapterHarness(['capacity-tool-progress'])
  t.after(async () => { await adapter.close() })
  const iterator = adapter.stream(options('full queue'))[Symbol.asyncIterator]()
  const first = await iterator.next()
  assert.equal(first.value?.type, 'block-start')
  await waitFor(() => fake.spawns[0]?.sent.length === 4, 3000, 'turn/start')
  fake.spawns[0].prepareQueue()
  await waitFor(() => fake.spawns[0].flushed(), 3000, 'terminal frames received')
  // Only the first chunk was consumed; the final tool output arrived with completion.
  const chunks = []
  for (let next = first; !next.done; next = await iterator.next()) chunks.push(next.value)
  // The initial and last tool content coalesced at capacity, leaving room for every block-end.
  assert.equal(chunks.length, 5465)
  const ends = chunks.filter(chunk => chunk.type === 'block-end')
  assert.equal(ends.length, 1366)
  assert.equal(ends[0]?.block.type === 'reasoning' ? ends[0].block.text : '', '[Codex command progress: cmd-1]\ntool-1\n')
  const last = ends.at(-1)
  assert.equal(last?.block.type === 'reasoning' ? last.block.text : '', '[Codex command progress: cmd-1366]\ntool-1366\n')
  assert.deepEqual(chunks.find(chunk => chunk.type === 'usage'), { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } })
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(fake.spawns.length, 1)
})

test('runtime rejects a new tool block after the queue reaches 4096 chunks', { timeout: 5000 }, async t => {
  const { adapter, fake } = createAdapterHarness(['overflow-tool-progress'])
  t.after(async () => { await adapter.close() })
  const iterator = adapter.stream(options('queue overflow'))[Symbol.asyncIterator]()
  const first = await iterator.next()
  assert.equal(first.value?.type, 'block-start')
  await waitFor(() => fake.spawns[0]?.sent.length === 4, 3000, 'turn/start')
  fake.spawns[0].prepareQueue()
  await waitFor(() => fake.spawns[0].flushed(), 3000, 'completion received')
  const received = []
  await assert.rejects(async () => {
    for (let next = first; !next.done; next = await iterator.next()) received.push(next.value)
  }, { message: 'dsh-codex: stream queue overflow' })
  assert.equal(received.length, 4097)
})

test('runtime resolves agentPresets from the injected context getter', async t => {
  const { adapter, fake, agent, context } = createAdapterHarness(['models'], undefined, {}, ctx => {
    delete ctx.agentPresets
    ctx.get = name => name === 'agentPresets' ? { composedPreset: value => {
      assert.equal(value, agent.ctx)
      return 'ptc'
    } } : undefined
    return ctx
  })
  t.after(async () => { await adapter.close() })
  assert.equal(context.agentPresets, undefined)
  await assert.rejects(collect(adapter.stream(options('wrong preset'))), {
    message: 'dsh-codex: provider dsh-codex is available only to the codex preset',
  })
  assert.equal(fake.spawns.length, 0)
})
