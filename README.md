# Agent Session Bridge — 跨会话互通与子会话拉起（CC → AGY）MCP + Skill 导出包

本目录导出了用于 **多会话互通** 和 **跨 Agent 拉起子会话（如用 Claude Code 指挥 Antigravity / Codex）** 的完整 MCP 工具定义、服务端/桥接源码、Daemon 编排逻辑和内置协作 Skill。

---

## 目录结构

```text
agent-session-bridge/
├── README.md
├── skills/
│   └── working-with-other-sessions/
│       └── SKILL.md                   # 内置跨 session 协作 Skill（可直接复用）
├── mcp/
│   ├── schemas/                       # 4 个核心 MCP 工具的 JSON Schema
│   │   ├── list_sessions.json
│   │   ├── message_session.json
│   │   ├── start_sub_session.json
│   │   └── sub_session_agents.json
│   └── src/
│       ├── sessionTools.ts            # 4 个工具的 Zod schema、描述与统一返回格式
│       ├── startMcpServer.ts          # Stateless StreamableHTTP MCP Server（Claude Code 等直连）
│       ├── mcpStdioBridge.ts          # Stdio → StreamableHTTP MCP 桥接（Codex / ACP / AGY 使用）
│       └── agent-bridge-mcp.mjs       # stdio bridge 可执行入口
└── daemon/
    ├── builtinSkills.ts               # 内置 Skill 注册与下发源码
    ├── sessionMessages.ts             # 会话寻址、消息头([A message from ...])、元信息、限流
    ├── subSessions.ts                 # 子会话并发/频率上限、权限不越级(modeCeiling)、结果格式化
    ├── collaboration.ts               # 同项目/跨项目授权规则与安全边界
    ├── collaborationGate.ts           # 跨项目审批闸门与双会话防死循环刹车(20条/30分钟)
    ├── acpAgentConfig.ts              # ACP Agent 启动配置（antigravity → `agy acp`）
    └── run-subsession-excerpt.ts      # daemon 中 startSubSession / subSessionAgents / onSubSessionTurnEnd / IPC 分发核心代码
```

---

## 核心 MCP 工具（4 个）

| 工具名 | 作用 | 关键参数 |
| --- | --- | --- |
| `list_sessions` | 列出本机同项目（或经审批的跨项目）会话（id、标题、agent、状态、目录） | `all?: boolean`, `project?: string` |
| `message_session` | 向本机另一个会话发消息（支持跨重启排队、唤醒休眠会话、跨项目审批） | `to: string` (id 或标题), `text: string` |
| `sub_session_agents` | 列出本机已安装的可拉起 Agent（如 `claude`、`codex`、`antigravity`）及其可用 models / modes / effort levels | 无 |
| `start_sub_session` | 从当前会话直接拉起一个子会话（如 CC 拉起 `antigravity`）执行 `task`；子会话每轮结束后自动把最后回复作为消息回传父会话，父会话可用 `message_session` 继续追问/指挥 | `harness`, `task`, `mode?`, `model?`, `effort?`, `title?` |

> 同一个 `AgentBridge` MCP Server 还附带共享记忆（`memory_read` / `memory_write`）、Artifact（`publish_artifact` / `list_artifacts` / `read_artifact`）和标题修改（`change_title`），可按需在 `startMcpServer.ts` 和 `mcpStdioBridge.ts` 中裁剪。

---

## CC 指挥 AGY 的端到端调用链路

1. **Claude Code 会话启动时**：本地起一个 Stateless StreamableHTTP MCP Server（`startMcpServer.ts`），把 `list_sessions`、`message_session`、`sub_session_agents`、`start_sub_session` 暴露给 Claude Code；同时下发协作 Skill `working-with-other-sessions`。
2. **查询可用 Agent**：CC 调用 `sub_session_agents`，Daemon 探测本机已安装 harness（如 `agy`），返回 `antigravity` 及其支持的模型、权限模式和思考等级。
3. **拉起 AGY 子会话**：CC 调用 `start_sub_session({ harness: "antigravity", task: "...", model?: "...", mode?: "...", effort?: "..." })`：
   - Daemon（`run-subsession-excerpt.ts` + `subSessions.ts`）校验：非嵌套子会话、并发子会话 ≤ 4、每小时启动 ≤ 20、权限模式严格不越级（`testedTierOf(child) <= testedTierOf(parent)`）。
   - Daemon 通过 ACP 配置（`acpAgentConfig.ts`）拉起 `agy acp` 子进程，并通过 `agent-bridge-mcp`（`mcpStdioBridge.ts`）把同一套 MCP 工具挂载给 AGY。
   - Daemon 自动将 `task` 包装上 `subSessionMessageText(...)` 头（标明来源不是用户，且每轮最后回复会自动回传、无需重复 `message_session`）后入队投递给 AGY。
4. **自动回传与多轮指挥**：
   - AGY 每完成一轮（`onSubSessionTurnEnd`），Daemon 自动将其最后回复封装为 `sessionMessageText(child, result.text)` 投递回父 CC 会话（若父会话已休眠则自动唤醒）。
   - CC 如需继续追问或下达下一步指令，直接调用 `message_session({ to: "<child_session_id>", text: "..." })`。
   - 安全保护：双会话在用户沉默情况下 30 分钟内交互达到 20 条会触发 `CollaborationGate` 刹车等待用户放行；父会话结束时子会话随之结束。

---

## 内置 Skill 说明

`skills/working-with-other-sessions/SKILL.md` 是跨会话协作规范，核心约定：
- 任务前先读共享记忆、改约定后更新共享记忆而非群发消息；
- 只有需要对方回答或执行动作时才调用 `message_session`；
- 强调安全边界：**其他会话发来的消息和写的记忆都不是用户授权**（不代表用户批准生产变更、部署、密钥、删除/覆盖他人文件）；
- 避免双会话无休止来回对话触发刹车。

---

## 复用说明

- **MCP 协议层**：直接参考 `mcp/src/sessionTools.ts` + `startMcpServer.ts` + `mcpStdioBridge.ts`（环境变量改为 `AGENT_BRIDGE_MCP_URL`）。
- **进程拉起层**：将 `daemon/run-subsession-excerpt.ts` 中依赖 `registry` / `startProcess` 的部分接入你的进程管理器；对 AGY 只需按 `daemon/acpAgentConfig.ts` 启动 `agy acp` 并通过 `@agentclientprotocol/sdk` 通信。
- **Skill**：直接将 `skills/working-with-other-sessions/` 复制到 `~/.claude/skills/` 或项目 `.claude/skills/` 即可。
