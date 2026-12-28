<div align="center">
  <img src="assets/logo.svg" width="84" height="84" alt="Agy Persistent Logo" />
  <h1>Agy Persistent</h1>
  <p><strong>Standalone Persistent Mode (<code>∞</code>) Plugin for Antigravity 2.0</strong></p>
  <p>Codex-grade autonomous multi-turn persistence · Live top-of-composer elapsed timer pill · Adversarial playtest & visual audit · Zero-restart atomic hot-updates</p>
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
    <a href="#why-agy-persistent">Why Agy Persistent</a> ·
    <a href="#key-features">Key Features</a> ·
    <a href="#how-it-works">How It Works</a> ·
    <a href="#installation--hot-updates">Installation & Hot-Updates</a> ·
    <a href="#controls--configuration">Controls & Configuration</a> ·
    <a href="#architecture">Architecture</a>
  </p>
</div>

<p align="center">
  <img src="assets/hero-preview.svg" alt="Agy Persistent Composer Switch, Elapsed Timer Pill & Hot-Update Popover" width="100%" />
</p>

> **Zero npm dependencies · Zero client binary patches · Zero `Debugger.enable` V8 pauses**: Runs completely standalone or peacefully side-by-side with unmodified upstream `agy-powertools`, each updating independently without conflicts.

---

## Why Agy Persistent

When building playable games, interactive UIs, large-scale refactors, or long-running verifications, standard single-pass agent sessions often stop right after a minimal "Round 0" draft compiles—or halt mid-flight upon hitting per-turn tool invocation ceilings. **Agy Persistent** brings Codex's `GPT-6.3 Astra` Persistent Mode architecture natively into Antigravity 2.0:

| Capability | Standard Turn Mode | Agy Persistent (`∞` Mode) |
| :--- | :--- | :--- |
| **Quality Bar** | Wraps up as soon as initial code compiles or passes a smoke check | **Treats first build as Round 0**: launches live previews / browser subagents, plays mid-game flows, critiques rendered screenshots via `read_file`, and iterates |
| **Endurance** | Stops when `MAX_INVOCATIONS` is hit or a command exits non-zero | **24h rolling budget (auto-renewed every 12h)**: `Stop` hook seamlessly resumes execution, diagnoses failures, and verifies fixes |
| **Async Waiting** | Busy-polls or exits early while background tasks are still running | Honors `fullyIdle: false` reactive sleep/wakeup across subagents, background tasks, and `schedule` timers |
| **Live Elapsed UI** | Hard to tell how long a marathon task has been running | Floating **`[ ∞  Working  1h 40m 18s ]`** capsule centered above the composer, anchored to the true turn start across reloads |
| **Safety Guards** | Naive loops can burn tokens infinitely when stuck | **3-strike empty-turn breaker** (including text-only zero-tool replies) + **3-strike consecutive failure breaker**; pure Q&A finishes in 1 turn |

---

## Key Features

1. **Bottom Composer `∞` Toggle & Top Floating Elapsed Pill**
   - Mounts a circular `∞` toggle immediately to the left of `🛡️ Fast` in `.surface-composer-card`. Enable it on a blank new-chat draft or toggle mid-conversation; automatically skips `/btw` side questions and inline message edits while preserving editor focus.
   - Displays `[ ∞  Working  1h 40m 18s ]` (`[ ∞  处理中  1小时 40分钟 18秒 ]`) centered in the transparent space above `.surface-composer` without stretching the native border tray.
2. **Adversarial Completion, Playtest & Visual Craft Audit**
   - Combines an idempotent `sendUserCascadeMessage` `<persistent_mode>` prompt trampoline with a fast `Stop` hook analyzing up to `4 MB+` of `transcript.jsonl`.
   - Dynamically materializes `hooks.json` onto disk **only** while at least one session has `∞` enabled—incurring **zero** subprocess overhead on ordinary chats.
3. **Powertools-Grade Zero-Restart Atomic Hot-Updates**
   - **Right-click `∞`** to open the compact control & hot-update popover.
   - Detached background update worker verifies SHA-256 `.bundle.gz` releases from GitHub, hot-swaps the sidecar and renderer DOM in place without restarting Antigravity, deferring background updates while a persistent turn is actively running, and rolling back automatically on any failure.

---

## How It Works

```mermaid
flowchart LR
  U["User toggles ∞ & sends prompt"] --> T["Idempotent trampoline injects<br/>persistent_mode 24h budget"]
  T --> E["Agent executes while top pill<br/>ticks live elapsed time"]
  E --> S{"Executor triggers<br/>Stop Hook"}
  S -- "Background task / subagent active<br/>(fullyIdle = false)" --> W["Sleeps cleanly for reactive wakeup<br/>Timer continues uninterrupted"]
  W --> E
  S -- "MAX_INVOCATIONS / unfinished steps /<br/>unverified edit / Round-0 code audit" --> C["Injects adversarial playtest &<br/>completion audit continuation"]
  C --> E
  S -- "All requirements verified OR<br/>3-strike circuit breaker tripped" --> D["Turn completes cleanly &<br/>elapsed pill hides"]
```

---

## Installation & Hot-Updates

> **Requirements**: Antigravity `2.33+` (tested through `2.43+`). Uses system Node.js `>= 22.13` or falls back automatically to Antigravity's bundled `agy-node`. No `npm install` or admin privileges required.

### Option 1: Ask an AI Agent to Install (Recommended)

Send this prompt to Antigravity, Claude Code, or Codex:

> Please install Agy Persistent from https://github.com/citizenll/agy-persistent . Read README_EN.md and docs/INSTALL_AGENT.md first, run the bundled installer without closing my running client or modifying other plugins, and verify the installation when done.

### Option 2: Command Line

```powershell
# Windows (PowerShell)
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

```sh
# macOS / Linux / WSL2
sh ./install.sh
```

### Hot-Update & Uninstall

- **In-App Hot-Update**: Right-click the `∞` button in the composer toolbar -> click **Check for updates / Hot-update to vX.Y.Z**.
- **Uninstall**: Run `.\uninstall.ps1` (Windows) or `sh ./uninstall.sh` (macOS / Linux / WSL2). Pass `--keep-data` to retain saved settings.

---

## Controls & Configuration

| Interaction | Behavior |
| :--- | :--- |
| **Left-click `∞`** | Toggle Persistent Mode ON/OFF for the active conversation (or new-chat draft) |
| **Right-click `∞`** | Open the control & hot-update popover (toggle top elapsed pill, toggle auto hot-update, check/install updates) |

All plugin state lives under `~/.gemini/antigravity/plugin_data/agy-persistent/` (`settings.json`, `persistent-sessions.json`, `update-check.json`).

---

## Architecture

See the full module tree in [README.md](README.md#目录架构). Run tests and package release artifacts locally with:

```bash
npm test
npm run build:release
```

---

## License

Released under the [MIT License](LICENSE).
