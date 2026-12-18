import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { providerFor } from './runtime.ts'

export const name = 'codex-agent-route'
export const inject = ['agents', 'agentPresets', 'sessionController']
type Selection = { provider: string; model: string; reasoningEffort?: string }
function control(agent: Agent): { current(): Selection | undefined; select(selection: Selection): void } | undefined {
  const value = (agent as Agent & { model?: unknown }).model
  if (value === null || typeof value !== 'object') return undefined
  const candidate = value as { current?: unknown; select?: unknown }
  return typeof candidate.current === 'function' && typeof candidate.select === 'function' ? candidate as { current(): Selection | undefined; select(selection: Selection): void } : undefined
}
export function apply(ctx: Context): void {
  const pendingChecks = new Map<Agent, ReturnType<typeof setTimeout>>()
  const stopCheck = (agent: Agent): void => {
    const timer = pendingChecks.get(agent)
    if (timer !== undefined) { clearTimeout(timer); pendingChecks.delete(agent) }
  }
  const sync = (agent: Agent): void => {
    if (ctx.agentPresets.composedPreset(agent.ctx) !== 'codex') return
    const current = control(agent)?.current()
    if (current?.provider === providerFor('codex')) return
    const selection = { provider: providerFor('codex'), model: 'default' }
    control(agent)?.select(selection)
    const controller = ctx.get('sessionController') as { selectModel(request: { sessionId: string } & Selection): Promise<unknown> } | undefined
    if (controller !== undefined) void controller.selectModel({ sessionId: agent.id, ...selection }).catch(() => undefined)
  }
  ctx.effect(() => () => { for (const timer of pendingChecks.values()) clearTimeout(timer); pendingChecks.clear() }, 'dsh-codex: route checks')
  ctx.on('agent/disposed', ({ agent }) => { stopCheck(agent) })
  ctx.on('agent/created', ({ agent }) => {
    let attempts = 0
    const check = (): void => {
      pendingChecks.delete(agent)
      if (ctx.agentPresets.composedPreset(agent.ctx) !== undefined) { sync(agent); return }
      if (++attempts < 25) {
        const timer = setTimeout(check, 100)
        timer.unref?.()
        pendingChecks.set(agent, timer)
      }
    }
    check()
    return undefined
  })
  const onPresetSelected = ctx.on as (event: 'agent-preset/selected', handler: (sessionId: string, preset: string) => void) => () => void
  onPresetSelected('agent-preset/selected', (sessionId, preset) => {
    if (preset !== 'codex') return
    const agent = ctx.agents.get(sessionId as never)
    if (agent !== undefined) sync(agent)
  })
  ctx.on('agent/request', async ({ agent }, next) => {
    const upstream = await next()
    if (ctx.agentPresets.composedPreset(agent.ctx) !== 'codex' || control(agent) !== undefined) return upstream
    return { ...upstream, provider: providerFor('codex'), model: upstream.model ?? 'default' }
  })
}
