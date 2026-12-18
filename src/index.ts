import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-user-approval'
import { CodeAgentsAdapter, PROVIDER_IDS } from './runtime.ts'
import { registerUsageRoute } from './usage.ts'

export const name = 'llm-codex'
export const inject = ['llm', 'agents', 'subprocess', 'agentPresets', 'approval', 'webServer']
export interface Config { codexPath?: string; threadStorePath?: string }
export const Config: z<Config> = z.object({ codexPath: z.string().default(''), threadStorePath: z.string().default('') })
export async function apply(ctx: Context, config: Config): Promise<void> {
  const codex = config.codexPath ? config.codexPath : await ctx.subprocess.resolveExecutable('codex').catch(() => undefined)
  if (codex === undefined) throw new Error('dsh-codex: codex CLI is not available')
  const adapter = new CodeAgentsAdapter(ctx, { codex }, config.threadStorePath || undefined)
  void adapter.listModels('dsh-codex')
  const dispose = ctx.llm.registerAdapter([...PROVIDER_IDS], adapter)
  await registerUsageRoute(ctx, codex)
  ctx.on('agent/disposed', async ({ agent }) => { await adapter.disposeAgent(agent.id as string) })
  ctx.effect(() => async () => { dispose(); await adapter.close() }, 'dsh-codex: runtime')
}
