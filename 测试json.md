我来帮你整理 deerflow-acp 各个接口的测试 JSON。先了解一下 deerflow-acp 的接口定义。
让我查看 ACP 协议的 schema 定义和 DeerFlowEventHandler。
现在我已完整了解了 deerflow-acp 的所有接口。让我整理测试 JSON 输出给你。

---

## deerflow-acp 接口测试 JSON

**总结：** deerflow-acp 基于 ACP 协议（JSON-RPC 2.0 over NDJSON，stdin/stdout 每行一个 JSON 对象），实现了 9 个接口。以下是每个接口的请求/响应测试 JSON，可直接通过管道发送测试。

### 通信方式说明

ACP 使用 NDJSON 流：每行一个完整的 JSON-RPC 消息，通过 stdin 发送请求，从 stdout 读取响应和通知。

---

### 测试前置步骤、环境变量与运行命令

#### 1. 环境变量清单

| 变量名 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `DEERFLOW_GATEWAY_URL` | 否 | `http://localhost:8001` | DeerFlow Gateway 基础 URL |
| `DEER_FLOW_INTERNAL_AUTH_TOKEN` | 集成测试必填 | 无 | Gateway 内部认证令牌，请求头 `X-DeerFlow-Internal-Token` |
| `DEERFLOW_OWNER_USER_ID` | 否 | 无 | 拥有者用户 ID，请求头 `X-DeerFlow-Owner-User-Id` |
| `DEERFLOW_DEFAULT_MODEL` | 否 | 无 | 默认模型名称，设置后 `session/new` 返回的 `currentModelId` 会使用此值 |
| `DEERFLOW_LOGS` | 否 | 无 | 日志目录，设置后启用文件日志（写入 `<dir>/deerflow-acp.log`），不设置则无文件日志 |

> **令牌来源：** `DEER_FLOW_INTERNAL_AUTH_TOKEN` 的值来自 DeerFlow 2.0 后端 `.env` 文件中的同名变量。Smoke 测试使用 Mock Gateway，无需此令牌。

#### 2. 前置步骤

**步骤一：构建 deerflow-acp（首次或代码变更后）**

```bash
cd /home/llm/zhangle/deerflow-agent-work/deerflow-acp
npm run build          # tsc 编译，输出到 dist/index.js
```

> 也可以跳过构建，直接用 `npm run dev`（通过 tsx 运行 `src/index.ts`）。

**步骤二：启动 DeerFlow Gateway（仅集成测试和手动管道测试需要）**

```bash
cd /home/llm/zhangle/deerflow-agent-work/deer-flow-2.0
PYTHONPATH=backend uv run uvicorn app.gateway.app:app --host 0.0.0.0 --port 8001 --workers 1
```

> Smoke 测试内置 Mock Gateway（监听 `localhost:19999`），不需要启动真实 Gateway。

**步骤三：验证 Gateway 可达**

```bash
# 验证模型列表接口可用
curl -s http://localhost:8001/api/models | head -c 200
```

#### 3. 运行命令

**A. Smoke 测试（Mock Gateway，无需真实后端）**

内置 Mock Gateway，覆盖完整的 ACP 握手 → session/new → prompt（流式通知） → session/load 流程。

```bash
cd /home/llm/zhangle/deerflow-agent-work/deerflow-acp

# 确保已构建
npm run build

# 运行 smoke 测试
bun tests/smoke-test.ts
```

**B. 集成测试（真实 Gateway + 真实 AI）**

连接真实 DeerFlow Gateway，发送真实 prompt 并验证 AI 流式响应。

```bash
cd /home/llm/zhangle/deerflow-agent-work/deerflow-acp
npm run build

DEERFLOW_GATEWAY_URL=http://localhost:8001 \
DEER_FLOW_INTERNAL_AUTH_TOKEN=59hmMy8Ne01FJji9adIDbaUGKzBF4oiULB41r5Qai1s \
DEERFLOW_DEFAULT_MODEL=deepseek-chat \
bun tests/integration-test.ts
```

> 如果不传 `DEERFLOW_DEFAULT_MODEL`，则使用 Gateway 默认模型。

**C. 交互式聊天测试（单条消息快速验证）**

```bash
cd /home/llm/zhangle/deerflow-agent-work/deerflow-acp
npm run build

# 传入消息作为参数
bun tests/chat-test.ts "你好，请简单介绍一下你自己"
```

> `chat-test.ts` 中硬编码了 Gateway URL（`localhost:8001`）和 Auth Token，如需修改请编辑文件。

**D. 手动管道测试（逐条发送 JSON-RPC）**

```bash
# 单条 initialize 测试
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientInfo":{"name":"test","version":"0.0.0"}}}' \
  | DEERFLOW_GATEWAY_URL=http://localhost:8001 \
    DEER_FLOW_INTERNAL_AUTH_TOKEN=<your-token> \
    node dist/index.js

# 多条消息管道测试（initialize + session/new + prompt）
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientInfo":{"name":"test","version":"0.0.0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/tmp","mcpServers":[]}}' \
  '{"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{"sessionId":"<替换为返回的sessionId>","prompt":[{"type":"text","text":"你好"}]}}' \
  | DEERFLOW_GATEWAY_URL=http://localhost:8001 \
    DEER_FLOW_INTERNAL_AUTH_TOKEN=<your-token> \
    node dist/index.js
```

> 管道方式发送多条消息时，`session/prompt` 的 `sessionId` 需要替换为 `session/new` 返回的真实 ID，无法在同一条管道中动态替换。建议用脚本或在测试间手动拼接。

**E. 开发模式（tsx 直接运行 TypeScript 源码，无需编译）**

```bash
cd /home/llm/zhangle/deerflow-agent-work/deerflow-acp

# 直接运行 TypeScript 源码
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientInfo":{"name":"test","version":"0.0.0"}}}' \
  | DEERFLOW_GATEWAY_URL=http://localhost:8001 \
    npm run dev
```

---

### 1. `initialize` — 初始化连接

**请求（发送到 stdin）：**
```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientInfo":{"name":"test-client","version":"0.0.0"}}}
```

**响应（从 stdout 读取）：**
```json
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"deerflow-acp","version":"0.1.0"},"agentCapabilities":{"loadSession":true},"authMethods":[]}}
```

> 客户端信息用 `clientInfo`（ACP v1 格式），agent 返回 `agentInfo` + `agentCapabilities`。`loadSession:true` 表示支持会话恢复。

---

### 2. `session/new` — 创建新会话

**请求：**
```json
{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/tmp","mcpServers":[]}}
```

**响应：**
```json
{"jsonrpc":"2.0","id":2,"result":{"sessionId":"test-thread-001","modes":{"availableModes":[{"id":"default","name":"Default"}],"currentModeId":"default"},"models":{"availableModels":[{"modelId":"test-model","name":"Test Model"},{"modelId":"other-model","name":"Other Model"}],"currentModelId":"test-model"},"configOptions":null}}
```

> `cwd` 是必填的工作目录。`sessionId` 来自 DeerFlow Gateway 的 `POST /api/threads` 返回的 `thread_id`。

---

### 3. `session/load` — 加载已有会话

**请求：**
```json
{"jsonrpc":"2.0","id":3,"method":"session/load","params":{"sessionId":"test-thread-001","cwd":"/tmp","mcpServers":[]}}
```

**响应：**
```json
{"jsonrpc":"2.0","id":3,"result":{"modes":{"availableModes":[{"id":"default","name":"Default"}],"currentModeId":"default"},"models":{"availableModels":[{"modelId":"test-model","name":"Test Model"}],"currentModelId":"test-model"},"configOptions":null}}
```

> 与 `session/new` 类似但不返回 `sessionId`（因为 session 已存在）。底层调用 `GET /api/threads/{id}/state` 验证线程存在。

---

### 4. `session/prompt` — 发送用户消息（核心接口）

**请求：**
```json
{"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{"sessionId":"test-thread-001","prompt":[{"type":"text","text":"Hello, what can you do?"}]}}
```

**响应（prompt 完成后返回）：**
```json
{"jsonrpc":"2.0","id":4,"result":{"stopReason":"end_turn","usage":{"inputTokens":100,"outputTokens":50,"totalTokens":150}}}
```

> `prompt` 是 `ContentBlock[]` 数组，支持 `text` 和 `resource_link` 类型。`stopReason` 可能为 `end_turn` 或 `cancelled`。

**在响应之前，agent 会通过 `session/update` 通知推送流式更新（以下通知按顺序到达）：**

**a) agent_message_chunk — AI 文本流：**
```json
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"test-thread-001","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hello from DeerFlow!"},"messageId":"msg-001"}}}
```

**b) tool_call — 工具调用开始：**
```json
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"test-thread-001","update":{"sessionUpdate":"tool_call","toolCallId":"tool-call-001","title":"search","kind":"other","status":"pending","rawInput":{"query":"test"}}}}
```

**c) tool_call_update — 工具调用完成：**
```json
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"test-thread-001","update":{"sessionUpdate":"tool_call_update","toolCallId":"tool-call-001","status":"completed","rawOutput":{"output":"Search results: ..."}}}}
```

**d) usage_update — Token 用量：**
```json
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"test-thread-001","update":{"sessionUpdate":"usage_update","used":150,"size":150}}}
```

**e) session_info_update — 会话标题更新：**
```json
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"test-thread-001","update":{"sessionUpdate":"session_info_update","title":"Test Session"}}}
```

---

### 5. `session/cancel` — 取消当前操作（通知，无响应）

**请求（通知格式，无 `id` 字段）：**
```json
{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"test-thread-001"}}
```

> 这是通知（notification），不会收到 JSON-RPC 响应。底层会 abort 当前 fetch 请求并调用 `POST /api/threads/{id}/runs/{run_id}/cancel`。被取消的 prompt 会返回 `{"stopReason":"cancelled"}`。

---

### 6. `session/list` — 列出所有会话

**请求：**
```json
{"jsonrpc":"2.0","id":5,"method":"session/list","params":{}}
```

**响应：**
```json
{"jsonrpc":"2.0","id":5,"result":{"sessions":[{"sessionId":"test-thread-001","title":null,"cwd":"","updatedAt":null}]}}
```

> 底层调用 `GET /api/threads?limit=50`。

---

### 7. `session/setMode` — 设置会话模式

**请求：**
```json
{"jsonrpc":"2.0","id":6,"method":"session/setMode","params":{"sessionId":"test-thread-001","modeId":"default"}}
```

**响应：**
```json
{"jsonrpc":"2.0","id":6,"result":{}}
```

> 当前只支持 `default` 模式。代码中有 `plan` 模式的逻辑（`state.mode === "plan"` 会传入 `isPlanMode: true`），但 modes 列表中未暴露。

---

### 8. `session/setConfigOption` — 设置配置选项（如切换模型）

**请求：**
```json
{"jsonrpc":"2.0","id":7,"method":"session/setConfigOption","params":{"sessionId":"test-thread-001","configId":"model","value":"other-model"}}
```

**响应：**
```json
{"jsonrpc":"2.0","id":7,"result":{"configOptions":[]}}
```

> `configId` 为 `"model"` 时切换当前会话使用的模型。`value` 是模型名称字符串。

---

### 9. `authenticate` — 认证（空操作）

**请求：**
```json
{"jsonrpc":"2.0","id":8,"method":"authenticate","params":{}}
```

**响应：**
```json
{"jsonrpc":"2.0","id":8,"result":{"_meta":{}}}
```

> 当前为 no-op，直接返回空 `_meta`。

---

### 完整测试序列（按顺序逐行发送到 stdin）

以下是一个完整的测试流程，每行一个 JSON，可以按顺序通过管道发送：

```bash
# 假设 deerflow-acp 已启动并连接到 DeerFlow Gateway
# 每行一个 JSON-RPC 消息，按顺序发送

{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientInfo":{"name":"test-client","version":"0.0.0"}}}

{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/tmp","mcpServers":[]}}

{"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{"sessionId":"<替换为session/new返回的sessionId>","prompt":[{"type":"text","text":"你好，请介绍一下你自己"}]}}

{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"<替换为session/new返回的sessionId>"}}

{"jsonrpc":"2.0","id":5,"method":"session/list","params":{}}

{"jsonrpc":"2.0","id":6,"method":"session/setMode","params":{"sessionId":"<替换为session/new返回的sessionId>","modeId":"default"}}

{"jsonrpc":"2.0","id":7,"method":"session/setConfigOption","params":{"sessionId":"<替换为session/new返回的sessionId>","configId":"model","value":"<替换为目标模型名>"}}

{"jsonrpc":"2.0","id":8,"method":"authenticate","params":{}}
```

### 快速测试命令

如果你有一个运行中的 DeerFlow Gateway，可以这样快速测试：

```bash
# 启动 deerflow-acp 并通过管道发送测试消息
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientInfo":{"name":"test","version":"0.0.0"}}}' | DEERFLOW_GATEWAY_URL=http://localhost:8001 node /home/llm/zhangle/deerflow-agent-work/deerflow-acp/dist/index.js
```

---

### 接口与 DeerFlow Gateway 映射关系

| ACP 方法 | DeerFlow Gateway 端点 | 说明 |
|---|---|---|
| `initialize` | `GET /api/models` | 获取可用模型列表 |
| `session/new` | `POST /api/threads` | 创建新线程 |
| `session/load` | `GET /api/threads/{id}/state` | 验证线程存在并加载状态 |
| `session/prompt` | `POST /api/threads/{id}/runs/stream` | SSE 流式运行 |
| `session/cancel` | `POST /api/threads/{id}/runs/{run_id}/cancel` | 取消运行 |
| `session/list` | `GET /api/threads?limit=50` | 列出线程 |
| `session/setMode` | 无（本地状态） | 仅修改内存中的 mode |
| `session/setConfigOption` | 无（本地状态） | 仅修改内存中的 modelId |
| `authenticate` | 无 | 空操作 |