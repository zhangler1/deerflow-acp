/**
 * DeerFlowHttpClient — HTTP/SSE transport layer.
 *
 * Encapsulates all communication with the DeerFlow Gateway:
 *  - Thread lifecycle (create, get state, delete, list)
 *  - Model listing
 *  - Run streaming (POST /api/threads/{id}/runs/stream → SSE)
 *  - Run cancellation
 *
 * The SSE parser handles:
 *  - Multi-line `data:` concatenation
 *  - `event:` / `data:` / blank-line framing
 *  - `: heartbeat` comment lines (ignored)
 *  - `end` event (terminates the stream)
 *  - UTF-8 multi-byte boundaries across chunk boundaries
 */

import type {
  DeerFlowModel,
  MessagesTupleData,
  RunRequestBody,
  RunResult,
  SseEvent,
  ThreadCreateResponse,
  ThreadState,
  UsageMetadata,
} from "./types";

const DEERFLOW_ASSISTANT_ID = "lead_agent";

export class DeerFlowHttpClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;

  constructor(
    baseUrl: string,
    authToken?: string,
    ownerUserId?: string,
  ) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.headers = {
      "Content-Type": "application/json",
      ...(authToken ? { "X-DeerFlow-Internal-Token": authToken } : {}),
      ...(ownerUserId ? { "X-DeerFlow-Owner-User-Id": ownerUserId } : {}),
    };
  }

  // ── Thread lifecycle ───────────────────────────────────────────

  async createThread(metadata?: Record<string, unknown>): Promise<ThreadCreateResponse> {
    const resp = await fetch(`${this.baseUrl}/api/threads`, {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ metadata: metadata ?? {} }),
    });
    if (!resp.ok) {
      throw new Error(`createThread failed: ${resp.status} ${await resp.text()}`);
    }
    return resp.json() as Promise<ThreadCreateResponse>;
  }

  async getThreadState(threadId: string): Promise<ThreadState> {
    const resp = await fetch(`${this.baseUrl}/api/threads/${threadId}/state`, {
      headers: this.headers,
    });
    if (!resp.ok) {
      throw new Error(`getThreadState failed: ${resp.status}`);
    }
    return resp.json() as Promise<ThreadState>;
  }

  async deleteThread(threadId: string): Promise<void> {
    const resp = await fetch(`${this.baseUrl}/api/threads/${threadId}`, {
      method: "DELETE",
      headers: this.headers,
    });
    if (!resp.ok && resp.status !== 404) {
      throw new Error(`deleteThread failed: ${resp.status}`);
    }
  }

  async listThreads(limit = 50): Promise<ThreadCreateResponse[]> {
    const resp = await fetch(`${this.baseUrl}/api/threads?limit=${limit}`, {
      headers: this.headers,
    });
    if (!resp.ok) {
      throw new Error(`listThreads failed: ${resp.status}`);
    }
    return resp.json() as Promise<ThreadCreateResponse[]>;
  }

  // ── Models ──────────────────────────────────────────────────────

  async listModels(): Promise<DeerFlowModel[]> {
    const resp = await fetch(`${this.baseUrl}/api/models`, {
      headers: this.headers,
    });
    if (!resp.ok) {
      throw new Error(`listModels failed: ${resp.status}`);
    }
    const data = await resp.json() as unknown;
    // Gateway returns { models: [...] } (primary) or { data: [...] } or [...]
    if (Array.isArray(data)) {
      return data as DeerFlowModel[];
    }
    if (typeof data === "object" && data !== null) {
      const obj = data as Record<string, unknown>;
      for (const key of ["models", "data"]) {
        if (key in obj && Array.isArray(obj[key])) {
          return obj[key] as DeerFlowModel[];
        }
      }
    }
    return [];
  }

  // ── Run streaming ──────────────────────────────────────────────

  /**
   * POST /api/threads/{id}/runs/stream and consume the SSE response.
   *
   * Calls `onEvent` for each parsed SSE event (except `end` and heartbeats).
   * Returns when the `end` event is received or the stream closes.
   */
  async streamRun(
    threadId: string,
    body: RunRequestBody,
    signal: AbortSignal,
    onEvent: (event: SseEvent) => void,
  ): Promise<RunResult> {
    const url = `${this.baseUrl}/api/threads/${threadId}/runs/stream`;
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        ...this.headers,
        Accept: "text/event-stream",
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`streamRun failed: ${resp.status} ${text}`);
    }
    if (!resp.body) {
      throw new Error("streamRun: no response body");
    }

    return consumeSseStream(resp.body, onEvent, signal);
  }

  // ── Run cancellation ──────────────────────────────────────────

  async cancelRun(threadId: string, runId: string): Promise<void> {
    try {
      await fetch(
        `${this.baseUrl}/api/threads/${threadId}/runs/${runId}/cancel`,
        {
          method: "POST",
          headers: this.headers,
        },
      );
    } catch {
      // Best-effort: the AbortController will also cancel the fetch.
    }
  }

  // ── Helper: build standard RunRequestBody ──────────────────────

  buildRunRequestBody(
    userMessage: string,
    options: {
      modelId?: string;
      thinkingEnabled?: boolean;
      isPlanMode?: boolean;
      cwd?: string;
    } = {},
  ): RunRequestBody {
    return {
      assistant_id: DEERFLOW_ASSISTANT_ID,
      input: {
        messages: [{ role: "user", content: userMessage }],
      },
      context: {
        ...(options.modelId ? { model_name: options.modelId } : {}),
        thinking_enabled: options.thinkingEnabled ?? false,
        is_plan_mode: options.isPlanMode ?? false,
        ...(options.cwd ? { cwd: options.cwd } : {}),
      },
      stream_mode: ["values", "messages-tuple", "custom"],
      on_disconnect: "cancel",
      on_completion: "keep",
    };
  }
}

// ── SSE stream consumer ────────────────────────────────────────────

/**
 * Parse and consume an SSE byte stream from the DeerFlow Gateway.
 *
 * Handles:
 *  - `event: <type>\n` / `data: <json>\n` / blank line = event boundary
 *  - Multiple `data:` lines are concatenated
 *  - `: heartbeat\n\n` comment lines are ignored
 *  - `end` event terminates the stream and returns RunResult
 *  - UTF-8 multi-byte characters split across chunks
 */
async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: SseEvent) => void,
  signal: AbortSignal,
): Promise<RunResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent = "";
  let currentData = "";
  let result: RunResult = { usage: null };

  try {
    while (true) {
      if (signal.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      // Process complete lines
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
        buffer = buffer.slice(newlineIndex + 1);

        if (line === "") {
          // Blank line = event boundary
          if (currentEvent) {
            const data = currentData ? parseJsonSafe(currentData) : {};
            if (currentEvent === "end") {
              // Gateway sends `data: null` for end events — handle gracefully.
              // Usage may also be carried in the last messages-tuple event.
              const endData = (data && typeof data === "object"
                ? data
                : {}) as { usage?: UsageMetadata; stop_reason?: string };
              if (endData.usage) {
                result = { usage: endData.usage, stopReason: endData.stop_reason };
              }
              return result;
            }
            onEvent({ event: currentEvent, data });
            currentEvent = "";
            currentData = "";
          }
          continue;
        }

        if (line.startsWith(":")) {
          // Comment line (e.g. heartbeat) — ignore
          continue;
        }

        if (line.startsWith("event: ")) {
          currentEvent = line.slice(7).trim();
        } else if (line.startsWith("data: ")) {
          currentData += line.slice(6);
        } else if (line.startsWith("id: ")) {
          // Last-Event-ID — not used but could be for resumable streams
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  return result;
}

function parseJsonSafe(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
