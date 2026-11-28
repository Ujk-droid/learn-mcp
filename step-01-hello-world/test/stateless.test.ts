import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

/** Sends one tools/call for `greet` through the Worker's real fetch handler. */
async function callGreet(id: number, name: string) {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      // The 2026-07-28 spec mirrors the method and tool name in headers.
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
        // No handshake: every request carries its version and capabilities.
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  expect(response.status).toBe(200);
  return (await response.json()) as {
    id: number;
    result: {
      content: { type: string; text: string }[];
      structuredContent: { greeting: string };
    };
  };
}

/**
 * Sends the same call the way an older (2025-era) client does: no per-request
 * envelope and an older protocol header. We keep the handler's default
 * `legacy: "stateless"` so these clients still work, and the SDK serves them by
 * connecting the McpServer to a per-request transport.
 */
async function callGreetLegacy(id: number, name: string) {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "greet", arguments: { name } },
    }),
  });
  return { status: response.status, body: await response.text() };
}

describe("stateless server", () => {
  // The first request loads and transforms the Worker's modules (agents + MCP
  // SDK), which can take several seconds. Warm up once so the timed tests
  // below measure request handling, not the cold start.
  beforeAll(async () => {
    await exports.default.fetch("http://example.com/");
  }, 60_000);

  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer-${i + 1}`);

    // Fire all 20 at once so their handling overlaps in the same isolate.
    const replies = await Promise.all(names.map((name, i) => callGreet(i + 1, name)));

    replies.forEach((reply, i) => {
      const name = names[i]!;
      expect(reply.id).toBe(i + 1);
      expect(reply.result.structuredContent.greeting).toBe(`Hello, ${name}! Welcome to Stockroom.`);
      expect(reply.result.content[0]?.text).toContain(name);
    });

    // No two replies may share a greeting (no cross-talk between requests).
    const greetings = new Set(replies.map((r) => r.result.structuredContent.greeting));
    expect(greetings.size).toBe(names.length);
  });

  it("answers 20 concurrent greet calls from older (2025-era) clients", async () => {
    // This is the test that fails if the McpServer is shared at module level:
    // a server still connected to one request is refused for the next (HTTP 500).
    const names = Array.from({ length: 20 }, (_, i) => `Legacy-${i + 1}`);

    const replies = await Promise.all(names.map((name, i) => callGreetLegacy(i + 1, name)));

    replies.forEach((reply, i) => {
      expect(reply.status).toBe(200);
      expect(reply.body).toContain(`Hello, ${names[i]}! Welcome to Stockroom.`);
    });
  });

  it("returns 404 for anything other than /mcp", async () => {
    const response = await exports.default.fetch("http://example.com/");
    expect(response.status).toBe(404);
  });
});
