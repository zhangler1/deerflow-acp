/**
 * Interactive chat test — send a message to DeerFlow via ACP CLI.
 * Usage: bun tests/chat-test.ts "你好"
 */
import { spawn } from "child_process";

const GATEWAY_URL = "http://localhost:8001";
const AUTH_TOKEN = "59hmMy8Ne01FJji9adIDbaUGKzBF4oiULB41r5Qai1s";
const CLI_PATH = "/home/llm/zhangle/deerflow-agent-work/deerflow-acp/dist/index.js";
const BUN_PATH = "/home/llm/.bun/bin/bun";

const userMessage = process.argv[2] ?? "你好，请简单介绍一下你自己";

// Spawn ACP CLI
const proc = spawn(BUN_PATH, [CLI_PATH], {
  env: {
    ...process.env,
    DEERFLOW_GATEWAY_URL: GATEWAY_URL,
    DEER_FLOW_INTERNAL_AUTH_TOKEN: AUTH_TOKEN,
  },
  stdio: ["pipe", "pipe", "pipe"],
});

let buffer = "";
let sessionId: string | null = null;
let nextId = 1;

function send(method: string, params: Record<string, unknown>): number {
  const id = nextId++;
  const msg = JSON.stringify({ jsonrpc: "2.0", id, method, params });
  proc.stdin.write(msg + "\n");
  return id;
}

function processLine(line: string): void {
  if (!line.trim()) return;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return; // not JSON (e.g. logger output)
  }

  // Handle responses (have id + result/error)
  if (msg.id !== undefined) {
    if (msg.error) {
      console.error(`\n[Error id=${msg.id}]`, JSON.stringify(msg.error));
      return;
    }
    if (msg.result) {
      // Extract sessionId from session/new response
      if (msg.result.sessionId && !sessionId) {
        sessionId = msg.result.sessionId;
        console.log(`✓ Session created: ${sessionId}`);
        console.log(`→ Sending prompt: "${userMessage}"\n`);

        // Step 3: send prompt
        send("session/prompt", {
          sessionId: sessionId,
          prompt: [{ type: "text", text: userMessage }],
        });
      } else if (msg.result.stopReason) {
        // prompt resolved
        console.log(`\n✓ Turn completed: ${msg.result.stopReason}`);
        if (msg.result.usage) {
          console.log(`  Usage:`, JSON.stringify(msg.result.usage));
        }
        // Done — kill after short delay
        setTimeout(() => {
          proc.kill();
          process.exit(0);
        }, 1000);
      }
    }
  }

  // Handle notifications (agent -> host, no id)
  if (msg.method === "session/update" && msg.params) {
    const update = msg.params.update ?? msg.params;
    const type = update.sessionUpdate;
    if (type === "agent_message_chunk") {
      const text = update.content?.text ?? "";
      process.stdout.write(text);
    } else if (type === "agent_thought_chunk") {
      const text = update.content?.text ?? "";
      process.stderr.write(`\x1b[90m${text}\x1b[0m`); // grey for thinking
    } else if (type === "tool_call" || type === "tool_call_update") {
      // Skip tool call details for brevity
    } else if (type) {
      console.log(`\n[${type}]`, JSON.stringify(update).slice(0, 200));
    }
  }
}

proc.stdout.on("data", (data: Buffer) => {
  buffer += data.toString();
  const lines = buffer.split("\n");
  buffer = lines.pop() ?? ""; // keep last partial line
  for (const line of lines) {
    processLine(line);
  }
});

proc.stderr.on("data", (data: Buffer) => {
  // ACP CLI logger writes to stderr
  const text = data.toString().trim();
  if (text) console.error(`[acp] ${text}`);
});

proc.on("exit", (code) => {
  console.log(`\n\nACP CLI exited (code=${code})`);
});

// Start: Step 1 — initialize
console.log("→ initialize");
send("initialize", {
  protocolVersion: 1,
  clientInfo: { name: "test", version: "1.0" },
  clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
});

// Step 2 — session/new (will trigger step 3 automatically once sessionId is known)
setTimeout(() => {
  console.log("→ session/new");
  send("session/new", { cwd: "/tmp", mcpServers: [] });
}, 500);

// Safety timeout
setTimeout(() => {
  console.error("\n[timeout] killing after 60s");
  proc.kill();
  process.exit(1);
}, 60_000);
