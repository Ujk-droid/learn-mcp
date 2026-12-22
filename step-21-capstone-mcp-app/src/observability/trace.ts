import { tracing } from "cloudflare:workers";

/**
 * Step 17: logs and traces, in one small module so every part of the server
 * logs and traces the same way.
 *
 * LOGS. One JSON object per line. Workers Logs indexes the fields of an
 * object passed to console.log, so `event = "tool_call" AND outcome =
 * "error"` is a query in the dashboard rather than a text search.
 *
 * SPANS. Cloudflare traces fetches, D1, KV, queue and Durable Object calls by
 * itself (observability.traces in wrangler.jsonc). Custom spans add OUR
 * names: which tool, which kind of transaction, which queue, which Workflow
  * call, so a slow trace says "tool list_products → db.transaction (read)"
 * and not only "a TCP connection".
 *
 * WHAT NEVER GOES IN A LOG OR A SPAN: secrets, connection strings, SQL text,
 * tool arguments, results, emails, names. Only ids (company, user,
 * request), names of things (tool, queue), numbers and an error's TYPE.
 * The hardening tests check this.
 */

/** Allowed attribute values: ids, names and numbers only. */
export type Attributes = Record<string, string | number | boolean | undefined>;

/**
 * Runs `fn` inside a custom span named `name`. `enterSpan` ends the span when
 * the returned promise settles, so there's no end() to forget. A thrown error
 * marks the span as failed with the error's type (never its message, which
 * can carry data) and is re-thrown unchanged.
 */
export function inSpan<T>(name: string, attributes: Attributes, fn: () => Promise<T>): Promise<T> {
  // Tracing can be missing where no runtime provides it (some test pools): then just run.
  const api = tracing as Tracing | undefined;
  if (typeof api?.enterSpan !== "function") return fn();
  return api.enterSpan(name, async (span) => {
    span.setAttributes(attributes);
    try {
      const result = await fn();
      span.setStatus({ code: "ok" });
      return result;
    } catch (error) {
      span.setStatus({ code: "error" });
      span.setAttribute("error.type", errorType(error));
      throw error;
    }
  });
}

/** An error's type, safe to log: its class name, never its message. */
export function errorType(error: unknown): string {
  if (error instanceof Error) return error.name || "Error";
  return typeof error;
}

/** The outcome of a tool call, as the audit log and the logs record it. */
export type ToolOutcome = "ok" | "refused" | "error" | "needs_confirmation";

export interface ToolCallLog {
  tool: string;
  orgId: string;
  userId: string;
  requestId: string;
  durationMs: number;
  outcome: ToolOutcome;
  /** Set when outcome is "error" or "refused": a thrown error's class, or "tool_error" / "refused". */
  errorType?: string;
}

/** The one log line per tool call (snake_case fields: they become the Workers Logs field names). */
export function logToolCall(entry: ToolCallLog): void {
  const line = {
    event: "tool_call",
    tool: entry.tool,
    org_id: entry.orgId,
    user_id: entry.userId,
    request_id: entry.requestId,
    duration_ms: entry.durationMs,
    outcome: entry.outcome,
    ...(entry.errorType ? { error_type: entry.errorType } : {}),
  };
  if (entry.outcome === "error") console.error(line);
  else console.log(line);
}
