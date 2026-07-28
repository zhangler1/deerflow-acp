/**
 * DeerFlowEventHandler — translates DeerFlow SSE events to ACP session/update.
 *
 * Event mapping (DeerFlow SSE → ACP SessionUpdate):
 *
 *  messages-tuple / messages:
 *    type=ai, content=string       → agent_message_chunk
 *    type=ai, tool_calls=[...]     → tool_call
 *    type=ai, usage_metadata={...}→ usage_update
 *    type=tool, content=...       → tool_call_update (completed)
 *    type=tool, name=ask_clarification, artifact.human_input
 *                                  → human_input (custom session update)
 *                                    + tool_call_update (completed)
 *
 *  values:
 *    messages array (full snapshot) → session_info_update (title)
 *
 *  custom:
 *    (Phase 3 — tool/plan custom events)
 *
 *  end:
 *    (handled by DeerFlowHttpClient, not dispatched here)
 */

import type { AgentSideConnection } from "@agentclientprotocol/sdk";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import type { MessagesTupleData, SseEvent, SessionState, UsageMetadata, HumanInputRequest } from "./types";
import { logger } from "./Logger";

type UpdateEvent = SessionNotification["update"];

export class DeerFlowEventHandler {
  private readonly connection: AgentSideConnection;
  private readonly state: SessionState;
  /** Track emitted tool_call IDs so we don't duplicate them. */
  private readonly emittedToolCalls = new Set<string>();

  constructor(connection: AgentSideConnection, state: SessionState) {
    this.connection = connection;
    this.state = state;
  }

  /**
   * Dispatch a parsed SSE event.
   * Sends `session/update` notifications to the ACP client.
   */
  async handleSseEvent(event: SseEvent): Promise<void> {
    try {
      switch (event.event) {
        case "values":
          await this.handleValues(event.data);
          break;
        case "messages-tuple":
        case "messages":
          await this.handleMessagesTuple(event.data);
          break;
        case "metadata":
          // Capture run_id for cancel support
          if (event.data && typeof event.data === "object") {
            const meta = event.data as Record<string, unknown>;
            if (typeof meta["run_id"] === "string") {
              this.state.currentRunId = meta["run_id"];
            }
          }
          break;
        case "custom":
          // Phase 3 — custom events (plan, tool details)
          break;
        default:
          // Unknown event type — ignore
          break;
      }
    } catch (err) {
      logger.error("DeerFlowEventHandler.handleSseEvent", err);
    }
  }

  // ── Values (full state snapshot) ───────────────────────────────

  private async handleValues(data: unknown): Promise<void> {
    if (typeof data !== "object" || data === null) return;
    const values = data as Record<string, unknown>;

    // Extract title if present → session_info_update
    const title = values["title"];
    if (typeof title === "string" && title.length > 0) {
      await this.sendUpdate({
        sessionUpdate: "session_info_update",
        title,
      });
    }
  }

  // ── messages-tuple (LLM token-level delta) ────────────────────

  private async handleMessagesTuple(rawData: unknown): Promise<void> {
    // Real Gateway sends `messages` events as [message, run_metadata] arrays.
    // Also handle the case where data is a plain object (mock/older format).
    let data: MessagesTupleData;
    if (Array.isArray(rawData) && rawData.length > 0) {
      data = rawData[0] as MessagesTupleData;
    } else if (rawData && typeof rawData === "object") {
      data = rawData as MessagesTupleData;
    } else {
      return;
    }

    // Handle usage metadata (can appear on any message type)
    if (data.usage_metadata) {
      this.state.lastUsage = data.usage_metadata;
      await this.sendUsageUpdate(data.usage_metadata);
    }

    const msgType = data.type;

    // Handle AI message types: "ai" (LangGraph) and "AIMessageChunk" (streaming)
    if (msgType === "ai" || msgType === "AIMessageChunk") {
      // AI message — could be text content delta or tool call
      if (data.tool_calls && data.tool_calls.length > 0) {
        await this.handleAiToolCalls(data);
      } else if (data.content !== undefined && data.content !== null && data.content !== "") {
        await this.handleAiContent(data);
      }
    } else if (msgType === "tool") {
      // Tool result message → tool_call_update (completed)
      await this.handleToolResult(data);
    }
    // Other message types (human, system) are ignored
  }

  // ── AI text delta → agent_message_chunk ────────────────────────

  private async handleAiContent(data: MessagesTupleData): Promise<void> {
    const content = extractTextContent(data.content);
    if (!content) return;

    await this.sendUpdate({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: content,
      },
      ...(data.id ? { messageId: data.id } : {}),
    });
  }

  // ── AI tool calls → tool_call ─────────────────────────────────

  private async handleAiToolCalls(data: MessagesTupleData): Promise<void> {
    if (!data.tool_calls) return;

    for (const tc of data.tool_calls) {
      if (this.emittedToolCalls.has(tc.id)) continue;
      this.emittedToolCalls.add(tc.id);

      await this.sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: tc.id,
        title: tc.name,
        kind: "other",
        status: "pending",
        rawInput: tc.args,
      });
    }
  }

  // ── Tool result → tool_call_update (completed) ────────────────

  private async handleToolResult(data: MessagesTupleData): Promise<void> {
    const toolCallId = data.tool_call_id;
    if (!toolCallId) return;

    // ask_clarification tool results carry a structured human_input payload
    // in ToolMessage.artifact. Emit a custom "human_input" session update so
    // the ACP client (agent-work) can render an interactive clarification card
    // with options / free-text input — not just a plain tool-call bubble.
    if (data.name === "ask_clarification" && data.artifact) {
      const humanInput = data.artifact["human_input"] as HumanInputRequest | undefined;
      if (humanInput && humanInput.kind === "human_input_request") {
        await this.sendCustomUpdate({
          sessionUpdate: "human_input",
          humanInput,
        });
      }
    }

    const content = extractTextContent(data.content);

    await this.sendUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "completed",
      rawOutput: { output: content },
    });
  }

  // ── Usage update ──────────────────────────────────────────────

  private async sendUsageUpdate(usage: UsageMetadata): Promise<void> {
    // ACP UsageUpdate uses `used` (tokens in context) and `size` (context window).
    // DeerFlow gives us total_tokens; use it as `used`. We don't know the
    // context window size, so set size = max(used, 1) as a fallback.
    const used = usage.total_tokens;
    await this.sendUpdate({
      sessionUpdate: "usage_update",
      used,
      size: Math.max(used, 1),
    });
  }

  // ── Send session/update notification ──────────────────────────

  private async sendUpdate(update: UpdateEvent): Promise<void> {
    await this.connection.sessionUpdate({
      sessionId: this.state.sessionId,
      update,
    });
  }

  // ── Send a custom (non-standard) session/update ───────────────
  // ACP SDK types don't include "human_input", so bypass with `as any`.
  // The agent-work backend translate.ts handles this sessionUpdate value.
  private async sendCustomUpdate(update: Record<string, unknown>): Promise<void> {
    await this.connection.sessionUpdate({
      sessionId: this.state.sessionId,
      update: update as any,
    });
  }
}

// ── Helpers ────────────────────────────────────────────────────────

/**
 * Extract text from LangGraph message content.
 *
 * Content can be:
 *  - A plain string (simple text message)
 *  - An array of content blocks [{type: "text", text: "..."}, ...]
 */
function extractTextContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        if (typeof block === "object" && block !== null) {
          const b = block as Record<string, unknown>;
          if (b["type"] === "text" && typeof b["text"] === "string") {
            return b["text"];
          }
        }
        return "";
      })
      .join("");
  }
  return "";
}
