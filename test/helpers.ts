import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CodeAgentsAdapter } from '../src/runtime.ts'
import { ThreadStore } from '../src/thread-store.ts'

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-codex-app-server.mjs')
const tempDirs = []
process.once('exit', () => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best-effort test cleanup */ }
  }
})

export function createFakeRuntime(scenarios = ['models']) {
  const spawns = []
  let call = 0
  const runtime = {
    spawn(options) {
      const index = call++
      const scenario = scenarios[Math.min(index, scenarios.length - 1)] ?? 'models'
      const child = spawn(process.execPath, [fixture], {
        cwd: options.cwd,
        env: { ...process.env, ...(options.env ?? {}), DSH_CODEX_FAKE_SCENARIO: scenario },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const sent = []
      let stderr = ''
      child.stderr.on('data', chunk => { stderr += String(chunk) })
      const originalWrite = child.stdin.write.bind(child.stdin)
      child.stdin.write = (chunk, ...rest) => {
        sent.push(String(chunk))
        return originalWrite(chunk, ...rest)
      }
      let flushed = false
      let gate = false
      let frame = ''
      const prepareQueue = () => {
        if (gate) return
        gate = true
        delete handle.stdout
        child.stdout.on('data', chunk => {
          frame += chunk.toString('utf8')
          let newline = frame.indexOf('\n')
          while (newline >= 0) {
            const line = frame.slice(0, newline)
            frame = frame.slice(newline + 1)
            const message = JSON.parse(line)
            if (message.method === 'turn/completed' && message.params?.turn?.id === 'turn-1') {
              flushed = true
              gate = false
              child.stdout.pause()
              return
            }
            newline = frame.indexOf('\n')
          }
        })
      }
      let exited = false
      const done = new Promise(resolve => {
        child.once('exit', (code, signal) => { exited = true; resolve({ exitCode: code, signal }) })
        child.once('error', () => { exited = true; resolve({ exitCode: null, signal: null }) })
      })
      const handle = {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        done,
        terminate() { if (!exited) child.kill() },
        waitForExit() { return done.then(() => true) },
      }
      spawns.push({ options, child, handle, scenario, sent, flushed: () => flushed, prepareQueue, stderr: () => stderr })
      return handle
    },
  }
  return { runtime, spawns }
}

export function sentMessages(spawn) {
  return spawn.sent.join('').split('\n').filter(Boolean).map(line => JSON.parse(line))
}

export function createAdapterHarness(scenarios, onApproval, harnessOptions = {}, configureContext = ctx => ctx) {
  const fake = createFakeRuntime(scenarios)
  const approvals = []
  const agentId = harnessOptions.agentId ?? 'agent-1'
  const cwd = harnessOptions.cwd ?? process.cwd()
  let threadStore = harnessOptions.threadStore
  if (typeof threadStore === 'string') threadStore = new ThreadStore({ filePath: threadStore })
  if (threadStore === undefined) {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-codex-test-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'threads.json')
    writeFileSync(filePath, '{}\n')
    threadStore = new ThreadStore({ filePath })
  }
  const agent = { id: agentId, ctx: {}, session: { header: { cwd } } }
  const attachments = harnessOptions.attachments
  const ctx = {
    subprocess: fake.runtime,
    approval: {
      request(request) {
        approvals.push(request)
        return onApproval === undefined ? Promise.resolve('allowed-once') : onApproval(request, approvals.length)
      },
    },
    agents: { currentInitiator: () => agent, get: () => agent },
    agentPresets: {
      composedPreset(agentContext) {
        assert.equal(agentContext, agent.ctx)
        return 'preset' in harnessOptions ? harnessOptions.preset : 'codex'
      },
    },
    get(name) { return name === 'attachments' ? attachments : undefined },
  }
  const configured = configureContext(ctx)
  const adapter = new CodeAgentsAdapter(configured, { codex: 'fake-codex' }, threadStore)
  return { adapter, fake, approvals, agent, threadStore, presetContext: configured.agentPresets, context: configured }
}

export function options(text = 'hello', extra = {}) {
  return { provider: 'dsh-codex', model: 'gpt-6-astra', messages: [{ role: 'user', content: [{ type: 'text', text }] }], ...extra }
}

export async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

export async function waitFor(predicate, timeoutMs = 3000, label = 'condition') {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = predicate()
    if (value !== undefined && value !== false) return value
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}
