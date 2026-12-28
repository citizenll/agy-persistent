# Agent Auto-Installation Guide (`agy-persistent`)

Follow these exact steps when a user asks you to install or update **Agy Persistent** (`https://github.com/citizenll/agy-persistent`).

## Guardrails

1. **Do NOT force-close or kill the running Antigravity client.**
2. **Do NOT modify or delete sibling plugins** (such as `agy-powertools`). `agy-persistent` is designed to run either standalone or side-by-side with `agy-powertools`.
3. **Respect sandbox rules**: If running inside Antigravity's own built-in agent `run_command` tool where direct edits to `~/.gemini/config/config.json` are restricted, pass `--skip-config` to `scripts/install.mjs` and give the user the `[Agy Persistent](customization://agy-persistent)` link. If running from an external terminal / external CLI agent (Claude Code, Codex CLI, local shell), run the standard installer directly.

## Step 1: Clone or Pull Repository

Clone into a clean directory (or `git pull --ff-only` if already cloned):

```bash
git clone https://github.com/citizenll/agy-persistent.git
cd agy-persistent
```

## Step 2: Run the Unified Installer

- **External CLI / Terminal (Windows PowerShell)**:
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
  ```
- **External CLI / Terminal (macOS / Linux / WSL2)**:
  ```sh
  sh ./install.sh
  ```
- **Inside Antigravity Agent Sandbox (`run_command`)**:
  ```bash
  node scripts/install.mjs --skip-config --json
  ```

## Step 3: Verify & Report

1. Confirm `~/.gemini/config/plugins/agy-persistent/plugin.json` exists and matches the expected `version`.
2. Tell the user:
   - Where to view or toggle the plugin: `[Agy Persistent](customization://agy-persistent)`.
   - If Antigravity was already running with `--remote-debugging-port`, the `∞` switch next to `🛡️ 极速` (`Fast`) mounts live without a restart; otherwise, reopening Antigravity once enables the debug port configured by the installer.
