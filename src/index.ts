#!/usr/bin/env node

/**
 * deerflow-acp — ACP bridge entry point.
 *
 * Reads environment variables, creates an AgentSideConnection over
 * stdin/stdout NDJSON, and dispatches requests to DeerFlowAcpServer.
 *
 * Environment variables:
 *   DEERFLOW_GATEWAY_URL          Gateway base URL (default: http://localhost:8001)
 *   DEER_FLOW_INTERNAL_AUTH_TOKEN  Internal auth token
 *   DEERFLOW_OWNER_USER_ID         Owner user ID (optional)
 *   DEERFLOW_DEFAULT_MODEL         Default model name (optional)
 *   DEERFLOW_LOGS                  Log directory (optional, enables file logging)
 */

import * as acp from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
import { DeerFlowAcpServer } from "./DeerFlowAcpServer";
import { DeerFlowHttpClient } from "./DeerFlowHttpClient";
import { logger } from "./Logger";

// ── Version flag ──────────────────────────────────────────────────

if (process.argv.includes("--version")) {
  process.stdout.write("deerflow-acp 0.1.0\n");
  process.exit(0);
}

// ── Start ACP server ─────────────────────────────────────────────

startAcpServer();

function startAcpServer(): void {
  const gatewayUrl = process.env["DEERFLOW_GATEWAY_URL"] ?? "http://localhost:8001";
  const authToken = process.env["DEER_FLOW_INTERNAL_AUTH_TOKEN"];
  const ownerUserId = process.env["DEERFLOW_OWNER_USER_ID"];
  const defaultModel = process.env["DEERFLOW_DEFAULT_MODEL"];

  logger.log("Startup", {
    gatewayUrl,
    hasAuthToken: !!authToken,
    hasOwnerUserId: !!ownerUserId,
    defaultModel: defaultModel ?? null,
  });

  const httpClient = new DeerFlowHttpClient(gatewayUrl, authToken, ownerUserId);

  // Create NDJSON stream over stdin/stdout
  const stream = acp.ndJsonStream(
    Writable.toWeb(process.stdout),
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  );

  // AgentSideConnection wires the agent to the stream.
  // The toAgent callback receives the connection (for sending notifications)
  // and returns the Agent implementation.
  const connection = new acp.AgentSideConnection(
    (conn) => new DeerFlowAcpServer(conn, httpClient, defaultModel),
    stream,
  );

  // Clean up on connection close
  connection.closed.then(() => {
    logger.log("Connection closed");
  });

  // Handle process signals
  process.on("SIGTERM", () => {
    logger.log("SIGTERM received");
    process.exit(0);
  });

  process.on("SIGINT", () => {
    logger.log("SIGINT received");
    process.exit(0);
  });
}
