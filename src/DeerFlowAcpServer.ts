/**
 * DeerFlowAcpServer — ACP protocol layer.
 *
 * Implements the ACP `Agent` interface by translating ACP methods
 * into DeerFlow Gateway HTTP/SSE calls.
 *
 * ACP method → DeerFlow endpoint mapping:
 *   initialize       → GET /api/models
 *   session/new      → POST /api/threads
 *   session/load     → GET /api/threads/{id}/state
 *   session/prompt   → POST /api/threads/{id}/runs/stream (SSE)
 *   session/cancel   → POST /api/threads/{id}/runs/{run_id}/cancel + abort
 *   session/list     → GET /api/threads
 *   session/delete   → DELETE /api/threads/{id}
 */

import type {
  AgentSideConnection,
  InitializeRequest,
  InitializeResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  CancelNotification,
  AuthenticateRequest,
  AuthenticateResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  SetSessionModeRequest,
  SetSessionModeResponse,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  Implementation,
  AgentCapabilities,
  SessionMode,
  ModelInfo,
  Usage,
  StopReason,
  ContentBlock,
} from "@agentclientprotocol/sdk";
import { RequestError, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { DeerFlowHttpClient } from "./DeerFlowHttpClient";
import { DeerFlowEventHandler } from "./DeerFlowEventHandler";
import { logger } from "./Logger";
import type { SessionState, DeerFlowModel } from "./types";

const AGENT_INFO: Implementation = {
  name: "deerflow-acp",
  version: "0.1.0",
};

const AGENT_CAPABILITIES: AgentCapabilities = {
  loadSession: true,
};

export class DeerFlowAcpServer {
  private readonly connection: AgentSideConnection;
  private readonly httpClient: DeerFlowHttpClient;
  private readonly sessions = new Map<string, SessionState>();
  private readonly defaultModel: string;

  /** AbortController for the currently active prompt (per session). */
  private readonly activeAbortControllers = new Map<string, AbortController>();

  /** Notification queue per session — ensures ordered delivery. */
  private readonly notificationQueues = new Map<string, Promise<void>>();

  constructor(
    connection: AgentSideConnection,
    httpClient: DeerFlowHttpClient,
    defaultModel?: string,
  ) {
    this.connection = connection;
    this.httpClient = httpClient;
    this.defaultModel = defaultModel ?? "";
  }

  // ── initialize ────────────────────────────────────────────────

  async initialize(_params: InitializeRequest): Promise<InitializeResponse> {
    logger.log("initialize");

    let models: DeerFlowModel[] = [];
    try {
      models = await this.httpClient.listModels();
    } catch (err) {
      logger.error("initialize: listModels failed", err);
    }

    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: AGENT_INFO,
      agentCapabilities: AGENT_CAPABILITIES,
      authMethods: [],
    };
  }

  // ── session/new ───────────────────────────────────────────────

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    logger.log("newSession", { cwd: params.cwd });

    const thread = await this.httpClient.createThread();
    const sessionId = thread.thread_id;

    // Fetch models for this session
    let models: DeerFlowModel[] = [];
    try {
      models = await this.httpClient.listModels();
    } catch {
      // ignore — models already fetched in initialize
    }

    const state: SessionState = {
      sessionId,
      currentModelId: this.defaultModel || (models[0]?.name ?? ""),
      availableModels: models,
      cwd: params.cwd ?? "",
      currentRunId: null,
      mode: "default",
      lastUsage: null,
    };
    this.sessions.set(sessionId, state);
    this.notificationQueues.set(sessionId, Promise.resolve());

    const modes: SessionMode[] = [
      { id: "default", name: "Default" },
    ];

    return {
      sessionId,
      modes: {
        availableModes: modes,
        currentModeId: "default",
      },
      models: models.length > 0
        ? {
            availableModels: models.map((m): ModelInfo => ({ modelId: m.name, name: m.display_name || m.name })),
            currentModelId: state.currentModelId,
          }
        : null,
      configOptions: null,
    };
  }

  // ── session/load ──────────────────────────────────────────────

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    logger.log("loadSession", { sessionId: params.sessionId });

    // Verify thread exists
    await this.httpClient.getThreadState(params.sessionId);

    let models: DeerFlowModel[] = [];
    try {
      models = await this.httpClient.listModels();
    } catch {
      // ignore
    }

    const state: SessionState = {
      sessionId: params.sessionId,
      currentModelId: this.defaultModel || (models[0]?.name ?? ""),
      availableModels: models,
      cwd: params.cwd ?? "",
      currentRunId: null,
      mode: "default",
      lastUsage: null,
    };
    this.sessions.set(params.sessionId, state);
    this.notificationQueues.set(params.sessionId, Promise.resolve());

    const modes: SessionMode[] = [{ id: "default", name: "Default" }];

    return {
      modes: {
        availableModes: modes,
        currentModeId: "default",
      },
      models: models.length > 0
        ? {
            availableModels: models.map((m): ModelInfo => ({ modelId: m.name, name: m.display_name || m.name })),
            currentModelId: state.currentModelId,
          }
        : null,
      configOptions: null,
    };
  }

  // ── session/prompt (core) ─────────────────────────────────────

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const state = this.sessions.get(params.sessionId);
    if (!state) {
      throw RequestError.invalidParams(`Unknown session: ${params.sessionId}`);
    }

    logger.log("prompt", { sessionId: params.sessionId });

    // Extract user message text from ContentBlock[]
    const userText = extractUserText(params.prompt);

    // Create an AbortController for this prompt (cancel() will abort it)
    const abortController = new AbortController();
    this.activeAbortControllers.set(params.sessionId, abortController);

    try {
      // Build DeerFlow run request body
      const body = this.httpClient.buildRunRequestBody(userText, {
        modelId: state.currentModelId || undefined,
        isPlanMode: state.mode === "plan",
        cwd: state.cwd || undefined,
      });

      // Create event handler
      const eventHandler = new DeerFlowEventHandler(this.connection, state);

      // Stream the run
      const result = await this.httpClient.streamRun(
        state.sessionId,
        body,
        abortController.signal,
        async (sseEvent) => {
          // Enqueue notification to maintain order
          await this.enqueueNotification(params.sessionId, () =>
            eventHandler.handleSseEvent(sseEvent),
          );
        },
      );

      // Wait for all pending notifications to flush
      await this.flushNotifications(params.sessionId);

      // Determine stop reason
      let stopReason: StopReason = "end_turn";
      if (abortController.signal.aborted) {
        stopReason = "cancelled";
      }

      // Build usage
      const usage: Usage | null = result.usage
        ? {
            inputTokens: result.usage.input_tokens,
            outputTokens: result.usage.output_tokens,
            totalTokens: result.usage.total_tokens,
          }
        : null;

      logger.log("prompt completed", {
        sessionId: params.sessionId,
        stopReason,
        usage,
      });

      return {
        stopReason,
        ...(usage ? { usage } : {}),
      };
    } catch (err) {
      logger.error("prompt error", err);

      // If aborted, return cancelled
      if (abortController.signal.aborted) {
        return { stopReason: "cancelled" };
      }

      // Re-throw as ACP error
      if (err instanceof RequestError) throw err;
      throw RequestError.internalError(
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      this.activeAbortControllers.delete(params.sessionId);
    }
  }

  // ── session/cancel ────────────────────────────────────────────

  async cancel(params: CancelNotification): Promise<void> {
    logger.log("cancel", { sessionId: params.sessionId });

    const state = this.sessions.get(params.sessionId);
    const controller = this.activeAbortControllers.get(params.sessionId);

    // Abort the fetch request
    controller?.abort();

    // Also call DeerFlow cancel API
    if (state?.currentRunId) {
      await this.httpClient.cancelRun(state.sessionId, state.currentRunId);
      state.currentRunId = null;
    }
  }

  // ── authenticate (no-op) ──────────────────────────────────────

  async authenticate(_params: AuthenticateRequest): Promise<AuthenticateResponse> {
    return { _meta: {} };
  }

  // ── session/setMode ───────────────────────────────────────────

  async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse | void> {
    const state = this.sessions.get(params.sessionId);
    if (state) {
      state.mode = params.modeId;
      logger.log("setSessionMode", { sessionId: params.sessionId, mode: params.modeId });
    }
  }

  // ── session/setConfigOption ───────────────────────────────────

  async setSessionConfigOption(
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    const state = this.sessions.get(params.sessionId);
    if (state && params.configId === "model") {
      // Model change
      state.currentModelId = params.value as string;
      logger.log("setConfigOption: model", { model: params.value });
    }
    return { configOptions: [] };
  }

  // ── session/list ──────────────────────────────────────────────

  async listSessions(_params: ListSessionsRequest): Promise<ListSessionsResponse> {
    try {
      const threads = await this.httpClient.listThreads();
      return {
        sessions: threads.map((t) => ({
          sessionId: t.thread_id,
          title: null,
          cwd: "",
          updatedAt: null,
        })),
      };
    } catch {
      return { sessions: [] };
    }
  }

  // ── Notification queue ────────────────────────────────────────

  private async enqueueNotification(
    sessionId: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    const queue = this.notificationQueues.get(sessionId) ?? Promise.resolve();
    const next = queue.then(fn, fn);
    this.notificationQueues.set(sessionId, next.catch(() => {}));
    await next;
  }

  private async flushNotifications(sessionId: string): Promise<void> {
    const queue = this.notificationQueues.get(sessionId);
    if (queue) {
      await queue.catch(() => {});
    }
  }
}

// ── Helpers ────────────────────────────────────────────────────────

/**
 * Extract text from ACP ContentBlock[] prompt.
 */
function extractUserText(prompt: ContentBlock[]): string {
  return prompt
    .map((block) => {
      if (block.type === "text") return block.text;
      if (block.type === "resource_link") return block.name ?? "";
      return "";
    })
    .join("\n");
}
