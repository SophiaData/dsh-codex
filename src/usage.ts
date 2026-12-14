import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { JsonLineProcess } from './wire.ts'

export async function readCodexUsage(runtime: Pick<SubprocessRuntime, 'spawn'>, executable: string, cwd: string): Promise<unknown> {
  const process = new JsonLineProcess(runtime, [executable, 'app-server'], cwd)
  try {
    await process.start()
    await process.request('initialize', { clientInfo: { name: 'dsh-codex', version: '0.1.0' }, capabilities: { experimentalApi: true } })
    process.notify('initialized', {})
    return await process.request('account/rateLimits/read', {})
  } finally { await process.close().catch(() => undefined) }
}
export async function registerUsageRoute(ctx: Context, executable: string): Promise<void> {
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/plugins/dsh-codex/usage', handler: async (req, res) => {
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
    const value = await readCodexUsage(ctx.subprocess, executable, process.cwd()).catch(error => ({ error: error instanceof Error ? error.message : String(error) }))
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify({ fetchedAt: Date.now(), codex: value }))
  } }), 'dsh-codex: usage route')
}
