/**
 * Smoke test: starts a mock DeerFlow Gateway, spawns deerflow-acp,
 * and verifies the full ACP handshake → session/new → prompt flow.
 *
 * Run: bun tests/smoke-test.ts
 */

import { spawn, type ChildProcess } from "node:child_process";

// ── Mock Gateway ──────────────────────────────────────────────────

const MOCK_PORT = 19999;
const MOCK_THREAD_ID = "test-thread-001";
const MOCK_RUN_ID = "test-run-001";
const MOCK_MODEL = "test-model";

let server: ReturnType<typeof Bun.serve>;

function startMockGateway() {
  server = Bun.serve({
    port: MOCK_PORT,
    fetch(req) {
      const url = new URL(req.url);

      // GET /api/models
      if (url.pathname === "/api/models" && req.method === "GET") {
        return Response.json({
          models: [
            { name: MOCK_MODEL, display_name: "Test Model" },
            { name: "other-model", display_name: "Other Model" },
          ],
        });
      }

      // POST /api/threads
      if (url.pathname === "/api/threads" && req.method === "POST") {
        return Response.json({ thread_id: MOCK_THREAD_ID });
      }

      // GET /api/threads/:id/state
      if (url.pathname === `/api/threads/${MOCK_THREAD_ID}/state` && req.method === "GET") {
        return Response.json({ values: { messages: [] } });
      }

      // POST /api/threads/:id/runs/stream
      if (url.pathname === `/api/threads/${MOCK_THREAD_ID}/runs/stream` && req.method === "POST") {
        return new Response(generateMockSseStream(), {
          headers: { "Content-Type": "text/event-stream" },
        });
      }

      // POST /api/threads/:id/runs/:runId/cancel
      if (url.pathname === `/api/threads/${MOCK_THREAD_ID}/runs/${MOCK_RUN_ID}/cancel` && req.method === "POST") {
        return Response.json({ ok: true });
      }

      return new Response("Not found", { status: 404 });
    },
  });
  console.log(`[mock-gateway] listening on :${MOCK_PORT}`);
}

function generateMockSseStream(): string {
  // Simulate a DeerFlow SSE stream:
  // 1. messages-tuple (ai content) → agent_message_chunk
  // 2. messages-tuple (ai tool_calls) → tool_call
  // 3. messages-tuple (tool content) → tool_call_update
  // 4. messages-tuple (usage_metadata) → usage_update
  // 5. values → session_info_update
  // 6. end → PromptResponse

  const events: string[] = [];

  // AI message with text content
  events.push(
    `event: messages-tuple\ndata: ${JSON.stringify({
      type: "ai",
      id: "msg-001",
      content: "Hello from DeerFlow!",
    })}\n\n`,
  );

  // AI message with tool calls
  events.push(
    `event: messages-tuple\ndata: ${JSON.stringify({
      type: "ai",
      id: "msg-002",
      tool_calls: [
        {
          id: "tool-call-001",
          name: "search",
          args: { query: "test" },
        },
      ],
    })}\n\n`,
  );

  // Tool result
  events.push(
    `event: messages-tuple\ndata: ${JSON.stringify({
      type: "tool",
      tool_call_id: "tool-call-001",
      content: "Search results: ...",
    })}\n\n`,
  );

  // Usage metadata
  events.push(
    `event: messages-tuple\ndata: ${JSON.stringify({
      type: "ai",
      id: "msg-003",
      content: "Done!",
      usage_metadata: {
        input_tokens: 100,
        output_tokens: 50,
        total_tokens: 150,
      },
    })}\n\n`,
  );

  // Values (session info)
  events.push(
    `event: values\ndata: ${JSON.stringify({
      title: "Test Session",
    })}\n\n`,
  );

  // End event with usage
  events.push(
    `event: end\ndata: ${JSON.stringify({
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        total_tokens: 150,
      },
    })}\n\n`,
  );

  return events.join("");
}

// ── ACP Client ────────────────────────────────────────────────────

let nextId = 1;
let buffer = "";
const pendingRequests = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
const notifications: { method: string; params: unknown }[] = [];

function startAcpClient(): ChildProcess {
  const proc = spawn("/home/llm/.bun/bin/bun", ["/home/llm/zhangle/deerflow-agent-work/deerflow-acp/dist/index.js"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      DEERFLOW_GATEWAY_URL: `http://localhost:${MOCK_PORT}`,
      DEER_FLOW_INTERNAL_AUTH_TOKEN: "test-token",
      DEERFLOW_DEFAULT_MODEL: MOCK_MODEL,
    },
  });

  proc.stdout!.setEncoding("utf-8");
  proc.stdout!.on("data", (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        handleAcpMessage(msg);
      } catch (e) {
        console.error("[acp-client] Failed to parse:", line, e);
      }
    }
  });

  proc.stderr!.setEncoding("utf-8");
  proc.stderr!.on("data", (chunk: string) => {
    process.stderr.write(`[acp:stderr] ${chunk}`);
  });

  proc.on("error", (err) => {
    console.error("[acp-client] Process error:", err);
  });

  return proc;
}

function handleAcpMessage(msg: Record<string, unknown>) {
  if ("id" in msg && msg.id != null) {
    // Response to a request
    const id = Number(msg.id);
    const pending = pendingRequests.get(id);
    if (pending) {
      pendingRequests.delete(id);
      if ("error" in msg && msg.error) {
        pending.reject(msg.error);
      } else {
        pending.resolve(msg.result);
      }
    }
  } else if ("method" in msg) {
    // Notification
    notifications.push({ method: msg.method as string, params: msg.params });
  }
}

function sendRequest(proc: ChildProcess, method: string, params: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pendingRequests.set(id, { resolve, reject });
    const msg = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    proc.stdin!.write(msg + "\n");
  });
}

function sendNotification(proc: ChildProcess, method: string, params: unknown): void {
  const msg = JSON.stringify({ jsonrpc: "2.0", method, params });
  proc.stdin!.write(msg + "\n");
}

// ── Test Suite ────────────────────────────────────────────────────

async function runTests() {
  console.log("\n=== Smoke Test: deerflow-acp ===\n");

  startMockGateway();

  // Give the mock server a moment to start
  await new Promise((r) => setTimeout(r, 100));

  const proc = startAcpClient();
  await new Promise((r) => setTimeout(r, 200));

  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, message: string) {
    if (condition) {
      console.log(`  ✓ ${message}`);
      passed++;
    } else {
      console.error(`  ✗ ${message}`);
      failed++;
    }
  }

  try {
    // ── 1. Initialize ────────────────────────────────────────────
    console.log("\n--- Phase 1: initialize ---");
    const initResult = await sendRequest(proc, "initialize", {
      protocolVersion: 1,
      clientInfo: { name: "test-client", version: "0.0.0" },
    }) as Record<string, unknown>;

    assert(!!initResult, "initialize returned a result");
    assert(initResult.protocolVersion === 1, `protocolVersion = ${initResult.protocolVersion}`);
    assert(!!initResult.agentInfo, "agentInfo present");
    assert(
      typeof initResult.agentCapabilities === "object" && initResult.agentCapabilities !== null,
      "agentCapabilities present",
    );
    const caps = initResult.agentCapabilities as Record<string, unknown>;
    assert(caps.loadSession === true, "loadSession capability = true");

    // ── 2. Session New ───────────────────────────────────────────
    console.log("\n--- Phase 2: session/new ---");
    const newSessionResult = await sendRequest(proc, "session/new", {
      cwd: "/tmp",
      mcpServers: [],
    }) as Record<string, unknown>;

    assert(!!newSessionResult, "session/new returned a result");
    assert(typeof newSessionResult.sessionId === "string", `sessionId = ${newSessionResult.sessionId}`);
    assert(newSessionResult.sessionId === MOCK_THREAD_ID, `sessionId matches mock thread_id`);

    const sessionId = newSessionResult.sessionId as string;

    // Check models (SessionModelState: { availableModels, currentModelId })
    assert(!!newSessionResult.models, "models present");
    const models = newSessionResult.models as Record<string, unknown>;
    assert(!!models.availableModels, "models.availableModels array present");
    assert(typeof models.currentModelId === "string", "models.currentModelId is string");

    // Check modes (SessionModeState: { availableModes, currentModeId })
    assert(!!newSessionResult.modes, "modes present");
    const modes = newSessionResult.modes as Record<string, unknown>;
    assert(!!modes.availableModes, "modes.availableModes array present");

    // ── 3. Prompt (streaming) ────────────────────────────────────
    console.log("\n--- Phase 3: session/prompt ---");
    notifications.length = 0; // Clear any pre-prompt notifications

    const promptPromise = sendRequest(proc, "session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Hello, what can you do?" }],
    });

    const promptResult = (await promptPromise) as Record<string, unknown>;

    assert(!!promptResult, "prompt returned a result");
    assert(promptResult.stopReason === "end_turn", `stopReason = ${promptResult.stopReason}`);

    // Verify notifications were received before the prompt response.
    // SessionNotification params = { sessionId, update: { sessionUpdate: "...", ... } }
    const sessionUpdates = notifications.filter((n) => n.method === "session/update");
    assert(sessionUpdates.length > 0, `received ${sessionUpdates.length} session/update notifications`);

    // Helper: extract sessionUpdate type from notification params
    const getUpdateType = (n: { params: unknown }): string => {
      const params = n.params as Record<string, unknown>;
      const update = params.update as Record<string, unknown> | undefined;
      return (update?.sessionUpdate as string) ?? "";
    };

    // Check for agent_message_chunk notifications
    const messageChunks = sessionUpdates.filter((n) => getUpdateType(n) === "agent_message_chunk");
    assert(messageChunks.length >= 1, `received ${messageChunks.length} agent_message_chunk notifications`);

    // Check for tool_call notifications
    const toolCalls = sessionUpdates.filter((n) => getUpdateType(n) === "tool_call");
    assert(toolCalls.length >= 1, `received ${toolCalls.length} tool_call notifications`);

    // Check for tool_call_update notifications
    const toolCallUpdates = sessionUpdates.filter((n) => getUpdateType(n) === "tool_call_update");
    assert(toolCallUpdates.length >= 1, `received ${toolCallUpdates.length} tool_call_update notifications`);

    // Check for usage_update notifications
    const usageUpdates = sessionUpdates.filter((n) => getUpdateType(n) === "usage_update");
    assert(usageUpdates.length >= 1, `received ${usageUpdates.length} usage_update notifications`);

    // ── 4. Load Session ──────────────────────────────────────────
    console.log("\n--- Phase 4: session/load ---");
    const loadResult = await sendRequest(proc, "session/load", {
      sessionId,
      cwd: "/tmp",
      mcpServers: [],
    }) as Record<string, unknown>;

    assert(!!loadResult, "session/load returned a result");
    assert(!!loadResult.models || !!loadResult.modes, "loadSession returned models or modes");

    console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  } catch (err) {
    console.error("\n=== Test failed with error ===", err);
    failed++;
  } finally {
    // Cleanup
    proc.kill();
    server.stop();
  }

  process.exit(failed > 0 ? 1 : 0);
}

runTests();
