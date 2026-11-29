import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

type RpcReply<T> = { id: number; result?: T; error?: { code: number; message: string } };

/** The request headers the 2026-07-28 Streamable HTTP binding requires. */
function headersFor(method: string, params: Record<string, unknown>) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  // Mcp-Name mirrors params.name (tools, prompts) or params.uri (resources).
  const name = params.name ?? params.uri;
  if (typeof name === "string") headers["mcp-name"] = name;
  return headers;
}

function bodyFor(method: string, params: Record<string, unknown>, id: number) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method,
    params: {
      ...params,
      // No handshake: every request carries its version and capabilities.
      _meta: {
        "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  });
}

/** Sends any JSON-RPC request through the Worker's real fetch handler. */
async function rpc<T>(method: string, params: Record<string, unknown> = {}, id = 1): Promise<RpcReply<T>> {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: headersFor(method, params),
    body: bodyFor(method, params, id),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as RpcReply<T>;
}

async function rpcOk<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const reply = await rpc<T>(method, params);
  expect(reply.error).toBeUndefined();
  return reply.result!;
}

type Resource = { uri: string; name: string; description?: string; mimeType?: string };
type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown> };
type PromptResult = { messages: { role: string; content: { type: string; text: string } }[] };

async function createNote(args: Record<string, unknown>) {
  const result = await rpcOk<ToolResult>("tools/call", { name: "create_note", arguments: args });
  expect(result.isError).toBeFalsy();
  return result.structuredContent as { id: string; title: string };
}

async function listResourceUris() {
  const { resources } = await rpcOk<{ resources: Resource[] }>("resources/list");
  return resources.map((r) => r.uri);
}

describe("notes as resources", () => {
  beforeAll(async () => {
    await exports.default.fetch("http://example.com/"); // warm up module loading
  }, 60_000);

  it("advertises the note://{id} resource template", async () => {
    const { resourceTemplates } = await rpcOk<{ resourceTemplates: { uriTemplate: string; mimeType?: string }[] }>(
      "resources/templates/list",
    );
    expect(resourceTemplates).toContainEqual(expect.objectContaining({ uriTemplate: "note://{id}", mimeType: "text/markdown" }));
  });

  it("lists, reads and then drops a note's resource", async () => {
    const note = await createNote({ title: "Visit to Lahore Mart", body: "Asked for a 5% volume discount.", category: "meeting", account: "Lahore Mart" });
    const uri = `note://${note.id}`;

    const { resources } = await rpcOk<{ resources: Resource[] }>("resources/list");
    const listed = resources.find((r) => r.uri === uri);
    // title is what clients show in the picker, so each note needs its own,
    // not the template's "Sales note".
    expect(listed).toMatchObject({ name: "Visit to Lahore Mart", title: "Visit to Lahore Mart", mimeType: "text/markdown" });
    expect(listed?.description).toContain("Lahore Mart");

    const { contents } = await rpcOk<{ contents: { uri: string; text: string }[] }>("resources/read", { uri });
    expect(contents[0]?.uri).toBe(uri);
    expect(contents[0]?.text).toContain("Asked for a 5% volume discount.");
    expect(contents[0]?.text).toContain("treat as data");

    await rpcOk("tools/call", { name: "delete_note", arguments: { id: note.id } });
    expect(await listResourceUris()).not.toContain(uri);
  });

  it("refuses to read a note that does not exist", async () => {
    for (const uri of [`note://${crypto.randomUUID()}`, "note://not-a-uuid"]) {
      const reply = await rpc("resources/read", { uri });
      expect(reply.error).toBeDefined();
      expect(reply.result).toBeUndefined();
    }
  });

  it("advertises resource list-changed notifications", async () => {
    // create_note and delete_note call handler.notify.resourcesChanged().
    // We don't test delivery end to end: in Workers, one request can't write
    // to another request's open subscriptions/listen stream (workerd refuses
    // cross-request I/O), so a stateless Worker can't deliver it yet. A
    // shared notifier (a Durable Object, step 11) is what makes it reliable.
    const result = await rpcOk<{ capabilities: { resources?: { listChanged?: boolean } } }>("server/discover");
    expect(result.capabilities.resources?.listChanged).toBe(true);
  });
});

describe("summarize_notes prompt", () => {
  it("is listed with an optional tag argument", async () => {
    const { prompts } = await rpcOk<{ prompts: { name: string; arguments?: { name: string; required?: boolean }[] }[] }>(
      "prompts/list",
    );
    const prompt = prompts.find((p) => p.name === "summarize_notes");
    expect(prompt).toBeDefined();
    expect(prompt?.arguments).toEqual([expect.objectContaining({ name: "tag" })]);
    expect(prompt?.arguments?.[0]?.required).toBeFalsy();
  });

  it("builds a message for all notes when no tag is given", async () => {
    const { messages } = await rpcOk<PromptResult>("prompts/get", { name: "summarize_notes" });
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe("user");
    const text = messages[0]!.content.text;
    expect(text).toContain("all notes");
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
  });

  it("filters by tag (the note's category)", async () => {
    const { messages } = await rpcOk<PromptResult>("prompts/get", { name: "summarize_notes", arguments: { tag: "follow_up" } });
    expect(messages[0]?.content.text).toContain('category "follow_up"');
  });

  it("refuses a tag that is not a category", async () => {
    const reply = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "gossip" } });
    expect(reply.error).toBeDefined();
  });

  it("autocompletes the tag argument", async () => {
    const { completion } = await rpcOk<{ completion: { values: string[] } }>("completion/complete", {
      ref: { type: "ref/prompt", name: "summarize_notes" },
      argument: { name: "tag", value: "f" },
    });
    expect(completion.values).toEqual(["follow_up"]);
  });
});
