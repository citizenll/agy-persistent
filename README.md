<div align="center">
  <img src="assets/logo.svg" width="80" height="80" alt="Agy Persistent Logo" />
  <h1>Agy Persistent</h1>
  <p><strong>Antigravity 2.0 持续执行与自动提示词插件</strong></p>
  <p>在输入框旁增加 <code>∞</code> 持续模式开关（复杂任务自动续跑、验证并打磨至完成），并用内置 Helium 提供输入框 <code>Tab</code> 提示词预测</p>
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
  <p><strong>简体中文</strong> | <a href="README_EN.md">English</a></p>
  <p>
    <a href="#主要功能">主要功能</a> ·
    <a href="#安装与卸载">安装与卸载</a> ·
    <a href="#使用说明">使用说明</a> ·
    <a href="#配置项">配置项</a>
  </p>
</div>

<p align="center">
  <img src="assets/hero-preview.svg" alt="Agy Persistent 界面预览" width="100%" />
</p>

> 通过本机调试接口挂载在 Antigravity 2.0 内部，不修改客户端安装文件；可单独安装使用，也可与 Agy Powertools 同时运行。

---

## 主要功能

用 Antigravity 做完整功能、前端页面、游戏或大规模重构时，经常会遇到「代码刚写完初稿就急着收尾」或者「碰到单轮调用上限停在半路，还得手动催它继续」的情况。开启 **`∞` 持续模式** 后，插件会接管当前会话的收尾检查：

- **输入框 `∞` 开关**：位于输入框右下角（`极速` 按钮左侧），新建对话前或对话进行中都能随时开关，按会话独立生效，不影响其他聊天。
- **顶部实时计时**：持续模式运行期间，输入框上方会显示本轮已运行时间（如 `∞ 处理中 1小时 40分钟 18秒`），切换会话或刷新界面不会归零，执行结束后自动收起。
- **自动续跑与结果验证**：每轮准备停下时自动检查任务是否真的完成——遇到调用上限、步骤未做完或改了代码没验证会自动续跑；涉及页面与交互时会自动拉起预览检查实际效果并继续修细节；若是纯问答且没改代码，回答完即正常结束。
- **后台等待与防死循环**：等待后台命令、子智能体或定时任务期间正常休眠等待唤醒；如果连续多轮没有实质进展或重复报同一个错，会自动停下，避免死循环白烧额度。
- **默认消息直发（不排队）**：开启持续模式的对话在发送新消息时默认直接递交执行，不会卡进排队等待列表；如需恢复排队，可在插件详情页设置或 `∞` 右键菜单中关闭。
- **自动提示词预测（内置 Helium · `Tab` 补全，默认关闭）**：开启后，对话回合结束会自动调用客户端内置 `Gemini Helium (Low)` 预测下一条指令（按会话缓存，切页不重复请求），在空白输入框内以浅色提示展示，按 `Tab` 一键填入、`Esc` 关闭。为避免消耗额度默认关闭，可在插件详情页或 `∞` 右键菜单中按需开启。
- **插件页设置与在线更新**：在客户端「自定义 -> 插件 -> Agy Persistent」详情页或右键点击 `∞` 均可开关消息直发、自动提示词、顶部计时与自动更新，在线更新后直接生效，无需重启 Antigravity。
- **平时零额外开销**：只有在至少一个会话开启了 `∞` 时才会启用拦截钩子；全部关闭后自动移除钩子，普通对话不产生任何额外进程调用。

---

## 安装与卸载

> **环境要求**：Antigravity `2.33+`（已测试至 `2.43+`）。自动使用系统 Node.js `>= 22.13` 或 Antigravity 内置运行时，无需 `npm install` 或管理员权限。

### 方式一：发给 Agent 自动安装（推荐）

把下面这段话直接发给 Antigravity、Claude Code 或 Codex：

> 请帮我安装 Agy Persistent：https://github.com/citizenll/agy-persistent 。先阅读仓库中的 README.md 和 docs/INSTALL_AGENT.md，运行项目自带的安装脚本完成安装，保留我现有的其他插件和配置，不要关闭当前客户端，装好后验证并告诉我结果。

### 方式二：命令行安装

克隆仓库，或从 [Releases](https://github.com/citizenll/agy-persistent/releases) 下载最新压缩包解压后执行：

```powershell
# Windows (PowerShell)
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

```sh
# macOS / Linux / WSL2
sh ./install.sh
```

- 如果当前客户端已开启调试端口（例如已装过 `agy-powertools`），安装完会**直接挂载生效，无需重启客户端**。
- 首次在全新环境安装时，脚本会自动为快捷方式补上调试端口参数，重新打开一次 Antigravity 即可生效。

### 在线更新与卸载

- **在线更新**：在输入框右下角 **`∞` 按钮上点击右键** -> 点击 **检查更新 / 立即更新**（默认开启自动检查，空闲时自动完成更新，不会打断正在运行的任务）。
- **卸载插件**：
  ```powershell
  # Windows
  powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1

  # macOS / Linux / WSL2
  sh ./uninstall.sh
  ```
  如需保留本地设置文件，可附加 `--keep-data` 参数。

---

## 使用说明

| 操作 | 说明 |
| :--- | :--- |
| **左键点击 `∞`** | 开启或关闭当前对话（含尚未发送的新对话）的持续模式；开启后按钮变为紫色高亮，发送消息默认直发不排队 |
| **空白输入框按 `Tab`** | 当输入框显示浅色预测提示词时，按 `Tab`（或点击右侧 `Tab`）一键填入输入框；按 `Esc` 隐藏当前预测 |
| **右键点击 `∞` / 打开插件页** | 打开设置：开关消息直发、自动提示词预测、顶部计时显示、自动更新，或检查并安装更新 |

---

## 配置项

插件运行数据存放在 `~/.gemini/antigravity/plugin_data/agy-persistent/`，配置项位于 `settings.json`：

| 字段 | 默认值 | 说明 |
| :--- | :---: | :--- |
| `enabled` | `true` | 插件总开关 |
| `directSend` | `true` | 开启持续模式时，发送的消息是否默认直发（不进入排队列表） |
| `promptPrediction` | `false` | 回合结束后是否用内置 Helium 在空白输入框预测下一条提示词（默认关闭，按 `Tab` 填入） |
| `showElapsedPill` | `true` | 持续模式运行期间是否在输入框上方显示耗时 |
| `autoCheckUpdates` | `true` | 是否定期检查 GitHub Releases 新版本 |
| `autoInstallUpdates` | `true` | 发现新版本且当前没有持续任务在跑时，是否自动安装更新 |
| `language` | `"auto"` | 界面语言（`"auto"` 跟随客户端 / `"zh-CN"` / `"zh-TW"` / `"en"`） |

---

## 本地开发与打包

```bash
# 运行测试
npm test

# 构建发布包（输出至 dist/）
npm run build:release
```

## 开源许可

[MIT License](LICENSE)
