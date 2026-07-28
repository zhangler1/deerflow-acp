# deerflow-acp 测试指南

## 测试文件一览

| 文件 | 类型 | 说明 |
|------|------|------|
| `tests/smoke-test.ts` | Mock 冒烟测试 | Mock Gateway + 全流程基础验证（22 项断言） |
| `tests/comprehensive-test.ts` | Mock 综合测试 | 覆盖全部 ACP 方法（24 项断言） |
| `tests/integration-test.ts` | 真实 Gateway 集成测试 | 对接运行中的 Gateway，真实 AI 回复（9 项断言） |
| `tests/chat-test.ts` | 交互式对话测试 | 命令行手动对话，流式打印 AI 回复 |

## ACP 协议方法覆盖矩阵

### ACP 请求方法（Host → Agent）

| # | ACP 方法 | DeerFlow 映射 | smoke-test | comprehensive | integration |
|---|---------|-------------|:---:|:---:|:---:|
| 1 | `initialize` | GET /api/models | ✅ | ✅ | ✅ |
| 2 | `session/new` | POST /api/threads | ✅ | ✅ | ✅ |
| 3 | `session/load` | GET /api/threads/:id/state | ✅ | ✅ | ✅ |
| 4 | `session/prompt` | POST /api/threads/:id/runs/stream | ✅ | ✅ | ✅ |
| 5 | `session/cancel` | POST .../cancel + AbortController | — | ✅ | — |
| 6 | `session/list` | GET /api/threads | — | ✅ | — |
| 7 | `session/set_mode` | 内部状态更新 | — | ✅ | — |
| 8 | `session/set_config_option` | 内部状态更新（模型切换） | — | ✅ | — |
| 9 | `authenticate` | 无操作 (no-op) | — | ✅ | — |

### ACP 通知（Agent → Host）

| # | 通知类型 | 触发条件 | smoke-test | comprehensive | integration |
|---|---------|---------|:---:|:---:|:---:|
| 1 | `agent_message_chunk` | AI 文本内容 | ✅ | ✅ | ✅ |
| 2 | `agent_thought_chunk` | AI 思考内容 | — | ✅ | — |
| 3 | `tool_call` | AI 调用工具 | ✅ | — | — |
| 4 | `tool_call_update` | 工具返回结果 | ✅ | — | — |
| 5 | `usage_update` | Token 用量 | ✅ | — | — |

### SSE 事件处理

| # | SSE 事件 | 说明 | smoke-test | comprehensive | integration |
|---|---------|------|:---:|:---:|:---:|
| 1 | `messages-tuple` | 消息元组（LangGraph 格式） | ✅ | ✅ | — |
| 2 | `messages` (数组) | 真实 Gateway 格式 `[msg, meta]` | — | — | ✅ |
| 3 | `metadata` | run_id 捕获 | — | ✅ | — |
| 4 | `values` | 会话信息 | ✅ | — | — |
| 5 | `end` (有 usage) | 正常结束 | ✅ | ✅ | ✅ |
| 6 | `end` (null data) | Gateway `format_sse("end", None)` | — | ✅ | — |
| 7 | `: heartbeat` | 心跳注释 | — | — | — |

### 边界与错误处理

| # | 场景 | smoke-test | comprehensive | integration |
|---|------|:---:|:---:|:---:|
| 1 | `AIMessageChunk` 类型识别 | — | — | ✅ |
| 2 | 空内容跳过 (`content: ""`) | — | — | ✅ |
| 3 | 未知 session 错误 | — | ✅ | — |
| 4 | Internal Auth Token 传递 | ✅ | ✅ | ✅ |
| 5 | `DEERFLOW_DEFAULT_MODEL` 环境变量 | ✅ | ✅ | — |
| 6 | 模型列表格式兼容 (`{models:[]}` / `{data:[]}` / `[]`) | ✅ | ✅ | ✅ |

## 运行方式

### 前置条件

```bash
# 确认 dist 是最新的（修改源码后需要重新编译）
cd /home/llm/zhangle/deerflow-agent-work/deerflow-acp
npx tsc
```

### 1. Mock 冒烟测试（无需 Gateway）

```bash
cd /home/llm/zhangle/deerflow-agent-work/deerflow-acp
bun tests/smoke-test.ts
```

启动内置 Mock Gateway（端口 19999），验证 initialize → session/new → prompt → session/load 全流程。

### 2. Mock 综合测试（无需 Gateway）

```bash
cd /home/llm/zhangle/deerflow-agent-work/deerflow-acp
bun tests/comprehensive-test.ts
```

启动内置 Mock Gateway（端口 19998），覆盖全部 9 个 ACP 方法 + 边界场景。

### 3. 真实 Gateway 集成测试

```bash
# 确保 Gateway 在运行
docker ps --filter name=deer-flow-gateway

# 运行测试
cd /home/llm/zhangle/deerflow-agent-work/deerflow-acp
DEER_FLOW_INTERNAL_AUTH_TOKEN=59hmMy8Ne01FJji9adIDbaUGKzBF4oiULB41r5Qai1s \
  bun tests/integration-test.ts
```

对接真实 Gateway，发送真实 AI 请求，验证流式回复。

### 4. 交互式对话测试

```bash
cd /home/llm/zhangle/deerflow-agent-work/deerflow-acp
bun tests/chat-test.ts "你好，请介绍一下自己"
```

流式打印 AI 回复到终端，支持自定义消息内容。

## 测试架构说明

```
┌─────────────────┐     JSON-RPC/stdio     ┌─────────────────┐     HTTP/SSE     ┌─────────────────┐
│  Test Script    │ ────────────────────→ │  deerflow-acp   │ ───────────────→ │  DeerFlow       │
│  (ACP Client)   │ ←──────────────────── │  (ACP Bridge)   │ ←─────────────── │  Gateway        │
│                 │   session/update       │                 │   SSE events     │                 │
└─────────────────┘                        └─────────────────┘                  └─────────────────┘
```

- **Mock 测试**：Test Script 内置 `Bun.serve()` 模拟 Gateway，完全离线运行
- **集成测试**：Test Script 连接真实 Gateway（localhost:8001），需要 Docker 运行
- **交互测试**：人工发送消息，观察流式输出

## 已知限制

1. **`session/cancel` 在 Mock 中不完全准确**：Mock 的 `DelayedStream` 不支持真正的 fetch abort，实际 cancel 行为需在真实 Gateway 环境验证
2. **`agent_thought_chunk` 未独立测试**：DeerFlow EventHandler 对 `ai` 类型的思考内容不做特殊区分，全部作为 `agent_message_chunk` 发送
3. **并发会话未测试**：当前测试均为单会话，多会话并发场景未覆盖
