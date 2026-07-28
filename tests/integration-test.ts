/**
 * Integration test: real DeerFlow Gateway → deerflow-acp → ACP flow.
 *
 * Prerequisites:
 *   - DeerFlow Gateway running on localhost:8001
 *   - DEER_FLOW_INTERNAL_AUTH_TOKEN set
 *
 * Run: DEER_FLOW_INTERNAL_AUTH_TOKEN=xxx bun tests/integration-test.ts
 */

import { spawn, type ChildProcess } from "node:child_process";

const TOKEN = process.env.DEER_FLOW_INTERNAL_AUTH_TOKEN;
const GATEWAY_URL = process.env.DEERFLOW_GATEWAY_URL ?? "http://localhost:8001";
const DEFAULT_MODEL = process.env.DEERFLOW_DEFAULT_MODEL ?? "";

if (!TOKEN) {
  console.error("DEER_FLOW_INTERNAL_AUTH_TOKEN is required");
  process.exit(1);
}

let nextId = 1;
let buffer = "";
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
const notifications: { method: string; params: unknown }[] = [];

function start(): ChildProcess {
  const proc = spawn("/home/llm/.bun/bin/bun", [
    "/home/llm/zhangle/deerflow-agent-work/deerflow-acp/dist/index.js",
  ], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      DEERFLOW_GATEWAY_URL: GATEWAY_URL,
      DEER_FLOW_INTERNAL_AUTH_TOKEN: TOKEN,
      DEERFLOW_DEFAULT_MODEL: DEFAULT_MODEL,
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
        if ("id" in msg && msg.id != null) {
          const id = Number(msg.id);
          const p = pending.get(id);
          if (p) {
            pending.delete(id);
            if (msg.error) p.reject(msg.error);
            else p.resolve(msg.result);
          }
        } else if ("method" in msg) {
          notifications.push({ method: msg.method, params: msg.params });
        }
      } catch { /* ignore parse errors */ }
    }
  });

  proc.stderr!.setEncoding("utf-8");
  proc.stderr!.on("data", (c: string) => process.stderr.write(`[stderr] ${c}`));

  return proc;
}

function call(proc: ChildProcess, method: string, params: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

async function main() {
  console.log("\n=== Integration Test: deerflow-acp ↔ real Gateway ===\n");
  console.log(`Gateway: ${GATEWAY_URL}`);
  console.log(`Model:   ${DEFAULT_MODEL || "(auto)"}\n`);

  const proc = start();
  await new Promise((r) => setTimeout(r, 300));

  let passed = 0, failed = 0;
  const assert = (cond: boolean, msg: string) => {
    if (cond) { console.log(`  ✓ ${msg}`); passed++; }
    else { console.error(`  ✗ ${msg}`); failed++; }
  };

  try {
    // 1. Initialize
    console.log("--- 1. initialize ---");
    const init = await call(proc, "initialize", {
      protocolVersion: 1,
      clientInfo: { name: "integration-test", version: "0.0.0" },
    }) as Record<string, unknown>;
    assert(init.protocolVersion === 1, `protocolVersion=1`);
    assert((init.agentInfo as any)?.name === "deerflow-acp", "agentInfo.name=deerflow-acp");
    assert((init.agentCapabilities as any)?.loadSession === true, "loadSession=true");

    // 2. session/new
    console.log("\n--- 2. session/new ---");
    const ns = await call(proc, "session/new", {
      cwd: "/tmp",
      mcpServers: [],
    }) as Record<string, unknown>;
    const sessionId = ns.sessionId as string;
    assert(typeof sessionId === "string" && sessionId.length > 0, `sessionId=${sessionId}`);
    const models = ns.models as any;
    if (models?.availableModels) {
      console.log(`  models: ${models.availableModels.map((m: any) => m.modelId).join(", ")}`);
      assert(models.availableModels.length > 0, "availableModels non-empty");
    }
    const modes = ns.modes as any;
    if (modes?.availableModes) {
      console.log(`  modes:  ${modes.availableModes.map((m: any) => m.id).join(", ")}`);
    }

    // 3. session/prompt (real AI response!)
    console.log("\n--- 3. session/prompt (real AI) ---");
    notifications.length = 0;
    console.log("  sending prompt: '请用一句话介绍你自己'");
    const promptResult = await call(proc, "session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "请用一句话介绍你自己" }],
    }) as Record<string, unknown>;

    assert(!!promptResult, "prompt returned");
    assert(promptResult.stopReason === "end_turn", `stopReason=${promptResult.stopReason}`);

    const updates = notifications.filter((n) => n.method === "session/update");
    const getType = (n: any) => n.params?.update?.sessionUpdate ?? "";
    const chunks = updates.filter((n) => getType(n) === "agent_message_chunk");
    console.log(`  notifications: ${updates.length} total, ${chunks.length} message_chunks`);

    // Print AI response text
    const aiText = chunks.map((n: any) => {
      const c = n.params?.update?.content;
      if (c?.type === "text") return c.text;
      return "";
    }).join("");
    if (aiText) {
      console.log(`  AI response: "${aiText.slice(0, 200)}${aiText.length > 200 ? "..." : ""}"`);
    }
    assert(chunks.length > 0, "received agent_message_chunk notifications");

    // 4. session/load
    console.log("\n--- 4. session/load ---");
    const load = await call(proc, "session/load", {
      sessionId,
      cwd: "/tmp",
      mcpServers: [],
    }) as Record<string, unknown>;
    assert(!!load, "loadSession returned");

    console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  } catch (err) {
    console.error("\n=== Test failed ===", err);
    failed++;
  } finally {
    proc.kill();
  }
  process.exit(failed > 0 ? 1 : 0);
}

main();
