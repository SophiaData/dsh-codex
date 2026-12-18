import assert from 'node:assert/strict'
import test from 'node:test'
import { readCodexUsage } from '../src/usage.ts'
import { PACKAGE_VERSION } from '../src/version.ts'
import { createFakeRuntime, sentMessages } from './helpers.ts'

test('usage deduplicates concurrent reads and serves a short cache', async t => {
  const fake = createFakeRuntime(['models'])
  t.after(() => {
    for (const spawn of fake.spawns) spawn.handle.terminate()
  })
  const executable = `fake-usage-${process.pid}-${Date.now()}`
  const cwd = process.cwd()
  const [first, second] = await Promise.all([
    readCodexUsage(fake.runtime, executable, cwd),
    readCodexUsage(fake.runtime, executable, cwd),
  ])
  assert.deepEqual(first, { rateLimits: { status: 'ok' } })
  assert.deepEqual(second, first)
  assert.equal(fake.spawns.length, 1)
  const third = await readCodexUsage(fake.runtime, executable, cwd)
  assert.deepEqual(third, first)
  assert.equal(fake.spawns.length, 1)
  const initialize = sentMessages(fake.spawns[0]).find(message => message.method === 'initialize')
  assert.ok(initialize)
  assert.deepEqual(initialize.params.clientInfo, { name: 'codex_cli_rs', version: PACKAGE_VERSION })
})
