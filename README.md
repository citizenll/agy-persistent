<div align="center">
  <img src="assets/logo.svg" width="84" height="84" alt="Agy Persistent Logo" />
  <h1>Agy Persistent</h1>
  <p><strong>Antigravity 2.0 独立持续模式（<code>∞</code>）插件</strong></p>
  <p>对齐 Codex Persistent Mode 的长程自主执行 · 输入框上方实时计时胶囊 · 实机试玩与视觉审美审计 · 免重启原子热更</p>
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
    <a href="#设计初衷">设计初衷</a> ·
    <a href="#核心特性">核心特性</a> ·
    <a href="#工作原理">工作原理</a> ·
    <a href="#安装与热更新">安装与热更新</a> ·
    <a href="#交互与配置">交互与配置</a> ·
    <a href="#目录架构">目录架构</a>
  </p>
</div>

<p align="center">
  <img src="assets/hero-preview.svg" alt="Agy Persistent 界面与交互预览" width="100%" />
</p>

> **零第三方 npm 依赖 · 零客户端安装包改动 · 零 `Debugger.enable` 阻塞**：既可作为纯粹单点插件独立运行，也可与上游原版 `agy-powertools` 平级并存、互不覆盖、各自独立热更。

---

## 设计初衷

在开发完整游戏、复杂交互前端、长链路重构或大规模验证任务时，常规 Agent 对话往往存在「**首版跑通即草草收尾（Round-0 综合症）**」或「**单轮工具调用触顶中断**」的问题。**Agy Persistent** 将 Codex 最新 `GPT-6.3 Astra` 持续模式的完整工程机制原生移植到 Antigravity 2.0：

| 维度 | 常规单轮模式 | Agy Persistent（`∞` 持续模式） |
| :--- | :--- | :--- |
| **交付标准** | 首版代码能编译或单测跑通即结束回答 | **首版视为 Round 0**：主动启动实机预览 / 浏览器多轮游玩、读取真实渲染截图挑刺并多轮重构打磨 |
| **长程续航** | 遇到单轮 `MAX_INVOCATIONS` 上限或中途报错直接停机 | **24h 滚动预算（每 12h 自动续期）**：`Stop` Hook 自动衔接断点、诊断命令报错并闭环验证 |
| **后台等待** | 轮询刷屏或提前退出导致后台任务断联 | 原生适配 `fullyIdle: false` 响应式休眠唤醒，等待子智能体、后台服务与定时器期间零空转消耗 |
| **状态感知** | 长时间运行难以分辨累计执行时长 | 输入框上方全透明居中悬浮 **`[ ∞  处理中  1小时 40分钟 18秒 ]`** 实时计时胶囊，刷新或切页不归零 |
| **安全边界** | 盲目套壳容易在无进展时死循环烧 Token | 内置 **3 次空转熔断**（含纯文本零工具回复）与 **3 次连续失败熔断**；纯问答零代码改动单轮即止 |

---

## 核心特性

### 1. 输入框底部 `∞` 独立开关与顶部实时计时胶囊
- **底部 `∞` 开关**：精准挂载在输入框右下角 `🛡️ 极速` 左侧。支持**新建对话发送前预开启**（首条消息自动绑定会话并注入持续策略），也支持**对话进行中随时开启或关闭**；自动跳过 `/btw` 侧边提问与历史消息行内编辑框，点击不丢失编辑器焦点。
- **顶部 `[ ∞ 处理中 ... ]` 悬浮胶囊**：开启持续模式且任务执行中时，在输入框外框正上方透明区域居中悬浮显示累计耗时（如 `1小时 40分钟 18秒` / `Working 1h 40m 18s`），不撑开原生 `.surface-composer` 底板；锚定本轮真实 `USER_INPUT` 起始时间戳，跨多轮 `Stop` 自动续跑、切回会话或重载界面均精确延续，任务真正完成后自动收起。

### 2. 对齐 Codex 的完成度、实机试玩与视觉审美审计
- **双轨机制驱动**：发送层通过幂等跳板注入 `<persistent_mode>` 24 小时滚动预算与深度打磨准则；结束层通过原生 `hooks.json` `Stop` Hook 对最大 `4 MB` 会话轨迹（`transcript.jsonl` / `transcript_full.jsonl`）进行增量审计。
- **拒绝程序员画风（Programmer Art）**：针对游戏、Web 应用、UI 动画与模拟系统，强制要求启动实机进程或 `browser` 子智能体模拟真实玩家推进中后期流程，并通过 `read_file` 审查目标分辨率真实截图，消灭几何色块占位、大片死白、文字裁切与交互僵硬。
- **动态零空转 Hook 同步**：仅当本机存在已开启 `∞` 的活跃会话时才将 `hooks.json` 同步落盘；全部关闭后自动卸载，日常普通对话**零额外子进程开销**。

### 3. Powertools 同级免重启原子热更新
- **右键快捷管理**：右键点击底部 `∞` 按钮即可弹出轻量控制面板，一键切换「输入框上方计时胶囊」「后台自动热更」，并支持手动检查与一键触发热更新（发现新版本时 `∞` 右上角亮起微光提示点）。
- **独立进程安全热替换**：采用 `.bundle.gz` + `.sha256` 双重校验，在 Windows 下通过脱钩工作进程安全退出旧伴生进程、原子备份替换目录、探测新伴生进程 `/health` 与渲染层 `bundleHash` 就绪状态；若校验或启动异常，**毫秒级自动回滚旧版**，全程无需关闭或重启 Antigravity。

### 4. 独立运行 & 与原版 Powertools 零冲突并存
- 使用独立 CDP 绑定通道 `__agyPersistentHost` 与 `[[Scopes]]` 零暂停闭包读取技术（**绝不调用 `Debugger.enable` 暂停 V8**），不会阻塞 DevTools 或干扰 `agy-powertools`。
- 两个插件可各自独立自动更新，卸载 `agy-persistent` 时也会自动检测并保留 `agy-powertools` 所需的 `--remote-debugging-port=0` 启动参数。

---

## 工作原理

```mermaid
flowchart LR
  U["用户开启 ∞ 并发送任务"] --> T["幂等发送跳板注入<br/>persistent_mode 24h 预算"]
  T --> E["Agent 执行 & 顶部悬浮<br/>∞ 处理中 实时计时胶囊"]
  E --> S{"执行循环触发<br/>Stop Hook"}
  S -- "后台任务 / 子智能体运行中<br/>(fullyIdle = false)" --> W["响应式休眠等待唤醒<br/>计时胶囊持续计时"]
  W --> E
  S -- "触达调用上限 / 步骤未完 /<br/>代码未验证 / 首轮需实机审计" --> C["注入对抗式完成度与<br/>实机截图审计指令续轮"]
  C --> E
  S -- "需求全部验证达标 或<br/>触发 3 次空转/失败熔断" --> D["平滑结束本轮<br/>自动收起计时胶囊"]
```

---

## 安装与热更新

> **环境要求**：Antigravity `2.33+`（已测试至 `2.43+`）。优先使用系统 Node.js `>= 22.13`；若未安装全局 Node.js，安装器会自动回退使用 Antigravity 内置的 `agy-node`，无需 `npm install` 或管理员权限。

### 方式一：发给 Agent 自动安装（推荐）

将以下提示词直接发送给 Antigravity、Claude Code 或 Codex：

> 请帮我安装 Agy Persistent：https://github.com/citizenll/agy-persistent 。先阅读仓库中的 README.md 和 docs/INSTALL_AGENT.md，使用项目自带的安装脚本完成本地安装，保留我现有的其他插件和客户端配置，不要强制关闭当前客户端。安装后验证插件目录并告知我结果。

详细说明见 [Agent 自动安装指南](docs/INSTALL_AGENT.md)。

### 方式二：命令行安装

克隆仓库或从 [Releases](https://github.com/citizenll/agy-persistent/releases) 下载最新源码包解压后执行：

```powershell
# Windows (PowerShell)
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

```sh
# macOS / Linux / WSL2
sh ./install.sh
```

- 如果当前客户端已开启调试端口（例如已安装过 `agy-powertools`），安装完成后伴生进程会**立即热挂载生效，无需重启客户端**。
- 首次在全新环境安装时，安装器会自动为桌面/启动菜单快捷方式配置 `--remote-debugging-port=0`，重新打开一次 Antigravity 即可生效。

### 免重启热更新与卸载

- **免重启热更新**：在输入框底部 **`∞` 按钮上点击鼠标右键** -> 点击 **检查更新 / 立即热更**（默认开启后台自动检查并在空闲时无感热更，绝不打断正在执行的持续模式轮次）。
- **卸载插件**：
  ```powershell
  # Windows
  powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1

  # macOS / Linux / WSL2
  sh ./uninstall.sh
  ```
  追加 `--keep-data` 参数可在卸载时保留个人设置与会话记录。

---

## 交互与配置

### 输入框交互速查

| 操作 | 作用 |
| :--- | :--- |
| **左键单击 `∞`** | 为当前会话（或新对话草稿）开启 / 关闭持续模式；开启后按钮呈现星云紫高亮 |
| **执行中脉冲与顶部胶囊** | 持续模式运行期间，底部 `∞` 呈现柔和呼吸光晕，输入框正上方居中悬浮 `[ ∞ 处理中 X小时 Y分钟 Z秒 ]` |
| **右键单击 `∞`** | 打开插件控制与热更新面板（开关顶部计时胶囊、开关后台自动热更、检查并一键免重启热更） |

### 本地数据与配置文件

插件所有运行数据均隔离存放在 `~/.gemini/antigravity/plugin_data/agy-persistent/` 下，不污染工作区：

| 路径 / 配置项 | 默认值 | 说明 |
| :--- | :---: | :--- |
| `~/.gemini/config/plugins/agy-persistent/` | — | 插件安装目录（可在客户端 `customization://agy-persistent` 查看） |
| `settings.json` -> `enabled` | `true` | 插件全局总开关 |
| `settings.json` -> `showElapsedPill` | `true` | 是否在持续模式运行期间于输入框上方显示实时计时胶囊 |
| `settings.json` -> `autoCheckUpdates` | `true` | 后台定期检查 GitHub Releases 新版本（含 API 限流 Atom/Web 自动回退） |
| `settings.json` -> `autoInstallUpdates` | `true` | 发现同主版本更新且当前无活跃持续轮次时，后台静默完成免重启热更 |
| `settings.json` -> `language` | `"auto"` | 界面语言（`"auto"` 自动跟随客户端 / `"zh-CN"` / `"zh-TW"` / `"en"`） |
| `<ArtifactDir>/scratch/persistent-goal.json` | 按需生成 | Agent 跨轮次目标状态追踪文件（`active` / `complete` / `blocked`） |

---

## 目录架构

```text
agy-persistent/
├── .github/workflows/
│   ├── ci.yml                      # Ubuntu / Windows / macOS 三平台自动化测试与构建校验
│   └── release.yml                 # 推送 v* 标签自动构建 .bundle.gz + .sha256 + .zip 并发布 Release
├── assets/
│   ├── logo.svg                    # 256×256 立体莫比乌斯星云紫插件图标（含 10% 安全边距）
│   └── hero-preview.svg            # 界面悬浮计时胶囊、底部 ∞ 开关与右键热更浮层矢量预览图
├── docs/
│   └── INSTALL_AGENT.md            # 面向 AI Agent 的标准化自动安装与校验手册
├── lib/
│   ├── atomic-fs.mjs               # Windows 句柄占用安全的原子文件与 JSON 写入工具
│   ├── cdp-host.mjs                # 零 Debugger.enable 的 CDP 目标发现、[[Scopes]] 提取与 RPC 宿主
│   ├── client-ui.js                # 底部 ∞ 按钮、顶部全透明悬浮计时胶囊、右键热更面板与幂等发送跳板
│   ├── launcher.mjs                # 跨平台 --remote-debugging-port=0 启动器修补与多插件共存保护
│   ├── lifecycle.mjs               # 原子安装、目录备份回滚、动态 hooks.json 同步与干净卸载
│   ├── package.mjs                 # 发行包收集、路径安全校验与 Gzip 编解码
│   ├── paths.mjs                   # 跨平台 Antigravity 用户数据、调试端口与插件数据路径解析
│   ├── persistent-mode.mjs         # 会话存储、24h 预算续期、4MB+ 轨迹分析器与 Stop 续轮/熔断评估器
│   ├── runtime-control.mjs         # 本地回环 /health & /stop 控制服务与 Worker 渲染层就绪探针
│   ├── settings.mjs                # 本地设置持久化存储与多语言解析
│   ├── update-manager.mjs          # 独立后台热更工作进程编排器与中断恢复机制
│   ├── updates.mjs                 # GitHub Releases 版本检查器（REST API + Atom/Web 降级回退）
│   └── wsl.mjs                     # WSL2 路径转换与基于标准流的多路复用 TCP-over-stdio CDP 桥接
├── scripts/
│   ├── build-release.mjs           # 生成 dist/*.bundle.gz、*.sha256 与 *.zip 发行产物
│   ├── install.mjs                 # CLI 安装入口（支持 --home 与 --skip-config）
│   ├── persistent-mode-hook.mjs    # 高性能 Stop Hook 命令行入口（始终 fail-open）
│   ├── run-update-worker.cmd       # Windows 脱离父进程树（Job Object）的静态热更启动脚本
│   ├── uninstall.mjs               # CLI 卸载入口（支持 --keep-data）
│   └── update-worker.mjs           # 独立热更守护工作进程入口
├── sidecars/persistent/
│   ├── main.mjs                    # 伴生进程主入口
│   └── sidecar.json                # Antigravity 伴生进程声明（restart_policy: "always"）
├── tests/                          # 基于 node:test 的持续引擎、DOM 交互与热更回滚全链路测试集
├── hooks.json                      # Stop 生命周期钩子模板
├── install.ps1 / install.sh        # Windows / POSIX 一键安装脚本
├── uninstall.ps1 / uninstall.sh    # Windows / POSIX 一键卸载脚本
├── package.json
├── plugin.json                     # Antigravity 官方插件清单
└── project.json                    # 热更新仓库元数据
```

### 本地开发与发版命令

```bash
# 运行全套单元与热更回滚测试
npm test

# 构建发行包（输出至 dist/agy-persistent-v<version>.bundle.gz / .sha256 / .zip）
npm run build:release
```

---

## 开源许可

本项目基于 [MIT License](LICENSE) 开源分发。
