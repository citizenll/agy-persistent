# Agy Persistent (`∞`)

Standalone Codex-grade **Persistent Mode** plugin for **Antigravity 2.0**, with a bottom composer `∞` switch, floating top-of-composer live elapsed timer pill (`[ ∞ 处理中 1小时 40分钟 18秒 ]`), 24-hour auto-renewing turn budget, adversarial `Stop`-hook completion & live playtest audit, and zero-restart background hot-updates.

Works **completely standalone** or **side-by-side with `agy-powertools`** without conflicts.

---

## Features

- **Bottom Composer `∞` Switch**: Circular `∞` toggle mounted immediately left of `🛡️ 极速` inside `.surface-composer-card` (supports toggling before a new chat starts or mid-conversation, automatically skips `/btw` side questions and inline edits).
- **Floating Elapsed Time Pill Above Input**: While an enabled persistent conversation is working (across tool calls, background tasks, subagents, and `Stop`-hook continuations), displays `[ ∞  处理中  1小时 40分钟 18秒 ]` (`Working 1h 40m 18s`) centered above the composer input box, anchored to the true turn start timestamp.
- **Codex `GPT-6.3 Astra` Persistent Prompt & `Stop`-Hook Continuation Engine**:
  - 24-hour rolling deadline automatically refreshed every 12 hours.
  - Treats first builds of games, interactive UIs, animations, and simulations as **Round 0**, requiring live multi-turn playtesting and rendered screenshot critique before completion.
  - Dynamic `hooks.json` registration (zero subprocess overhead when no persistent session is active) + 3-strike circuit breakers for empty or failing loops.
- **Powertools-Aligned Zero-Restart Hot Updates**:
  - Right-click the `∞` button to open the compact control & hot-update popover (`检查更新` / `立即热更` / `自动热更`).
  - Detached background worker verifies SHA-256 `.bundle.gz`, gracefully swaps the sidecar and renderer UI in place without restarting Antigravity, and rolls back automatically on failure.

---

## Installation

### Windows (PowerShell)

```powershell
git clone https://github.com/citizenll/agy-persistent.git
cd agy-persistent
.\install.ps1
```

### macOS / Linux / WSL2

```bash
git clone https://github.com/citizenll/agy-persistent.git
cd agy-persistent
sh ./install.sh
```

### Uninstall

- **Windows**: `.\uninstall.ps1`
- **macOS / Linux / WSL2**: `sh ./uninstall.sh`

---

## Directory Architecture

```text
agy-persistent/
├── assets/logo.svg                 # Plugin icon
├── lib/
│   ├── atomic-fs.mjs               # Atomic file & JSON writer with Windows retry backoff
│   ├── cdp-host.mjs                # Zero-Debugger CDP host, [[Scopes]] proto helper & RPC bridge
│   ├── client-ui.js                # Composer ∞ button, floating elapsed timer pill & hot-update popover
│   ├── launcher.mjs                # Standalone --remote-debugging-port=0 launcher patcher
│   ├── lifecycle.mjs               # Atomic install, backup/rollback, dynamic hooks.json sync & uninstall
│   ├── package.mjs                 # Release bundle collector, validator & gzip codec
│   ├── paths.mjs                   # Cross-platform Antigravity & plugin_data path resolution
│   ├── persistent-mode.mjs         # Session store, 24h budget, 2MB transcript analyzer & Stop evaluator
│   ├── runtime-control.mjs         # Loopback /health & /stop control server + renderer probe
│   ├── settings.mjs                # Persistent settings store
│   ├── update-manager.mjs          # Detached background hot-update worker orchestrator
│   ├── updates.mjs                 # GitHub Releases version checker (API + Atom/Web fallback)
│   └── wsl.mjs                     # WSL2 path & multiplexed TCP-over-stdio CDP bridge
├── scripts/
│   ├── build-release.mjs           # Builds .bundle.gz + .sha256 + .zip release artifacts
│   ├── install.mjs                 # CLI installer
│   ├── persistent-mode-hook.mjs    # Stop hook entrypoint
│   ├── run-update-worker.cmd       # Windows Job-Object-escaping detached update launcher
│   ├── uninstall.mjs               # CLI uninstaller
│   └── update-worker.mjs           # Detached update worker CLI
├── sidecars/persistent/
│   ├── main.mjs                    # Sidecar daemon entrypoint
│   └── sidecar.json                # Sidecar manifest
├── tests/                          # Node.js built-in test runner suites
├── hooks.json
├── package.json
├── plugin.json
└── project.json
```
