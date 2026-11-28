import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

/**
 * Sends one tools/call through the Worker's real fetch handler and returns the
 * JSON-RPC reply. The notes are stored in the local KV the test runtime gives
 * the NOTES binding.
 */
async function callTool(name: string, args: Record<string, unknown>, id = 1) {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      // The 2026-07-28 spec mirrors the method and tool name in headers.
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        // No handshake: every request carries its version and capabilities.
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  expect(response.status).toBe(200);
  return (await response.json()) as { id: number; result?: ToolResult; error?: { message: string } };
}

/** Calls a tool and expects a successful (non-error) result. */
async function callOk(name: string, args: Record<string, unknown>) {
  const reply = await callTool(name, args);
  expect(reply.error).toBeUndefined();
  expect(reply.result?.isError).toBeFalsy();
  return reply.result!;
}

/** Calls a tool and expects it to be refused, by a tool error or a JSON-RPC error. */
async function callRefused(name: string, args: Record<string, unknown>) {
  const reply = await callTool(name, args);
  const refused = reply.error !== undefined || reply.result?.isError === true;
  expect(refused).toBe(true);
  return reply.error?.message ?? reply.result!.content[0]!.text;
}

const sampleNote = {
  title: "Call with Ali at Karachi Foods",
  body: "Wants the new price list by Friday.",
  category: "call",
  account: "Karachi Foods",
};

describe("notes tools", () => {
  // The first request loads the Worker's modules (agents + MCP SDK), which can
  // take several seconds. Warm up once so the tests measure request handling.
  beforeAll(async () => {
    await exports.default.fetch("http://example.com/");
  }, 60_000);

  it("creates, gets, lists and deletes a note", async () => {
    const created = await callOk("create_note", sampleNote);
    const note = created.structuredContent as { id: string; title: string; createdAt: string };
    expect(note.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(note.title).toBe(sampleNote.title);
    expect(created.content[0]?.text).toContain(note.id);

    const fetched = await callOk("get_note", { id: note.id });
    expect(fetched.structuredContent).toMatchObject({ ...sampleNote, id: note.id });

    const listed = await callOk("list_notes", {});
    const summaries = (listed.structuredContent as { notes: { id: string; body?: string }[] }).notes;
    const summary = summaries.find((n) => n.id === note.id);
    expect(summary).toBeDefined();
    expect(summary?.body).toBeUndefined(); // list returns summaries, not full text

    const deleted = await callOk("delete_note", { id: note.id });
    expect(deleted.structuredContent).toEqual({ id: note.id, deleted: true });

    // After the delete, get_note gives a recoverable error that names the next step.
    const message = await callRefused("get_note", { id: note.id });
    expect(message).toContain("list_notes");
  });

  it("defaults the category to general", async () => {
    const created = await callOk("create_note", { title: "Price list", body: "Send the 2027 price list." });
    expect(created.structuredContent).toMatchObject({ category: "general" });
  });

  it("returns a recoverable error when deleting a note that does not exist", async () => {
    const message = await callRefused("delete_note", { id: crypto.randomUUID() });
    expect(message).toContain("nothing was deleted");
  });

  it("pages through notes with a cursor", async () => {
    for (let i = 0; i < 3; i++) {
      await callOk("create_note", { title: `Paging note ${i}`, body: "x" });
    }
    const first = (await callOk("list_notes", { limit: 2 })).structuredContent as {
      notes: unknown[];
      nextCursor?: string;
    };
    expect(first.notes).toHaveLength(2);
    expect(first.nextCursor).toBeTypeOf("string");

    const second = (await callOk("list_notes", { limit: 2, cursor: first.nextCursor })).structuredContent as {
      notes: unknown[];
    };
    expect(second.notes.length).toBeGreaterThan(0);
  });

  it("returns a recoverable error for an invalid cursor", async () => {
    // Cursors this server never issued. Without the check, local KV answers
    // with an empty page and the model would wrongly report "no notes".
    for (const cursor of ["not-a-real-cursor", "page2", "nc1."]) {
      const message = await callRefused("list_notes", { cursor });
      expect(message).toContain("without cursor");
    }
  });

  it("rejects input that breaks the schemas", async () => {
    await callRefused("get_note", { id: "not-a-uuid" });
    await callRefused("create_note", { ...sampleNote, category: "gossip" });
    await callRefused("create_note", { ...sampleNote, title: "x".repeat(121) });
    await callRefused("create_note", { ...sampleNote, body: "" });
    await callRefused("list_notes", { limit: 51 });
  });

  it("answers 20 concurrent create_note calls, each with its own note", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Concurrent note ${i + 1}`);

    // Fire all 20 at once so their handling overlaps in the same isolate.
    const replies = await Promise.all(
      titles.map((title, i) => callTool("create_note", { title, body: "Load test" }, i + 1)),
    );

    replies.forEach((reply, i) => {
      expect(reply.id).toBe(i + 1);
      expect(reply.result?.structuredContent).toMatchObject({ title: titles[i] });
    });

    // No two replies may share an id (no cross-talk between requests).
    const ids = new Set(replies.map((r) => r.result?.structuredContent?.id));
    expect(ids.size).toBe(titles.length);
  });

  it("serves older (2025-era) clients too", async () => {
    // Without the per-request envelope, the SDK connects the McpServer to a
    // per-request transport; a shared server would be refused (HTTP 500).
    const replies = await Promise.all(
      Array.from({ length: 5 }, async (_, i) => {
        const response = await exports.default.fetch("http://example.com/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-11-25",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: i + 1,
            method: "tools/call",
            params: { name: "list_notes", arguments: { limit: 1 } },
          }),
        });
        return { status: response.status, body: await response.text() };
      }),
    );

    for (const reply of replies) {
      expect(reply.status).toBe(200);
      expect(reply.body).toContain("notes");
    }
  });

  it("returns 404 for anything other than /mcp", async () => {
    const response = await exports.default.fetch("http://example.com/");
    expect(response.status).toBe(404);
  });
});
