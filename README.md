# deerflow-acp

> ACP (Agent Client Protocol) 桥接器 —— 将 ACP JSON-RPC/stdio 协议翻译为 DeerFlow Gateway 的 HTTP/SSE API 调用。

## 项目简介

`deerflow-acp` 是一个**协议桥接进程**，运行在 ACP 宿主（如 AionUI、Zed 等支持 ACP 的编辑器/IDE）与 DeerFlow Gateway 之间。它让任何兼容 ACP 协议的客户端都能无缝接入 DeerFlow 的多 Agent 编排能力，而无需直接对接 DeerFlow 的 HTTP/SSE API。

```
┌─────────────────┐    JSON-RPC / stdio    ┌─────────────────┐    HTTP / SSE    ┌─────────────────┐
│   ACP 宿主      │ ─────────────────────→ │  deerflow-acp   │ ──────────────→ │  DeerFlow       │
│  (AionUI 等)    │ ←───────────────────── │  (ACP Bridge)   │ ←────────────── │  Gateway        │
│                 │   session/update       │                 │   SSE events    │                 │
└─────────────────┘                        └─────────────────┘                  └─────────────────┘
```

## 核心职责

1. **协议翻译**：接收 ACP 宿主通过 stdin 发来的 JSON-RPC 请求，翻译为 DeerFlow Gateway 的 HTTP API 调用
2. **SSE 流转换**：将 DeerFlow Gateway 返回的 SSE 事件流（LangGraph `messages-tuple` 格式）实时翻译为 ACP `session/update` 通知，通过 stdout 推送给宿主
3. **会话管理**：将 ACP 的 session 概念映射到 DeerFlow 的 thread 概念，管理会话生命周期

## ACP 方法 → DeerFlow API 映射

| ACP 方法 | DeerFlow Gateway 端点 | 说明 |
|---------|----------------------|------|
| `initialize` | `GET /api/models` | 获取可用模型列表 |
| `session/new` | `POST /api/threads` | 创建新会话（thread） |
| `session/load` | `GET /api/threads/{id}/state` | 加载已有会话 |
| `session/prompt` | `POST /api/threads/{id}/runs/stream` | 发送用户消息并流式接收回复 |
| `session/cancel` | `POST /api/threads/{id}/runs/{run_id}/cancel` | 取消当前运行 |
| `session/list` | `GET /api/threads` | 列出所有会话 |
| `session/set_mode` | 内部状态 | 切换会话模式（default / plan） |
| `session/set_config_option` | 内部状态 | 切换当前使用的模型 |
| `authenticate` | 无操作 | 预留认证接口（当前 no-op） |

## SSE 事件 → ACP 通知映射

| DeerFlow SSE 事件 | ACP session/update 类型 | 说明 |
|-------------------|------------------------|------|
| `messages-tuple` / `messages`（type=ai, content=string） | `agent_message_chunk` | AI 文本流式输出 |
| `messages-tuple` / `messages`（type=ai, tool_calls） | `tool_call` | AI 发起工具调用 |
| `messages-tuple` / `messages`（type=tool） | `tool_call_update` | 工具调用返回结果 |
| `messages-tuple`（usage_metadata） | `usage_update` | Token 用量更新 |
| `values`（title） | `session_info_update` | 会话标题更新 |
| `metadata`（run_id） | 内部状态 | 捕获 run_id 用于 cancel |
| `end` | 终止流 | 流结束，返回 PromptResponse |

## 源码结构

```
src/
├── index.ts                    # 入口：读取环境变量，创建 AgentSideConnection
├── DeerFlowAcpServer.ts        # ACP 协议层：实现 Agent 接口，处理所有 ACP 方法
├── DeerFlowHttpClient.ts       # HTTP/SSE 传输层：封装所有 DeerFlow Gateway HTTP 调用与 SSE 解析
├── DeerFlowEventHandler.ts     # 事件翻译层：将 DeerFlow SSE 事件翻译为 ACP session/update 通知
├── Logger.ts                   # 日志模块：仅写文件，绝不写 stdout（stdout 被 ACP 协议占用）
└── types.ts                    # 类型定义：DeerFlow Gateway 接口类型与 ACP 会话状态
```

### 各模块职责

- **index.ts** — 进程入口。读取环境变量（Gateway URL、认证 token 等），在 stdin/stdout 上建立 NDJSON 流，创建 `AgentSideConnection` 并将请求分发给 `DeerFlowAcpServer`。

- **DeerFlowAcpServer.ts** — ACP 协议实现核心。实现 ACP `Agent` 接口的所有方法（initialize / newSession / loadSession / prompt / cancel / listSessions 等），维护每个会话的状态（模型、模式、run_id），并通过通知队列确保 `session/update` 的有序投递。

- **DeerFlowHttpClient.ts** — HTTP 传输层。封装所有与 DeerFlow Gateway 的 HTTP 通信，包括 thread 生命周期管理、模型列表获取、运行流式请求。内置完整的 SSE 流解析器，处理多行 `data:` 拼接、心跳注释、UTF-8 跨 chunk 边界等边界情况。

- **DeerFlowEventHandler.ts** — 事件翻译器。将解析后的 SSE 事件实时翻译为 ACP `session/update` 通知，通过 `AgentSideConnection` 推送给宿主。处理 LangGraph 消息格式（`ai` / `AIMessageChunk` / `tool` 等类型）。

- **Logger.ts** — 文件日志器。所有日志写入文件（需设置 `DEERFLOW_LOGS` 环境变量），**绝不输出到 stdout**，因为 stdout 是 ACP 协议的通信通道。

## 环境变量

| 变量名 | 必填 | 默认值 | 说明 |
|--------|:---:|--------|------|
| `DEERFLOW_GATEWAY_URL` | 否 | `http://localhost:8001` | DeerFlow Gateway 地址 |
| `DEER_FLOW_INTERNAL_AUTH_TOKEN` | 否 | — | Gateway 内部认证 token |
| `DEERFLOW_OWNER_USER_ID` | 否 | — | 所有者用户 ID |
| `DEERFLOW_DEFAULT_MODEL` | 否 | — | 默认模型名称 |
| `DEERFLOW_LOGS` | 否 | — | 日志目录路径，设置后启用文件日志 |

## 快速开始

### 安装依赖

```bash
cd deerflow-acp
bun install
```

### 编译

```bash
bun run build      # 或 npx tsc
```

### 以 ACP Agent 方式启动

`deerflow-acp` 本身是一个 stdio 进程，由 ACP 宿主自动拉起，通常不需要手动运行。如需手动测试：

```bash
# 开发模式（tsx 直接运行 TS）
DEERFLOW_GATEWAY_URL=http://localhost:8001 \
DEER_FLOW_INTERNAL_AUTH_TOKEN=your_token \
bun run dev

# 生产模式（编译后运行）
DEERFLOW_GATEWAY_URL=http://localhost:8001 \
DEER_FLOW_INTERNAL_AUTH_TOKEN=your_token \
node dist/index.js
```

## 技术栈

- **运行时**：Node.js / Bun
- **语言**：TypeScript（ES2022，strict 模式）
- **ACP SDK**：`@agentclientprotocol/sdk` ^0.18.0
- **校验**：`zod` ^3.25.0
- **测试**：Vitest + Bun（Mock 与集成测试）

## 测试

项目包含四套测试，详见 [tests/README.md](tests/README.md)：

| 测试 | 说明 | 是否需要 Gateway |
|------|------|:---:|
| `smoke-test.ts` | Mock 冒烟测试，验证全流程基础功能 | 否 |
| `comprehensive-test.ts` | Mock 综合测试，覆盖全部 ACP 方法 | 否 |
| `integration-test.ts` | 真实 Gateway 集成测试 | 是 |
| `chat-test.ts` | 交互式对话测试，手动验证流式输出 | 是 |

```bash
# Mock 测试（无需 Gateway）
bun tests/smoke-test.ts
bun tests/comprehensive-test.ts

# 集成测试（需要 Gateway 运行中）
DEER_FLOW_INTERNAL_AUTH_TOKEN=your_token bun tests/integration-test.ts

# 交互式对话
bun tests/chat-test.ts "你好，请介绍一下自己"
```

## License

MIT
