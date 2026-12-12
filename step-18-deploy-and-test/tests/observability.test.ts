import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorType, inSpan, logToolCall } from "../src/observability/trace";
import { callOk, callTool, ORIGIN } from "./helpers";
import { seededAdmin } from "./event-helpers";
import { deleteCompanySales, hasDb } from "./sales-helpers";

/**
 * Step 17: every tool call writes ONE structured log line (Workers Logs
 * indexes its fields) and runs in a span. The line carries ids, the tool,
 * the duration, the outcome and an error TYPE: never arguments, results,
 * emails or SQL (ARCHITECTURE.md A9).
 */

type Line = Record<string, unknown>;
const orgs: string[] = [];

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
});
afterAll(async () => {
  vi.restoreAllMocks();
  if (orgs.length > 0) await deleteCompanySales(orgs);
});

/** Captures console.log and console.error objects whose event is tool_call. */
function captureToolCalls() {
  const lines: Line[] = [];
  const keep = (...args: unknown[]) => {
    for (const arg of args) if (arg && typeof arg === "object" && (arg as Line).event === "tool_call") lines.push(arg as Line);
  };
  const spies = [vi.spyOn(console, "log").mockImplementation(keep), vi.spyOn(console, "error").mockImplementation(keep)];
  return { lines, stop: () => spies.forEach((s) => s.mockRestore()) };
}

describe("the log line and span helpers (unit)", () => {
  it("logToolCall writes one object with snake_case fields, to console.error only for errors", () => {
    const { lines, stop } = captureToolCalls();
    try {
      logToolCall({ tool: "list_orders", orgId: "o1", userId: "u1", requestId: "r1", durationMs: 12, outcome: "ok" });
      logToolCall({ tool: "create_order", orgId: "o1", userId: "u1", requestId: "r2", durationMs: 30, outcome: "error", errorType: "tool_error" });
    } finally {
      stop();
    }
    expect(lines).toEqual([
      { event: "tool_call", tool: "list_orders", org_id: "o1", user_id: "u1", request_id: "r1", duration_ms: 12, outcome: "ok" },
      { event: "tool_call", tool: "create_order", org_id: "o1", user_id: "u1", request_id: "r2", duration_ms: 30, outcome: "error", error_type: "tool_error" },
    ]);
  });

  it("inSpan returns the callback's value, re-throws its error unchanged, and errorType never exposes a message", async () => {
    expect(await inSpan("unit.ok", { n: 1 }, async () => 42)).toBe(42);
    const boom = new TypeError("secret detail: postgres://user:pw@host/db");
    await expect(inSpan("unit.fail", {}, async () => Promise.reject(boom))).rejects.toBe(boom);
    expect(errorType(boom)).toBe("TypeError");
    expect(errorType("text")).toBe("string");
  });
});

describe.skipIf(!hasDb)("every tool call is logged once, without its data", { timeout: 120_000 }, () => {
  it("ok, needs_confirmation and error calls each log one line with ids, outcome and duration only", async () => {
    const a = await seededAdmin("Ifrah", orgs);
    const { lines, stop } = captureToolCalls();
    try {
      await callOk(a.token, "list_orders", {});
      await callTool(a.token, "remove_member", { email: "private.person@example.com" });
      await callTool(a.token, "create_order", { customer_email: "nobody.private@example.com", items: [{ product: "x", quantity: 1 }] });
    } finally {
      stop();
    }
    const mine = lines.filter((l) => l.org_id === a.orgId);
    expect(mine.map((l) => [l.tool, l.outcome])).toEqual([
      ["list_orders", "ok"],
      ["remove_member", "needs_confirmation"],
      ["create_order", "error"],
    ]);
    for (const line of mine) {
      expect(line.user_id).toBe(a.userId);
      expect(typeof line.request_id).toBe("string");
      expect(line.duration_ms).toBeGreaterThanOrEqual(0);
      expect(Object.keys(line).every((k) => ["event", "tool", "org_id", "user_id", "request_id", "duration_ms", "outcome", "error_type"].includes(k))).toBe(
        true,
      );
    }
    expect(mine[2]!.error_type).toBe("tool_error");
    expect(JSON.stringify(mine)).not.toMatch(/private\.person|nobody\.private|example\.com|SELECT|INSERT/);
  });
});
