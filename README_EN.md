<div align="center">
  <img src="assets/logo.svg" width="80" height="80" alt="Agy Persistent Logo" />
  <h1>Agy Persistent</h1>
  <p><strong>Persistent Mode &amp; Prompt Predictions for Antigravity 2.0</strong></p>
  <p>Adds an <code>∞</code> toggle to keep complex tasks running and verified until finished, plus built-in Helium <code>Tab</code> prompt predictions in the composer</p>
  <!-- plugin-badges:start -->
  <p>
    <a href="https://github.com/citizenll/agy-persistent/releases"><img src="https://img.shields.io/github/v/release/citizenll/agy-persistent?label=Release&color=7c3aed" height="20" alt="Release" /></a>
    <a href="https://github.com/citizenll/agy-persistent/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/citizenll/agy-persistent/ci.yml?label=CI" height="20" alt="CI" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16a34a" height="20" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Antigravity-2.33--2.43%2B-0f172a" height="20" alt="Antigravity 2.33-2.43+" />
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.13-339933" height="20" alt="Node.js >= 22.13" />
    <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20WSL2-475569" height="20" alt="Platform" />
  </p>
  <!-- plugin-badges:end -->
  <p><a href="README.md">简体中文</a> | <strong>English</strong></p>
  <p>
    <a href="#features">Features</a> ·
    <a href="#install--uninstall">Install & Uninstall</a> ·
    <a href="#usage">Usage</a> ·
    <a href="#configuration">Configuration</a>
  </p>
</div>

<p align="center">
  <img src="assets/hero-preview.svg" alt="Agy Persistent Preview" width="100%" />
</p>

> Attaches via Antigravity 2.0's local debug port without modifying client installation files. Works standalone or side-by-side with Agy Powertools.

---

## Features

On larger features, UI work, games, or multi-file refactors, agents often stop as soon as a rough first draft compiles—or halt mid-task when hitting a single-turn tool call limit. Turning on **`∞` Persistent Mode** keeps the session moving until the job is genuinely done:

- **Composer `∞` Toggle**: Sits on the bottom-right toolbar (left of `Fast`). Turn it on before sending a new chat or toggle it mid-conversation. Scoped per conversation so normal chats stay untouched.
- **Live Elapsed Timer**: Shows how long the active turn has been running right above the input box (`∞ Working 1h 40m 18s`), preserved across tab switches and UI reloads, and hidden automatically once finished.
- **Auto-Continue & Verification**: Checks whether steps are complete and edits were actually verified before allowing a turn to stop—resuming automatically across tool-call limits, unfinished steps, or unverified UI/code changes, while letting plain Q&A finish in a single turn.
- **Idle Sleep & Loop Protection**: Sleeps cleanly while waiting on background tasks, subagents, or timers; stops automatically if multiple consecutive turns make no progress or hit the same error repeatedly.
- **Direct Send by Default (No Queueing)**: While Persistent Mode is enabled on a conversation, sent messages dispatch directly instead of waiting in the queue (can be toggled off on the plugin detail page or via the `∞` right-click menu).
- **Automatic Prompt Predictions (Built-in Helium · `Tab` to Accept, Off by Default)**: When enabled, uses Antigravity's built-in `Gemini Helium (Low)` once a turn finishes to predict your likely next follow-up (cached per conversation so tab switches never re-fetch). Press `Tab` in an empty input to insert or `Esc` to dismiss. Disabled by default to avoid unexpected quota usage; enable anytime in Plugin Settings or the `∞` right-click menu.
- **Plugin Page Settings & In-App Updates**: Configure direct send, prompt predictions, top timer, and auto-updates either from the `Agy Persistent` plugin detail page or by right-clicking `∞`; updates apply live without restarting Antigravity.
- **Zero Overhead When Off**: The stop hook is only active while at least one conversation has `∞` enabled, adding zero extra process calls to regular chats.

---

## Install & Uninstall

> **Requirements**: Antigravity `2.33+` (tested through `2.43+`). Uses system Node.js `>= 22.13` or falls back to Antigravity's bundled runtime. No `npm install` or admin privileges needed.

### Option 1: Ask an Agent to Install (Recommended)

Send this prompt to Antigravity, Claude Code, or Codex:

> Please install Agy Persistent from https://github.com/citizenll/agy-persistent . Read README_EN.md and docs/INSTALL_AGENT.md first, run the bundled installer without closing my running client or modifying other plugins, and verify the installation when done.

### Option 2: Command Line

Clone the repo or extract the latest archive from [Releases](https://github.com/citizenll/agy-persistent/releases), then run:

```powershell
# Windows (PowerShell)
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

```sh
# macOS / Linux / WSL2
sh ./install.sh
```

- If Antigravity is already running with its debug port enabled (for example, alongside `agy-powertools`), the `∞` button appears immediately without a restart.
- On a fresh setup, the installer configures the shortcut debug port automatically—reopen Antigravity once to activate.

### Updating & Uninstalling

- **Update**: Right-click the `∞` button -> click **Check for updates / Update now** (idle auto-updates are enabled by default and never interrupt an active persistent turn).
- **Uninstall**: Run `.\uninstall.ps1` (Windows) or `sh ./uninstall.sh` (macOS / Linux / WSL2). Pass `--keep-data` to keep local settings.

---

## Usage

| Action | Description |
| :--- | :--- |
| **Left-click `∞`** | Toggle Persistent Mode on or off for the current conversation (including unsent new chats) |
| **Press `Tab` in empty input** | Insert the predicted follow-up prompt into the composer (`Esc` to dismiss) |
| **Right-click `∞` / Plugin Page** | Open settings: toggle direct send, prompt predictions, top timer, automatic updates, or check and install updates |

---

## Configuration

Runtime files live in `~/.gemini/antigravity/plugin_data/agy-persistent/settings.json`:

| Key | Default | Description |
| :--- | :---: | :--- |
| `enabled` | `true` | Master enable switch |
| `directSend` | `true` | Send messages directly without queueing while Persistent Mode is active |
| `promptPrediction` | `false` | Predict the next prompt with built-in Helium when a turn finishes (off by default, `Tab` to accept) |
| `showElapsedPill` | `true` | Show the elapsed timer above the composer while running |
| `autoCheckUpdates` | `true` | Periodically check GitHub Releases for updates |
| `autoInstallUpdates` | `true` | Automatically install updates while idle |
| `language` | `"auto"` | UI language (`"auto"` / `"zh-CN"` / `"zh-TW"` / `"en"`) |

---

## Development

```bash
npm test
npm run build:release
```

## License

[MIT License](LICENSE)
