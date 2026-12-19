# agent-hud-bridge

以 **Even Realities G2 Terminal Mode** 为 Oracle 的多 Coding Agent 桥接网关与移动端 HUD。

通过统一的 **ACP v1（Agent Client Protocol）** 标准协议连接你电脑上已安装并登录的本地 Agent，并通过精简的 Even 兼容 HTTP/SSE 接口（带固定 Token 与断点重连序号）推送到手机/眼镜 HUD。

## 支持的 Agent（ACP）

| Provider ID | Agent | 启动命令 | 备注 |
| :--- | :--- | :--- | :--- |
| `antigravity` | Antigravity | `agy acp` | 原生 ACP（需 `agy >= 1.5.15`） |
| `cursor` | Cursor | `agent acp` | 原生 ACP（自动探测 `PATH` 与 `~/.local/bin/agent`） |
| `codex` | Codex | `codex-acp` | 需先安装 `npm i -g @agentclientprotocol/codex-acp` |
| `claude` | Claude Code | `claude-agent-acp` | 可选，需先安装 `npm i -g @agentclientprotocol/claude-agent-acp` |
| `demo` | Demo Simulator | 内置 | 无需本地 Agent，随时体验完整 4 状态交互 |

## 对齐 Even Terminal Mode 的 4 个核心状态

1. **Quiet Progress（静默进度）**：暗绿状态条 + 最近执行尾巴流 + 耗时计时器 + 中断按钮。
2. **Action Required（高亮待办）**：权限审批（允许 / 拒绝）与紧凑 A/B/C 选择卡（可展开详情并用语音播报）。
3. **Hold/Tap-to-Talk（语音指令闭环）**：点击说话立即打断播报，自动按当前状态路由（确认/拒绝、选 A/B/C、`新对话 ...`、停止、继续下指令），并保留文字输入框兜底。
4. **Multi-Session Overview（多会话概览）**：实时汇总多个会话状态（待办置顶），支持 15 秒“刚播报会话优先回复”以及 **G2 576×288 镜片仿真视图** 切换。

## 快速启动（在你的电脑上）

```sh
# 1. 可选：如需接入 Codex / Claude Code，先安装官方 ACP 适配器
npm install -g @agentclientprotocol/codex-acp

# 2. 启动桥接服务（默认端口 3456，自动持久化 Token 到 ~/.agent-hud-bridge/config.json）
pnpm install
pnpm run build
pnpm start
```

终端会打印局域网 URL 与配对二维码；手机连同一 Wi-Fi 扫码打开即可（外网跨 5G 建议配合 Tailscale 或 Cloudflare Tunnel 使用 `--public-url`）。

## HTTP / SSE 接口

所有 `/api/*` 接口均需携带 `Authorization: Bearer <token>`（或首次打开 `/?token=<token>` 自动写入 `HttpOnly` cookie）：

- `GET  /api/info` — 服务状态与版本
- `GET  /api/providers` — 探测本机可用 Agent（支持 `?refresh=1`）
- `GET  /api/sessions` — 所有会话快照（待办优先排序）
- `GET  /api/sessions/:id/history` — 会话历史尾巴流
- `GET  /api/events` — SSE 实时事件流（支持 `Last-Event-ID` / `?afterSeq=` 断线补发）
- `POST /api/prompt` — 新建会话或继续发送指令
- `POST /api/permission-response` — 提交审批允许 / 拒绝
- `POST /api/question-response` — 提交 A/B/C 或自定义回答
- `POST /api/interrupt` — 中断当前轮执行
- `POST /api/demo/scenario` — 触发内置演示场景（`multi-session` / `approval` / `question` / `error`）

## 开发与验证

```sh
pnpm run typecheck
pnpm run build
pnpm test
```

## License

MIT
