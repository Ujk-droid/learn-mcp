import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connect, newUser, ORIGIN, rpc as rpcAs, rpcOk as rpcOkAs } from "./helpers";

// Every request is made as one signed-in user, with a real access token.
let token: string;
const rpc = <T>(method: string, params: Record<string, unknown> = {}) => rpcAs<T>(token, method, params);
const rpcOk = <T>(method: string, params: Record<string, unknown> = {}) => rpcOkAs<T>(token, method, params);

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
    await exports.default.fetch(`${ORIGIN}/`); // warm up module loading
    token = await connect(newUser("Resources"));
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
  beforeAll(async () => {
    token ??= await connect(newUser("Prompts"));
  }, 60_000);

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
