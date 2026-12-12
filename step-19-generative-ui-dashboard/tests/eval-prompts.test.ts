import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import prompts from "../evals/prompts.json";
import { connect, mcpRequest, newUser, ORIGIN } from "./helpers";

/**
 * Step 17: the eval set stays true to the server. Free and offline (no
 * Claude API): every prompt's expected tool, argument names, read-only flag
 * and widget must match what tools/list says. A renamed tool or argument
 * fails here, in CI, before anyone pays for `npm run evals`.
 */

type Tool = {
  name: string;
  inputSchema: { properties?: Record<string, unknown> };
  annotations?: { readOnlyHint?: boolean };
  _meta?: { ui?: { resourceUri?: string } };
};

let tools: Map<string, Tool>;

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
  const token = await connect(newUser("Evals"));
  const reply = (await (await mcpRequest(token, "tools/list")).json()) as { result: { tools: Tool[] } };
  tools = new Map(reply.result.tools.map((t) => [t.name, t]));
});

describe("evals/prompts.json", () => {
  it("has 30 prompts with unique ids, from both a manager and staff", () => {
    expect(prompts).toHaveLength(30);
    expect(new Set(prompts.map((p) => p.id)).size).toBe(30);
    expect(new Set(prompts.map((p) => p.role))).toEqual(new Set(["manager", "staff"]));
  });

  it.each(prompts.map((p) => [p.id, p] as const))("%s expects a real tool, real arguments, the right read-only flag and widget", (_id, p) => {
    const tool = tools.get(p.tool);
    expect(tool, `no tool named ${p.tool}`).toBeDefined();
    for (const key of Object.keys(p.args)) expect(Object.keys(tool!.inputSchema.properties ?? {})).toContain(key);
    expect(tool!.annotations?.readOnlyHint === true).toBe(p.readOnly);
    if (p.widget !== null) expect(tool!._meta?.ui?.resourceUri).toBe(p.widget);
  });

  it("covers most of the tool set", () => {
    const covered = new Set(prompts.map((p) => p.tool));
    expect(covered.size).toBeGreaterThanOrEqual(Math.min(25, tools.size - 3));
  });
});
