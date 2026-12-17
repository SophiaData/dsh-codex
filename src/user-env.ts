import { execFileSync } from 'node:child_process'

const CODEXFREE_API_KEY = 'CODEXFREE_API_KEY'

/**
 * DSH Desktop may have been started before a user-level environment variable
 * was added. Read the one provider credential Codex itself names from the
 * current Windows user hive when the inherited process environment is stale.
 * The value is returned only in memory for the child process environment.
 */
export function codexChildEnv(): NodeJS.ProcessEnv | undefined {
  if (process.env[CODEXFREE_API_KEY] !== undefined) return process.env
  if (process.platform !== 'win32') return process.env
  try {
    const output = execFileSync('reg.exe', ['query', 'HKCU\\Environment', '/v', CODEXFREE_API_KEY], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    const match = output.match(new RegExp(`^\\s*${CODEXFREE_API_KEY}\\s+REG_\\w+\\s+(.*)$`, 'mi'))
    const value = match?.[1]?.trim()
    if (value === undefined || value.length === 0) return process.env
    return { ...process.env, [CODEXFREE_API_KEY]: value }
  } catch {
    return process.env
  }
}
