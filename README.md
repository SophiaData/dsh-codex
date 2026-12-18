# dsh-codex

Standalone native Codex CLI main-agent preset for DeepSeek Harness.

- Preset: Codex
- Provider: `dsh-codex`
- Runtime: `codex app-server`
- Uses the local Codex login/configuration.

This package is independent from Claude and Antigravity. Install it only when Codex is available on the machine.

## Requirements

- Node.js `>=22.7.0`.
- A locally installed and logged-in `codex` CLI. The plugin uses the existing Codex login and configuration.

## Capabilities

- Runs the Codex CLI as a native `codex app-server` main-agent runtime.
- Persists thread mappings across DSH restarts and resumes the saved Codex thread with `thread/resume`.
- Forwards text and multimodal image inputs to Codex. Images use a local path when available, otherwise normalized bytes are sent as a data URL; `offloaded` images are replaced with a text placeholder instead of bytes.
- Shows Codex-native tool progress (commands, file changes, and MCP tools) as separate folded progress disclosures. These are display-only and are not re-executed by DSH.
- Passes Codex approval requests through DSH's approval flow.

## Configuration

Optional plugin config:

- `codexPath`: path to the Codex CLI executable. When omitted or empty, `codex` is resolved from `PATH`.
- `threadStorePath`: path to the persisted thread mapping file. When omitted or empty, it defaults to `$DSH_HOME/dsh-codex/threads.json` (or `~/.dsh/dsh-codex/threads.json` when `DSH_HOME` is unset).

## Usage endpoint

`GET /plugins/dsh-codex/usage` reads local Codex rate-limit/usage information through `app-server` and returns JSON with `fetchedAt` and `codex` fields.
