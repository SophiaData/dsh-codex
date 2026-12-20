import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { JsonLineProcess } from '../src/wire.ts'
import { waitFor } from './helpers.ts'

function wireHarness() {
  const stdout = new PassThrough()
  const stdin = new PassThrough()
  const written = []
  stdin.on('data', chunk => {
    for (const line of String(chunk).split('\n').filter(Boolean)) written.push(JSON.parse(line))
  })
  let finish
  const done = new Promise(resolve => { finish = resolve })
  let stderrTail = ''
  const handle = {
    stdin,
    stdout,
    collected: {
      stderr: {
        readFrom(fromByte) {
          const text = fromByte === 0 ? stderrTail : ''
          return { text, nextOffset: fromByte + text.length, lossy: false }
        },
      },
    },
    done,
    terminate() { finish({ exitCode: null, signal: 'SIGTERM' }) },
    waitForExit() { return Promise.resolve(true) },
  }
  const spawns = []
  const runtime = { spawn(options) { spawns.push(options); return handle } }
  const proc = new JsonLineProcess(runtime, ['fake-codex', 'app-server'], process.cwd())
  const exit = (outcome, stderr = '') => { stderrTail = stderr; finish(outcome) }
  return { proc, stdout, written, spawns, exit }
}

test('wire splits JSON lines across chunks and delivers notifications', async () => {
  const h = wireHarness()
  await h.proc.start()
  const received = []
  h.proc.onInbound(message => received.push(message))
  const response = h.proc.request('ping', { value: 1 })
  await waitFor(() => h.written.length === 1, 1000, 'request write')
  const id = h.written[0].id
  h.stdout.write(`{"jsonrpc":"2.0","id":${id},"res`)
  h.stdout.write('ult":{"ok":true}}\n{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"delta":"h')
  h.stdout.write('i"}}\n{"jsonrpc":"2.0","method":"delta","params":{}}\n')
  assert.deepEqual(await response, { ok: true })
  await waitFor(() => received.length === 2, 1000, 'notifications')
  assert.equal(received[0].method, 'item/agentMessage/delta')
  assert.equal(received[0].params.delta, 'hi')
  assert.equal(received[1].method, 'delta')
  await h.proc.close()
})

test('wire drops oversized lines with diagnostics and continues on the next line', async t => {
  const h = wireHarness()
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => { warnings.push(args.join(' ')) }
  t.after(() => { console.warn = originalWarn })
  await h.proc.start()
  const received = []
  h.proc.onInbound(message => received.push(message))
  const max = 1024 * 1024
  h.stdout.write('x'.repeat(max + 1))
  h.stdout.write('still-too-long')
  h.stdout.write('\n')
  h.stdout.write('{"jsonrpc":"2.0","method":"after-fragment","params":{}}\n')
  h.stdout.write('z'.repeat(max + 1) + '\n')
  h.stdout.write('{"jsonrpc":"2.0","method":"after-complete","params":{}}\n')
  await waitFor(() => received.length === 2, 2000, 'valid lines after oversized lines')
  assert.deepEqual(received.map(message => message.method), ['after-fragment', 'after-complete'])
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /oversized stdout line/)
  await h.proc.close()
})

test('wire reports malformed JSON and still parses later lines', async t => {
  const h = wireHarness()
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => { warnings.push(args.join(' ')) }
  t.after(() => { console.warn = originalWarn })
  await h.proc.start()
  const received = []
  h.proc.onInbound(message => received.push(message))
  h.stdout.write('{not json}\n')
  h.stdout.write('{"jsonrpc":"2.0","method":"valid","params":{}}\n')
  await waitFor(() => received.length === 1, 1000, 'valid notification')
  assert.equal(received[0].method, 'valid')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /malformed JSON line/)
  await h.proc.close()
})

test('wire rejects pending requests and notifies exit handlers when the process exits', async () => {
  const h = wireHarness()
  await h.proc.start()
  let exits = 0
  h.proc.onExit(() => { exits += 1 })
  const pending = h.proc.request('never', {})
  await waitFor(() => h.written.length === 1, 1000, 'request write')
  h.exit({ exitCode: 1, signal: null })
  await assert.rejects(pending, /dsh-codex process exited/)
  await waitFor(() => exits === 1, 1000, 'exit handler')
})

test('wire includes the exit code and collected stderr tail in abnormal exit errors', async () => {
  const h = wireHarness()
  await h.proc.start()
  let exitError
  h.proc.onExit(error => { exitError = error })
  const pending = h.proc.request('never', {})
  await waitFor(() => h.written.length === 1, 1000, 'request write')
  h.exit({ exitCode: 2, signal: null }, 'fatal: authentication expired\n')
  const expected = 'dsh-codex process exited (exitCode: 2, signal: null): fatal: authentication expired'
  await assert.rejects(pending, error => {
    assert.equal(error.message, expected)
    return true
  })
  await waitFor(() => exitError !== undefined, 1000, 'exit handler error')
  assert.equal(exitError.message, expected)
})

test('wire strips ANSI styling and keeps only the final 1000 stderr characters on abnormal exit', async () => {
  const h = wireHarness()
  await h.proc.start()
  let exitError
  h.proc.onExit(error => { exitError = error })
  const pending = h.proc.request('never', {})
  await waitFor(() => h.written.length === 1, 1000, 'request write')
  const fatal = 'FATAL: out of memory: authentication failed'
  const controls = [
    '\x1b[31m', '\x1b[>4;2m', '\x1b[2~', '\x9b1;31m', '\x1b(B', '\x1b7',
    '\x1b]8;;https://example.invalid\x07', '\x1b]0;hidden\x1b\\',
  ].join('')
  const stderr = controls + 'warning '.repeat(150) + '\x1b[1;33m' + fatal + controls + '   \n'
  assert.ok(stderr.length > 1000)
  assert.ok(stderr.endsWith(fatal + controls + '   \n'))
  h.exit({ exitCode: 137, signal: null }, stderr)
  const prefix = 'dsh-codex process exited (exitCode: 137, signal: null): ...'
  const verify = error => {
    assert.ok(error.message.startsWith(prefix))
    assert.ok(error.message.endsWith(fatal))
    assert.ok(error.message.length > 1040)
    assert.ok(error.message.length <= prefix.length + 1000)
    assert.equal(error.message.includes('\x1b'), false)
    assert.equal(error.message.includes('\x9b'), false)
    assert.equal(/example\.invalid|hidden/.test(error.message), false)
    assert.ok(error.message.includes('warning '.repeat(10)))
    return true
  }
  await assert.rejects(pending, verify)
  await waitFor(() => exitError !== undefined, 1000, 'exit handler error')
  assert.equal(verify(exitError), true)
})
