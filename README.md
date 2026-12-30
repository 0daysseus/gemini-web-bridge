# Gemini OpenAI Bridge & `gemini-agent` Plugin

把 Chrome 里**已登录的 Gemini 网页版**封装成三套能力，并直接提供 **Antigravity** 和 **Claude Code** 原生插件：

1. **多 Agent Swarm（Antigravity `/swarm` 的本地替代方案）**：基于本地文件共享消息板（`board.jsonl` + `roster.json` + `plan.json`）和后台 `board-router`，驱动多个 Gemini 网页版 Task 会话协作；Gemini 工作期间**不消耗任何 Antigravity / Claude token**，并支持长达数小时的自动续跑。
2. **`gemini-agent` 单子代理 CLI**：把 Gemini 网页版 Task 会话（可按需挂载任意本地 Shell MCP 连接器，如 [LocalMCP Go](https://github.com/x500x/local-mcp-go)）当作 Claude Code / Antigravity 的子代理（`run` / `send` / `wait` / `status` / `stop` / `resume` / `close`）。
3. **本机 OpenAI 兼容 API + 网页 Goal 自动续跑**：把已登录的 Gemini 网页包装成 `http://127.0.0.1:8317` 的 `/v1/chat/completions`、`/v1/completions`、`/v1/responses`，并支持长任务自动续跑与常开服务器客户端模式。

---

## 目录

- [架构与能力对照](#架构与能力对照)
- [前置条件](#前置条件)
- [完整安装教程](#完整安装教程)
  - [第 1 步：克隆仓库并运行安装脚本](#第-1-步克隆仓库并运行安装脚本)
  - [第 2 步：加载 Chrome 扩展并重启 Chrome](#第-2-步加载-chrome-扩展并重启-chrome)
  - [第 3 步：验证本地桥接服务与 CLI](#第-3-步验证本地桥接服务与-cli)
  - [第 4 步：安装 Antigravity 插件](#第-4-步安装-antigravity-插件)
  - [第 5 步：安装 Claude Code 插件](#第-5-步安装-claude-code-插件)
  - [第 6 步：接入本地 Shell MCP 连接器（推荐 LocalMCP Go）](#第-6-步接入本地-shell-mcp-连接器推荐-localmcp-go)
  - [更新与卸载](#更新与卸载)
- [用法 1：多 Agent Swarm（`/swarm` 替代方案）](#用法-1多-agent-swarm-swarm-替代方案)
- [用法 2：单子代理（`gemini-agent`）](#用法-2单子代理gemini-agent)
- [用法 3：本机 OpenAI 兼容 API](#用法-3本机-openai-兼容-api)
- [用法 4：Goal 模式（网页长任务自动续跑）](#用法-4goal-模式网页长任务自动续跑)
- [进阶用法：客户端/服务器模式（可选）](#进阶用法客户端服务器模式可选)
- [配置与环境变量](#配置与环境变量)
- [测试与插件校验](#测试与插件校验)
- [已知限制与排错](#已知限制与排错)

---

## 架构与能力对照

```text
Antigravity / Claude Code (加载 gemini-agent 插件，调用 gemini-agent CLI)
OpenAI SDK / curl         (HTTP 127.0.0.1:8317)
      │
      ▼
host/native-host.js       (Node.js：Native Messaging Host + HTTP Server + board-router)
      │  stdio (4 字节小端长度前缀 JSON)
      ▼
Chrome 扩展 background.js (请求串行化、发送锁、刷新限流、重启恢复)
      │  chrome.tabs.sendMessage
      ▼
extension/content.js & goal.js (gemini.google.com 页面内：选模型、挂连接器、发消息、自动续跑)
      │
      ▼
Gemini 网页版 Task 会话   (通过任意本地 Shell MCP 连接器如 LocalMCP 读写本地仓库与 <swarm_dir>/board.jsonl)
```

### 为什么用 `gemini-agent swarm` 替代 Antigravity `/swarm`？

| 维度 | Antigravity 内置 `/swarm` | 本仓库 `gemini-agent swarm` |
| --- | --- | --- |
| 额度与成本 | 消耗 Antigravity / 主模型额度 | 走已登录 Gemini 网页版额度，协调端 `board wait` 阻塞等待**零 token 消耗** |
| 支持的宿主 | 仅 Antigravity | **同时提供 Antigravity 与 Claude Code 插件**，两端共用同一套 CLI 与消息板 |
| 长任务续航 | 受单次会话限制 | 内置 Goal 模式自动续跑，可跨数小时运行直到 `GOAL_STATUS: COMPLETE` |
| 协作协议 | 内存态消息板 | 本地文件驱动（`board.jsonl` 跨进程原子锁、`roster.json` 文件围栏、`plan.json`、`artifacts/`），离线可读可审计 |
| 风控与防冲突 | 平台托管 | 全局发送串行锁、防抖聚合（6s）、发送间隔（15s）、活跃标签上限（默认 2）与刷新配额控制，避免抢焦点与 Google `/sorry/` 验证 |

### 仓库插件清单

本仓库根目录同时兼容两个平台的原生插件规范，无需二次打包：

| 平台 | 清单文件 | 提供的组件 |
| --- | --- | --- |
| **Antigravity** | `plugin.json` | `skills/gemini-agent/SKILL.md` |
| **Claude Code** | `.claude-plugin/plugin.json`、`.claude-plugin/marketplace.json` | `skills/gemini-agent/SKILL.md`、`bin/gemini-agent` |

---

## 前置条件

1. **Node.js 18+**（运行 `host/native-host.js` 与 `bin/gemini-agent`，**零第三方 npm 依赖**）。
2. **Google Chrome / Chromium**（支持 Linux 与 macOS），并已在浏览器中正常登录 <https://gemini.google.com>。
3. **本机 Shell MCP 连接器（仅本地代码操作 / Swarm 协作需要，可选）**：
   - 仅使用 OpenAI 兼容 API、网页 Goal 续跑、或纯问答/调研类子代理（`--connectors ""`）时**不需要**任何本地 MCP 连接器。
   - 若要让 Gemini 网页子代理或 `gemini-agent swarm` worker 读写本地仓库、跑测试、操作 `board.jsonl`，需要给 Gemini 网页版接上一个本地 Shell/文件 MCP 连接器——**不绑定特定工具**，推荐使用开源的 [x500x/local-mcp-go](https://github.com/x500x/local-mcp-go)，详见 [第 6 步](#第-6-步接入本地-shell-mcp-连接器推荐-localmcp-go)。
4. **使用插件时**：本机已安装 Antigravity（`agy` CLI 或桌面端）和/或 Claude Code（`claude` CLI）。

---

## 完整安装教程

> 如果你**只需要网页端的 Goal 自动续跑面板**，跳过第 1 步，直接执行第 2 步加载 Chrome 扩展即可。

### 第 1 步：克隆仓库并运行安装脚本

```bash
git clone <你的仓库地址> gemini-web-bridge
cd gemini-web-bridge
./install.sh
```

`./install.sh` 默认会完成三件事（支持重复执行，幂等）：

1. 向已检测到的 Chrome / Chromium 配置目录写入 Native Messaging Host 清单 `NativeMessagingHosts/com.gemini_bridge.json`（可通过 `CHROME_CONFIG=/path/to/chrome-dir ./install.sh` 指定自定义目录）。
2. 创建 `~/.config/gemini-web-bridge`，并将 `bin/gemini-agent` 链接到 `~/.local/bin/gemini-agent`。
3. 自动检测本机是否安装了 `agy` / `claude`，并安装对应的 **Antigravity 插件**与 **Claude Code 插件**（如果曾通过旧版 `install.sh` 创建过 `~/.claude/skills/gemini-agent` 符号链接，会自动清理以避免重复加载）。

常用选项：

```bash
./install.sh --no-plugins    # 仅安装 Chrome Native Host 与 gemini-agent 命令（稍后手动装插件）
./install.sh --plugins-only  # 仅安装/刷新 Antigravity 与 Claude Code 插件
./install.sh --link-agy      # Antigravity 用符号链接安装插件（本地改 SKILL.md 立即生效）
```

确认 `~/.local/bin` 在你的 `PATH` 中（确保终端、Antigravity、Claude Code 以及本地 Shell MCP 连接器执行的命令都能直接找到 `gemini-agent`）：

```bash
which gemini-agent   # 应输出 ~/.local/bin/gemini-agent
```

### 第 2 步：加载 Chrome 扩展并重启 Chrome

1. 在 Chrome 地址栏打开 `chrome://extensions`。
2. 打开右上角 **「开发者模式」**。
3. 点击 **「加载已解压的扩展程序」**，选择本仓库里的 `extension/` 目录。
4. 确认扩展 ID 为固定值 `oljmjcbgfjjdjcfdakkkpjhbbjnhdaba`（由 `extension/manifest.json` 的 `key` 决定；若你修改了 `key`，需同步修改 `NativeMessagingHosts/com.gemini_bridge.json` 里的 `allowed_origins`）。
5. **完全退出并重启 Chrome**（Chrome 只在启动时读取 `NativeMessagingHosts` 清单，仅刷新扩展页不会生效）。
6. 重启后点击工具栏里的 **Gemini Bridge** 图标，应显示 **「已连接」**；若未连上，点一次 **「测试标签页」** 确认 content script 已注入。

### 第 3 步：验证本地桥接服务与 CLI

```bash
curl -s http://127.0.0.1:8317/health
gemini-agent --help
gemini-agent list
```

> 端口 `8317` 被占用时会自动顺延寻找空闲端口，实际端口写在 `~/.config/gemini-web-bridge/port`，服务日志在 `~/.config/gemini-web-bridge/host.log`。

### 第 4 步：安装 Antigravity 插件

如果第 1 步已经运行过默认 `./install.sh`，Antigravity 插件已经安装完成；如需手动安装或从远程仓库安装，任选其一：

**方式 A：通过 `agy` CLI 安装（推荐）**

```bash
# 从本地仓库安装
agy plugin install /abs/path/to/gemini-web-bridge

# 或从 GitHub 仓库直接安装
agy plugin install https://github.com/<owner>/<repo>
```

**方式 B：符号链接安装（适合本地开发，修改 `skills/` 无需重新安装）**

```bash
mkdir -p ~/.gemini/config/plugins
ln -sfn /abs/path/to/gemini-web-bridge ~/.gemini/config/plugins/gemini-agent
```

**验证安装：**

```bash
agy plugin list
# 应看到：
# - gemini-agent (enabled, 0.9.16)
#     Components: 1 skill
```

在 Antigravity 会话中直接输入 `/gemini-agent`，或直接要求「用 gemini-agent 开一个 swarm 并行处理」即可触发。

> 注意：`agy plugin install <本地目录>` 会复制文件到 `~/.gemini/config/plugins/gemini-agent`。本地更新仓库代码后，重新执行一次 `agy plugin install /abs/path/to/gemini-web-bridge`（或改用方式 B 符号链接）。

### 第 5 步：安装 Claude Code 插件

如果第 1 步已经运行过默认 `./install.sh`，Claude Code 插件已经安装完成；如需手动安装，任选其一：

**方式 A：从本地克隆目录安装（推荐，原地加载，修改立即生效）**

```bash
claude plugin marketplace add /abs/path/to/gemini-web-bridge
claude plugin install gemini-agent@gemini-web-bridge
```

**方式 B：在 Claude Code 会话内从 GitHub 一步安装（Claude Code >= 2.1.275）**

```text
/plugin install gemini-agent --marketplace <owner>/<repo>
```

（较旧版本可在终端执行 `claude plugin marketplace add <owner>/<repo> && claude plugin install gemini-agent@gemini-web-bridge`。）

**方式 C：单次会话临时加载（不写入用户配置）**

```bash
claude --plugin-dir /abs/path/to/gemini-web-bridge
```

**验证安装：**

```bash
claude plugin list
# 应看到 gemini-agent@gemini-web-bridge (Status: ✔ enabled)
```

> 提示：Claude Code 插件会自动提供 `skills/gemini-agent/SKILL.md` 和 `bin/gemini-agent`。如果你此前手动在 `~/.claude/skills/gemini-agent` 建过符号链接，安装插件后请删除该旧链接，避免技能重复出现。

### 第 6 步：接入本地 Shell MCP 连接器（推荐 LocalMCP Go）

Gemini 网页版运行在云端浏览器沙箱里，本身无法直接读写本机磁盘或执行终端命令。不同场景对本地 MCP 的需求如下：

| 使用场景 | 是否需要本地 Shell MCP | 说明 |
| --- | --- | --- |
| 本机 OpenAI 兼容 API（`/v1/chat/completions` 等） | 不需要 | 直接调用即可 |
| 纯推理 / 联网调研类单子代理 | 不需要 | 传 `--connectors ""` 即可 |
| 本地改代码、跑测试、多 Agent `swarm` 协作 | **需要** | Gemini worker 需通过 MCP 读写本机仓库并调用 `gemini-agent board post/read` |

本仓库**不绑定任何私有或特定 MCP 服务端**——扩展只负责在 Gemini 输入框中输入 `@<连接器名>` 并点选你在 Gemini 网页端绑定的自定义 MCP 连接器。只要该 MCP 网关支持 **Streamable HTTP** 暴露给 Gemini 网页端，并提供**本机文件读写 + Shell 命令执行**能力，就能直接搭配本仓库使用。

#### 可选的开源本地 Shell MCP 工具

| 工具 | 特点 | 适用人群 |
| --- | --- | --- |
| **[x500x/local-mcp-go](https://github.com/x500x/local-mcp-go)**（推荐） | Apache-2.0，纯 Go 零 CGo 单二进制，支持 Windows / macOS / Linux / Android，自带 `/admin` 网页控制台、目录白名单、权限开关与 9 种公网隧道（Cloudflare / Tailscale Funnel / FRP 等） | 大多数用户开箱即用 |
| **[ssesweb/local-mcp](https://github.com/ssesweb/local-mcp)** | `local-mcp-go` 的原版跨平台桌面端 | 习惯桌面 GUI 的用户 |
| **[DesktopCommanderMCP](https://github.com/wonderwhy-er/DesktopCommanderMCP)** | 开源终端与 diff 代码编辑 MCP，支持通过远程中继接入云端网页 AI | 需要免自建隧道中继的用户 |
| **自建 Streamable HTTP Shell MCP** | 如 Rust `shell-mcp`，或用 `mcp-proxy` 将任意本地 `stdio` Shell MCP 通过 Cloudflare Tunnel / Tailscale Funnel 暴露 | 已有自有网关或服务器运维环境的用户 |

#### 搭配 [LocalMCP Go](https://github.com/x500x/local-mcp-go) 的四步配置

1. **安装并启动 `localmcp`**（把**代码工作目录**和 **swarm 消息板目录**都加入 `--root` 白名单，开启文件写入与 Shell 权限）：
   ```bash
   # macOS / Linux 一键安装（Windows 可直接在 Releases 下载单文件 .exe）
   curl -fsSL https://raw.githubusercontent.com/x500x/local-mcp-go/main/scripts/install.sh | bash

   # 授权你的代码目录和 swarm 目录（可多次传 --root）
   localmcp start --full-control --root /abs/path/to/workspace --root /abs/path/to/swarm
   ```
   > 长期使用建议在 `/admin → 公网隧道` 或命令行使用固定地址模式（如 `cloudflare_auth`、`tailscale_funnel`、`frp_custom`），避免重启后临时隧道域名变化导致 Gemini 需要重新绑定。
2. **复制公网 `/mcp` 地址**：打开 `http://127.0.0.1:8787/admin`，在 **「公网隧道」** 开启隧道，再在 **「概览与接入」** 复制带 `secret-key` 的公网 `/mcp` 地址。
3. **在 Gemini 网页端绑定连接器**：打开 <https://gemini.google.com> → **「设置 → 关联应用 / 自定义」**，粘贴刚才的 `/mcp` 地址并保存（记下保存的连接器名称，例如 `LocalMCP`）。
4. **把连接器名称告诉 `gemini-agent`**（以下四选一，优先级从高到低）：
   - **命令行参数**（单次或单个 swarm 覆盖）：
     ```bash
     gemini-agent swarm init --dir /abs/path/to/swarm --goal "..." --connectors "LocalMCP"
     gemini-agent run --connectors "LocalMCP" "运行 pytest 并修复失败用例"
     ```
   - **环境变量**：
     ```bash
     export GEMINI_AGENT_CONNECTORS="LocalMCP"
     ```
   - **全局配置文件**（`~/.config/gemini-web-bridge/config.json`，写入后所有 `run` / `swarm` 默认生效）：
     ```json
     {
       "defaultConnectors": "LocalMCP"
     }
     ```
   - **网页 Goal 面板勾选**：在 Gemini 网页右下角 Goal 面板勾选一次 `LocalMCP`，面板会自动记住；未传命令行/环境变量/配置项时默认沿用面板设置。

> **搭配注意事项**：
> - `swarm` 模式下，请确保 `<swarm_dir>`（若省略 `--dir` 绝对路径，默认位于 `~/.config/gemini-web-bridge/swarms/<name>`）和代码仓库都在 `localmcp` 的 `--root` 目录白名单内，且 `localmcp` 执行命令时的 `PATH` 包含 `~/.local/bin`（能找到 `gemini-agent`）。
> - 安全起见，只把需要让 AI 操作的工作目录加入 `--root` 白名单，避免暴露 SSH 私钥或凭据目录；若链接泄露可在 `/admin → 安全` 一键轮换 `SECRET_KEY`。

### 更新与卸载

- **修改 `extension/` 或 `host/` 后必须重载扩展**：
  ```bash
  gemini-agent reload-extension
  ```
  只重启 Chrome 不够：Chrome 可能继续运行缓存的旧版 background service worker，导致页面脚本与后台脚本版本不一致。
- **更新插件内容（`skills/`）后**：
  - Antigravity：如用 `agy plugin install` 安装，重新执行 `agy plugin install /abs/path/to/gemini-web-bridge`；如用 `--link-agy` 符号链接，立即生效。
  - Claude Code：本地目录 marketplace 为原地加载，下次会话或执行 `/reload-plugins` 即生效。
- **卸载**：
  ```bash
  ./uninstall.sh
  ```
  卸载脚本会清理 Native Messaging Host 清单、`~/.local/bin/gemini-agent` 链接以及 Antigravity / Claude Code 插件，保留 `~/.config/gemini-web-bridge` 下的个人配置与日志。Chrome 扩展请在 `chrome://extensions` 中手动移除。

---

## 用法 1：多 Agent Swarm（`/swarm` 替代方案）

在 `gemini-agent` 之上提供文件驱动的多 Agent 协作总线（默认模型 `neon`）：

- **共享目录结构**（`<swarm_dir>`）：
  - `board.jsonl`：带跨进程原子锁的单调 `#seq` 追加式消息板
  - `roster.json`：成员、模型、Gemini 会话 ID、worktree / 文件所有权围栏、投递游标
  - `plan.json`：总目标与各线程状态表
  - `artifacts/`：大日志、diff、基准数据表（按绝对路径共享，不刷屏消息板）
- **后台 `board-router`**（集成在 `host/native-host.js`）：
  - `fs.watch` 监听已注册 swarm 目录的 `board.jsonl`
  - 对突发 `@mention` 做防抖聚合（默认 `6s` 合并为一条 prompt）
  - 通过全局串行发送队列、最小发送间隔（默认 `15s`）和并发活跃标签上限（默认 `2`）避免焦点互抢与 Google 人机验证
  - worker 正在生成时暂存非紧急 `@mention`（`--urgent` 可中途插话）
  - worker 结束却漏发 board 时，自动把末轮回复镜像到 `@coordinator`
- **离线可用**：`gemini-agent board post / read / wait` 直接读写本地文件；Gemini worker 通过本地 Shell MCP 连接器直接调用，`board wait` 阻塞等待 `@mention` 不消耗任何 token。

```bash
# 1. 初始化 swarm（默认 --model neon --max-tabs 2 --debounce 6 --send-gap 15；按需传 --connectors 指定你的连接器名）
gemini-agent swarm init --dir /abs/path/to/swarm --goal "修复回归并完成性能验证" --model neon --connectors "LocalMCP"

# 2. 启动带文件围栏的 worker（同一 worktree 内禁止文件围栏重叠，除非显式 --allow-overlap）
gemini-agent swarm add --dir /abs/path/to/swarm --name impl-a \
  --worktree /abs/path/to/repo --files "src/module_a/*" - <<'EOF'
修复 module_a 的边界回归，补充本地单元测试并给出验证输出。
EOF

# 3. 协调与等待（board wait 阻塞期间零 token 消耗）
gemini-agent swarm status --dir /abs/path/to/swarm
gemini-agent board read --dir /abs/path/to/swarm --since 0
gemini-agent board wait --dir /abs/path/to/swarm --for coordinator --timeout 30

# 4. 通过消息板给 worker 发消息（board-router 自动聚合唤醒）或紧急插话
gemini-agent board post --dir /abs/path/to/swarm --from coordinator "@impl-a 请同时核对边界用例"
gemini-agent swarm send --dir /abs/path/to/swarm impl-a --urgent "暂停当前方案，改用方案 B"

# 5. 更新共享计划、切换模型、暂停/终止/关闭
gemini-agent swarm plan --dir /abs/path/to/swarm thread "Module A 修复" --owner impl-a --status in_progress --summary "定位中"
gemini-agent swarm model --dir /abs/path/to/swarm all neon
gemini-agent swarm stop --dir /abs/path/to/swarm impl-a
gemini-agent swarm resume --dir /abs/path/to/swarm impl-a
gemini-agent swarm kill --dir /abs/path/to/swarm impl-a
gemini-agent swarm close --dir /abs/path/to/swarm
```

---

## 用法 2：单子代理（`gemini-agent`）

`bin/gemini-agent` 对应 Claude Code / Antigravity 的子代理工作流：交给它一个自包含任务，它在 Gemini 网页上开一个 Task 模式新会话自动续跑，直到模型报告 `GOAL_STATUS: COMPLETE` 或 `GOAL_STATUS: BLOCKED: <原因>`。

| Claude Code 子代理 | `gemini-agent` |
| --- | --- |
| Agent（前台等待结果） | `gemini-agent run "<任务>"` |
| Agent（后台启动） | `gemini-agent run -d "<任务>"`（打印会话 ID 后立即返回） |
| SendMessage（保留上下文继续 / 中途插话） | `gemini-agent send <id> "<消息>"`（运行中发送即中途 steer） |
| 等待后台子代理完成 | `gemini-agent wait <id> [--timeout 分钟]` |
| 查看状态 / 回复 | `gemini-agent status <id>` / `gemini-agent result <id> [--all]` |
| 列出子代理 | `gemini-agent list`（`--all` 包含网页 Goal 面板手动开的会话） |
| 停止 / 恢复 | `gemini-agent stop <id>` / `gemini-agent resume <id>` |
| 关闭标签页 | `gemini-agent close <id>`（保留记录，可 `resume`；`--forget` 连记录一并删除） |

```bash
gemini-agent run --model neon --name fix-tests "让 /path/to/repo 的 pytest 全部通过，不许删测试。验收：pytest 退出码 0"
gemini-agent send 0123456789abcdef "改了哪些文件？"
gemini-agent status 0123456789abcdef
gemini-agent close 0123456789abcdef
```

关键行为说明：

- **会话 ID**：即 Gemini 会话地址末尾的 16 位十六进制（`https://gemini.google.com/app/<id>`），关闭标签页或重启 Chrome 后仍可继续操作；`<id>` 也支持直接传入完整 URL。
- **默认值**：Task 模式；单子代理默认模型为 `GEMINI_AGENT_MODEL` 或 `config.json` 的 `defaultModel`（回退 `carbon`，支持 `--model neon|hydrogen|carbon|auto`）；连接器按 `--connectors` → `GEMINI_AGENT_CONNECTORS` → `config.json` 的 `defaultConnectors` → Goal 面板保存项依次解析（不需要连接器时传 `--connectors ""`）；轮数预算沿用面板设置（`--max-turns 0` 不限）。每条消息（含自动续跑）都会挂上连接器。
- **输出与退出码**：stdout 首行为 `[gemini-agent] session=<id> status=<状态> turns=<轮数> url=…`，空一行后为回复正文；所有命令支持 `--json` 与 `--`。退出码：`0` 完成，`2` 阻塞，`3` 暂停或预算用完，`124` 等待超时（会话仍在跑），`1` 出错。
- **`send` 与 `resume`**：`send` 会重新激活目标直到再次报告完成（`send --goal "<新目标>"` 可同时替换目标）；已完成的会话直接 `resume` 不会触发新动作，需用 `send`。
- **专用窗口与并发发送安全**：所有子代理标签页集中在单独窗口里，会话进入非运行状态 2 分钟后自动关闭标签页（回复保留在扩展存储里，`result` 仍可读，`send`/`resume` 自动重开）；API 专用窗口空闲 10 分钟后自动关闭。多标签页共用一把发送锁并核对会话编号与输入框草稿，防止 Gemini 的共享 localStorage 草稿互相串扰。

---

## 用法 3：本机 OpenAI 兼容 API

不需要 API key、无需导出 cookie，直接复用 Chrome 登录态，支持 `/v1/chat/completions`（含 `stream`）、`/v1/completions`、`/v1/responses`、`/v1/models`、`/health`。

```bash
curl -s http://127.0.0.1:8317/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"gemini-web","messages":[{"role":"user","content":"用一句话解释什么是熵"}]}'
```

Python OpenAI SDK：

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8317/v1", api_key="dummy")
print(client.chat.completions.create(
    model="gemini-web",
    messages=[{"role": "user", "content": "写一首关于秋天的短诗"}],
).choices[0].message.content)
```

Responses API：

```bash
curl -s http://127.0.0.1:8317/v1/responses \
  -H 'content-type: application/json' \
  -d '{"model":"gemini-web","input":"你好"}'
```

### 选模型、Chat/Task 模式、连接器与新对话

```bash
curl -s http://127.0.0.1:8317/v1/chat/completions -H 'content-type: application/json' -d '{
  "model": "gemini-web-neon",
  "gemini": { "mode": "task", "connectors": ["LocalMCP"], "newChat": true, "timeoutMs": 180000 },
  "messages": [{ "role": "user", "content": "..." }]
}'
```

- **模型**：`gemini-web-<名字>`（`auto` / `hydrogen` / `neon` / `carbon`，`/v1/models` 可查）；只写 `gemini-web` 则保持页面当前选择。模型在发送前最后一步切换并核对，兼容 Gemini Voyager 的默认模型覆盖。
- **模式**：`gemini.mode` 可选 `chat` 或 `task`（该开关仅在新对话显示，当前会话无此开关时会自动先点「新聊天」）。
- **连接器**：`gemini.connectors` 为数组或逗号分隔字符串，逐个输入 `@名字` 并点选菜单项；菜单中不存在时直接报错，不退回纯文本。
- **专属标签页**：API 请求固定落在扩展单独窗口里的专用标签页中，不干扰你手动聊天的会话。
- **后台定时器保活**：扩展在每个 Gemini 页面里维持一条本页回环 WebRTC DataChannel（不出本机），避免标签页在后台超过 5 分钟后被 Chrome 降频到每分钟一次。

---

## 用法 4：Goal 模式（网页长任务自动续跑）

Gemini 网页单轮有调用上限，长任务会中途停下。打开任意 Gemini 对话，点击右下角 **Goal** 面板，填目标并点「开始」，即可在 Gemini 空闲且目标未完成时自动发送续跑消息（规则沿用 Codex `codex-rs/ext/goal`）。

- **空闲判定**：无「停止」按钮、无思考指示，且末条回复连续 8 秒（可调）无变化。
- **终止判定**：回复独立一行以 `GOAL_STATUS: COMPLETE` 或 `GOAL_STATUS: BLOCKED: 原因` 结尾、手动暂停、连续报错置为阻塞或轮数预算耗尽。判定逻辑位于无 DOM 依赖的 `extension/goal-core.js`，页面与面板逻辑位于 `extension/goal.js`。
- **连接器与自动点 Allow**：自动识别最近一次消息用到的 `@` 连接器并在续跑时重新挂载；遇到「Let Gemini share info to complete your task?」时默认自动点 Allow（可在面板关闭改为弹通知）；运行中的目标会自动点掉 Gemini 的「Time for a break?」提醒，它会挡住输入。
- **报错退避与防验证码限流**：发送后 90 秒无新回复重发（连续 3 次阻塞）；空回复/报错按 1、2、4… 分钟退避（连续 6 次阻塞）。所有标签页共享刷新额度（默认任意两次刷新至少间隔 30 秒，每小时最多 60 次，见 `extension/background.js` 顶部的 `RELOAD_GAP_MS` 和 `RELOADS_PER_HOUR`），防止触发 Google「unusual traffic」验证。
- **切前台发消息说明**：后台标签页直接发消息不可靠，因此发送续跑消息时会短暂切到前台几秒再切回原窗口。如需彻底免打扰，给 Chrome 加启动参数 `--disable-backgrounding-occluded-windows --disable-background-timer-throttling` 并让每个目标会话独占一个窗口。
- **多标签防重与断页恢复**：同一会话开在多个标签页时仅一个负责发送；运行中的目标标签页被意外关闭时，扩展会在 30 秒内自动在后台重开续跑。

---

## 进阶用法：客户端/服务器模式（可选）

日常在自己电脑上开着 Chrome 即可直接运行，无需任何后台守护进程或 `systemd`。

如果你希望笔记本休眠时也能继续跑长任务，可以让一台常开机器（登录同一 Google 账号，安装扩展与 native host）承担执行，笔记本浏览器只作远程控制面板：

- **服务器**：在 `~/.config/gemini-web-bridge/config.json` 中设置密钥 `{"key": "你的密钥"}`（所有请求需带 `Authorization: Bearer <key>`，`gemini-agent` 会自动读取该文件），再通过反向代理或隧道（如 Cloudflare Tunnel、Tailscale 等）将域名转发到 `http://127.0.0.1:8317`。
- **客户端**：仅加载 Chrome 扩展（无需跑 `install.sh`），在扩展弹窗中填入「目标服务器」域名和「服务器密钥」，之后面板的开始/暂停/继续/清除均转发给服务器执行。
- **断网与重启恢复**：目标状态保存在扩展存储中，Chrome 重启后会自动按刷新配额把仍为「运行中」的目标逐个重开续跑；遇到人机验证页会把它切到最前面（每次只切一次，不会反复抢），通过之前暂停发送、刷新和打开页面；开机断网停在错误页时每 30 秒自动重试。

---

## 配置与环境变量

| 环境变量 / 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `GEMINI_BRIDGE_PORT` | `8317` | 本机 HTTP 起始监听端口 |
| `GEMINI_BRIDGE_HOST` | `127.0.0.1` | 监听地址（改 `0.0.0.0` 会暴露到局域网） |
| `GEMINI_BRIDGE_KEY` | 空 | API 鉴权密钥（也可写在 `~/.config/gemini-web-bridge/config.json` 的 `key` 字段） |
| `GEMINI_BRIDGE_URL` | 本机 `127.0.0.1:<port>` | `gemini-agent` 连接的桥接地址（可指向远端服务器） |
| `GEMINI_BRIDGE_FRESH_CHAT` | `0` | `1` = 每条 API 请求自动新开聊天 |
| `GEMINI_BRIDGE_STATE` | `~/.config/gemini-web-bridge` | 存放 `port`、`host.log`、`config.json` 与 swarm 注册表 |
| `GEMINI_AGENT_MODEL` | `carbon`（`swarm` 默认 `neon`） | `gemini-agent run` 默认模型（也可在 `config.json` 设 `defaultModel`） |
| `GEMINI_AGENT_CONNECTORS` | 沿用 Goal 面板设置 | `gemini-agent run` / `swarm` 默认挂载的 `@` 连接器名，逗号分隔（如 `LocalMCP`；也可在 `config.json` 设 `defaultConnectors`） |

扩展弹窗（popup）里也可以修改默认超时与「每条请求新开聊天」。

---

## 测试与插件校验

```bash
# 1. 插件清单校验
agy plugin validate . --strict
claude plugin validate --strict .

# 2. 单元与协议测试
node tests/smoke.mjs                                    # stub 模式，验证 HTTP API 形状
node tests/native-framing.mjs                           # native messaging 长度前缀协议
node tests/swarm-store.test.mjs                         # swarm 存储与原子锁
node tests/board-router.test.mjs                        # board-router 防抖、限流与镜像
./tests/run-content-test.sh                             # headless Chrome + mock 页验证 content.js
./tests/run-goal-test.sh                                # goal 判定单测 + mock 页三轮续跑至 COMPLETE

# 3. 完整 Chrome 端到端测试
node tests/e2e-full.mjs                                 # 真实 Chrome + 扩展 + HTTP 链路（约 8s）
node tests/e2e-agent.mjs                                # gemini-agent 完整链路（约 5min）
node tests/e2e-parallel-send.mjs                        # 多会话并发发送锁与草稿隔离
node tests/e2e-remote.mjs                               # 服务器/客户端双 Chrome 协同
node tests/e2e-offline.mjs                              # 断网错误页自动恢复
node tests/e2e-check-page.mjs                           # 人机验证页切到最前、期间暂停发送；自动关掉 "Time for a break?"（HEADED=1 用真实窗口）
```

---

## 已知限制与排错

- **非逐 token 流式**：Gemini 网页未暴露逐 token 流，`stream: true` 会在全文生成后一次性返回。
- **网页 DOM 变更**：若遇到 `Gemini editor not found`，更新 `extension/content.js` 顶部的选择器表 `SEL`。
- **速率限制与人机验证**：走网页额度，避免并发刷请求；若 `502 Gemini did not answer`，请检查 Gemini 标签页是否卡在登录页或人机验证页。
- **popup 显示「未连接」**：核对 `NativeMessagingHosts/com.gemini_bridge.json` 路径和 `allowed_origins` 里的扩展 ID，查看 `~/.config/gemini-web-bridge/host.log`，并**完全退出重启 Chrome**。
- **修改扩展代码后不生效**：执行 `gemini-agent reload-extension` 强制重载 service worker。
- **提示 `NOT attached: the @ menu did not offer them`**：传入的 `--connectors` 名称（或 Goal 面板保存的连接器名）与你在 Gemini 网页端实际配置的自定义 MCP 连接器名称不一致。请在 Gemini 输入框输入 `@` 核对精确名称，然后通过 `--connectors "<名称>"`、`GEMINI_AGENT_CONNECTORS` 或 `config.json` 的 `defaultConnectors` 指定；纯推理任务无需连接器时传 `--connectors ""`。
- **插件技能出现重复**：若安装插件后看到两个 `gemini-agent` skill，检查并删除旧的 `~/.claude/skills/gemini-agent` 符号链接。
- **`gemini-agent: command not found`**：确认 `~/.local/bin` 已加入 `PATH`，或重新运行 `./install.sh`。
- **免责提示**：本工具仅用于个人已登录网页额度的本地复用，非 Google 官方 API；大流量生产场景请使用官方 API。
