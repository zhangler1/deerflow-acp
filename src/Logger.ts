/**
 * Logger — writes to a file, never to stdout (which is used by ACP protocol).
 *
 * Set DEERFLOW_LOGS environment variable to enable file logging.
 */

import fs from "node:fs";
import path from "node:path";
import type { LogContext } from "./types";

class Logger {
  private readonly logFilePath: string | null;

  constructor() {
    const logDir = process.env["DEERFLOW_LOGS"];
    if (!logDir) {
      this.logFilePath = null;
      return;
    }
    try {
      fs.mkdirSync(logDir, { recursive: true });
      this.logFilePath = path.join(logDir, "deerflow-acp.log");
    } catch {
      this.logFilePath = null;
    }
  }

  error(message: string, err: unknown): void {
    this.log(`[ERROR] ${message}`, { exception: formatError(err) });
  }

  log(message: string, context?: LogContext): void {
    if (!this.logFilePath) return;
    try {
      const ts = formatTimestamp(new Date());
      const ctx = context ? ` ${JSON.stringify(context)}` : "";
      const prefix = message.startsWith("[") ? "" : "[SYS] ";
      fs.appendFileSync(this.logFilePath, `${ts} ${prefix}${message}${ctx}\n`);
    } catch {
      // ignore
    }
  }
}

function formatTimestamp(date: Date): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss},${ms}`;
}

function formatError(err: unknown): string {
  if (err instanceof Error) {
    const parts = [`${err.name}: ${err.message}`];
    if (err.stack) parts.push(err.stack);
    return parts.join("\n");
  }
  return String(err);
}

export const logger = new Logger();
