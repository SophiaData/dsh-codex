import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { defaultThreadStorePath, MAX_THREAD_RECORDS, ThreadStore } from '../src/thread-store.ts'

function tempFile(t, name = 'threads.json') {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-codex-store-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true }) })
  return { dir, file: join(dir, name) }
}

function captureWarnings(t) {
  const warnings = []
  const original = console.warn
  console.warn = (...args) => { warnings.push(args.join(' ')) }
  t.after(() => { console.warn = original })
  return warnings
}

test('default thread store path lives under the DSH home, not the workspace', () => {
  const path = defaultThreadStorePath({ DSH_HOME: join('E:', 'custom-dsh-home') })
  assert.equal(path, join('E:', 'custom-dsh-home', 'dsh-codex', 'threads.json'))
  assert.notEqual(path, join(process.cwd(), 'dsh-codex', 'threads.json'))
})

test('thread store default capacity keeps the newest 500 mappings', t => {
  const { file } = tempFile(t)
  const records = {}
  for (let index = 1; index <= 502; index += 1) {
    records[`agent-${index}`] = { threadId: `thread-${index}`, cwd: `E:\\work\\${index}`, updatedAt: index }
  }
  writeFileSync(file, JSON.stringify(records), 'utf8')
  const store = new ThreadStore({ filePath: file })
  assert.equal(MAX_THREAD_RECORDS, 500)
  assert.equal(store.get('agent-1'), undefined)
  assert.equal(store.get('agent-2'), undefined)
  assert.deepEqual(store.get('agent-3'), { threadId: 'thread-3', cwd: 'E:\\work\\3', updatedAt: 3 })
  assert.deepEqual(store.get('agent-502'), { threadId: 'thread-502', cwd: 'E:\\work\\502', updatedAt: 502 })
})

test('thread store persists only agent mappings with threadId, cwd and updatedAt atomically', async t => {
  const { dir, file } = tempFile(t)
  const store = new ThreadStore({ filePath: file, now: () => 12345 })
  await store.set('agent-1', 'thread-a', 'E:\\work\\demo')
  await store.set('agent-2', 'thread-b', 'E:\\work\\other')
  assert.deepEqual(store.get('agent-1'), { threadId: 'thread-a', cwd: 'E:\\work\\demo', updatedAt: 12345 })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    'agent-1': { threadId: 'thread-a', cwd: 'E:\\work\\demo', updatedAt: 12345 },
    'agent-2': { threadId: 'thread-b', cwd: 'E:\\work\\other', updatedAt: 12345 },
  })
  assert.deepEqual(readdirSync(dir), ['threads.json'])
  const reloaded = new ThreadStore({ filePath: file })
  assert.deepEqual(reloaded.get('agent-2'), { threadId: 'thread-b', cwd: 'E:\\work\\other', updatedAt: 12345 })
})

test('thread store degrades on missing or corrupt files and can persist again', async t => {
  const { dir, file } = tempFile(t)
  const warnings = captureWarnings(t)
  const missing = new ThreadStore({ filePath: file })
  assert.equal(missing.get('agent-1'), undefined)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /starting with an empty mapping/)
  writeFileSync(file, '{broken json', 'utf8')
  const corrupt = new ThreadStore({ filePath: file })
  assert.equal(corrupt.get('agent-1'), undefined)
  assert.equal(warnings.length, 2)
  assert.match(warnings[1], /starting with an empty mapping/)
  await corrupt.set('agent-1', 'thread-recovered', 'E:\\work\\recovered')
  const recovered = new ThreadStore({ filePath: file }).get('agent-1')
  assert.equal(recovered.threadId, 'thread-recovered')
  assert.equal(recovered.cwd, 'E:\\work\\recovered')
  assert.equal(typeof recovered.updatedAt, 'number')
  assert.deepEqual(readdirSync(dir), ['threads.json'])
})

test('thread store ignores malformed records and keeps only the newest configured capacity', async t => {
  const { file } = tempFile(t)
  writeFileSync(file, JSON.stringify({
    'invalid-shape': { threadId: 'x' },
    'oldest': { threadId: 't1', cwd: 'E:\\one', updatedAt: 10, extra: 'not persisted' },
    'middle': { threadId: 't2', cwd: 'E:\\two', updatedAt: 20 },
    'newest': { threadId: 't3', cwd: 'E:\\three', updatedAt: 30 },
  }), 'utf8')
  const warnings = captureWarnings(t)
  const store = new ThreadStore({ filePath: file, maxEntries: 2 })
  assert.equal(store.get('invalid-shape'), undefined)
  assert.equal(store.get('oldest'), undefined)
  assert.deepEqual(store.get('middle'), { threadId: 't2', cwd: 'E:\\two', updatedAt: 20 })
  assert.deepEqual(store.get('newest'), { threadId: 't3', cwd: 'E:\\three', updatedAt: 30 })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /ignored 1 invalid thread mapping/)
  let clock = 100
  const writer = new ThreadStore({ filePath: file, maxEntries: 2, now: () => ++clock })
  await writer.set('agent-a', 'ta', 'E:\\a')
  await writer.set('agent-b', 'tb', 'E:\\b')
  await writer.set('agent-c', 'tc', 'E:\\c')
  const persisted = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(Object.keys(persisted).sort(), ['agent-b', 'agent-c'])
  assert.deepEqual(persisted['agent-b'], { threadId: 'tb', cwd: 'E:\\b', updatedAt: 102 })
  assert.deepEqual(persisted['agent-c'], { threadId: 'tc', cwd: 'E:\\c', updatedAt: 103 })
})

test('thread store serializes concurrent writes and delete removes only the requested mapping', async t => {
  const { file } = tempFile(t)
  const store = new ThreadStore({ filePath: file })
  await Promise.all([
    store.set('agent-1', 'thread-1', 'E:\\a'),
    store.set('agent-2', 'thread-2', 'E:\\b'),
    store.set('agent-3', 'thread-3', 'E:\\c'),
  ])
  await store.delete('agent-2')
  const reloaded = new ThreadStore({ filePath: file })
  assert.equal(reloaded.get('agent-1')?.threadId, 'thread-1')
  assert.equal(reloaded.get('agent-2'), undefined)
  assert.equal(reloaded.get('agent-3')?.threadId, 'thread-3')
})
