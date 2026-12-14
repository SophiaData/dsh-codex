import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { providerFor } from './runtime.ts'

export const name = 'codex-agent-route'
export const inject = ['agents', 'agentPresets']
type Selection = { provider: string; model: string; reasoningEffort?: string }
function control(agent: Agent): { current(): Selection | undefined; select(selection: Selection): void } | undefined {
  const value = (agent as Agent & { model?: unknown }).model
  if (value === null || typeof value !== 'object') return undefined
  const candidate = value as { current?: unknown; select?: unknown }
  return typeof candidate.current === 'function' && typeof candidate.select === 'function' ? candidate as { current(): Selection | undefined; select(selection: Selection): void } : undefined
}
export function apply(ctx: Context): void {
  const sync = (agent: Agent): void => {
    if (ctx.agentPresets.composedPreset(agent.ctx) !== 'codex') return
    const current = control(agent)?.current()
    if (current?.provider === providerFor('codex')) return
    control(agent)?.select({ provider: providerFor('codex'), model: current?.model ?? 'default' })
  }
  ctx.on('agent/created', ({ agent }) => { sync(agent); return undefined })
  ctx.on('agent/request', async ({ agent }, next) => {
    const upstream = await next()
    if (ctx.agentPresets.composedPreset(agent.ctx) !== 'codex' || control(agent) !== undefined) return upstream
    return { ...upstream, provider: providerFor('codex'), model: upstream.model ?? 'default' }
  })
}
