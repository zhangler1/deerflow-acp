/**
 * Type definitions for the DeerFlow ACP bridge.
 */

// ── DeerFlow Gateway types ──────────────────────────────────────────

export interface DeerFlowModel {
  name: string;
  display_name: string;
  provider?: string;
}

export interface ThreadCreateResponse {
  thread_id: string;
}

export interface ThreadState {
  values: Record<string, unknown>;
  next: string[];
}

export interface UsageMetadata {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

export interface MessageToolCall {
  name: string;
  args: Record<string, unknown>;
  id: string;
}

/** Human input option for clarification requests. */
export interface HumanInputOption {
  id: string;
  label: string;
  value: string;
}

/** Structured human input request payload (from clarification middleware). */
export interface HumanInputRequest {
  version: 1;
  kind: "human_input_request";
  source: string;
  request_id: string;
  tool_call_id?: string;
  clarification_type?: string;
  title?: string;
  question: string;
  context?: string | null;
  input_mode: "free_text" | "choice" | "choice_with_other";
  options?: HumanInputOption[];
}

/** LangGraph messages-tuple event data payload. */
export interface MessagesTupleData {
  type?: string;
  content?: unknown;
  id?: string;
  role?: string;
  tool_calls?: MessageToolCall[];
  tool_call_id?: string;
  name?: string;
  usage_metadata?: UsageMetadata;
  additional_kwargs?: Record<string, unknown>;
  /** ToolMessage.artifact — present on ask_clarification tool results. */
  artifact?: Record<string, unknown> | null;
}

/** A parsed SSE event from the DeerFlow Gateway stream. */
export interface SseEvent {
  event: string;
  data: unknown;
}

/** Request body for POST /api/threads/{id}/runs/stream. */
export interface RunRequestBody {
  assistant_id?: string;
  input?: {
    messages: Array<Record<string, unknown>>;
  };
  config?: {
    configurable?: Record<string, unknown>;
  };
  context?: Record<string, unknown>;
  stream_mode?: string[] | string;
  multitask_strategy?: string;
  on_disconnect?: string;
  on_completion?: string;
}

/** Result of consuming an SSE stream. */
export interface RunResult {
  usage: UsageMetadata | null;
  stopReason?: string;
}

// ── ACP session state ───────────────────────────────────────────────

export interface SessionState {
  sessionId: string;
  currentModelId: string;
  availableModels: DeerFlowModel[];
  cwd: string;
  currentRunId: string | null;
  mode: string;
  lastUsage: UsageMetadata | null;
}

// ── Logger ──────────────────────────────────────────────────────────

export interface LogContext {
  [key: string]: unknown;
}
