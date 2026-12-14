import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'

const PROBE_TIMEOUT_MS = 20_000
const MAX_STDOUT_BYTES = 128 * 1024
const MAX_STDERR_BYTES = 8 * 1024

export interface ProbeResult {
  stdout: string
  stderr: string
}

export async function runProbe(
  runtime: Pick<SubprocessRuntime, 'spawn'>,
  argv: readonly string[],
  cwd: string,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<ProbeResult> {
  const controller = new AbortController()
  const handle = runtime.spawn({
    argv,
    cwd,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: MAX_STDOUT_BYTES },
      stderr: { maxBytes: MAX_STDERR_BYTES },
    },
    graceMs: 1_000,
    signal: controller.signal,
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const outcome = await Promise.race([
      handle.done,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('code-agents probe timed out')), timeoutMs)
        timer.unref?.()
      }),
    ])
    if (outcome.exitCode !== 0) throw new Error(`code-agents probe exited (${outcome.exitCode ?? outcome.signal ?? 'unknown'})`)
    return {
      stdout: handle.collected.stdout?.readFrom(0).text ?? '',
      stderr: handle.collected.stderr?.readFrom(0).text ?? '',
    }
  } catch (error) {
    controller.abort()
    handle.terminate()
    await handle.waitForExit().catch(() => false)
    throw error
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
