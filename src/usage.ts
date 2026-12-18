import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { JsonLineProcess } from './wire.ts'
import { codexChildEnv } from './user-env.ts'
import { PACKAGE_VERSION } from './version.ts'

const USAGE_TIMEOUT_MS = 15_000
const USAGE_CACHE_TTL_MS = 15_000
const usageCache = new Map<string, { expiresAt: number; value: unknown }>()
const usagePending = new Map<string, Promise<unknown>>()

export async function readCodexUsage(runtime: Pick<SubprocessRuntime, 'spawn'>, executable: string, cwd: string): Promise<unknown> {
  const key = `${executable}\0${cwd}`
  const cached = usageCache.get(key)
  if (cached !== undefined && cached.expiresAt > Date.now()) return cached.value
  const pending = usagePending.get(key)
  if (pending !== undefined) return pending
  const request = requestCodexUsage(runtime, executable, cwd)
  usagePending.set(key, request)
  try {
    const value = await request
    usageCache.set(key, { expiresAt: Date.now() + USAGE_CACHE_TTL_MS, value })
    return value
  } finally { usagePending.delete(key) }
}

async function requestCodexUsage(runtime: Pick<SubprocessRuntime, 'spawn'>, executable: string, cwd: string): Promise<unknown> {
  const process = new JsonLineProcess(runtime, [executable, 'app-server'], cwd, codexChildEnv())
  try {
    await process.start()
    await process.request('initialize', { clientInfo: { name: 'dsh-codex', version: PACKAGE_VERSION }, capabilities: { experimentalApi: true } }, USAGE_TIMEOUT_MS)
    process.notify('initialized', {})
    return await process.request('account/rateLimits/read', {}, USAGE_TIMEOUT_MS)
  } finally { await process.close().catch(() => undefined) }
}

export async function registerUsageRoute(ctx: Context, executable: string): Promise<void> {
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/plugins/dsh-codex/usage', handler: async (req, res) => {
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
    const value = await readCodexUsage(ctx.subprocess, executable, process.cwd()).catch(error => ({ error: error instanceof Error ? error.message : String(error) }))
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify({ fetchedAt: Date.now(), codex: value }))
  } }), 'dsh-codex: usage route')
}
