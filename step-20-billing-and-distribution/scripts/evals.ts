/**
 * npm run evals: does the model pick the right tool for what a sales manager
 * or staff member actually types? Two parts, both against a DEPLOYED server
 * (your staging Worker), never against production data you care about.
 *
 *   1. CHOICE ONLY (all 30 prompts in evals/prompts.json). Reads the tool
 *      definitions from the server's tools/list, sends each prompt to the
 *      Claude API with those definitions, and records which tool and
 *      arguments the model chooses. Nothing runs: the tool calls are only
 *      read. This catches unclear names, descriptions and schemas.
 *
 *   2. CONNECTOR RUN (a few read-only prompts). Attaches the server through
 *      the Claude API's MCP connector, which REALLY calls the tools (with
 *      your token) and returns their results to the model. Only read-only
 *      tools are allowed (allowlist below), so this run can't write or delete
 *      anything. The connector shows no widgets: check those in the manual pass.
 *
 * Writes evals/results.md (the table) and evals/results/<time>.json (the raw
 * record), and prints the measured cost of the run.
 *
 * Needs (never printed):
 *   - Claude API credentials: `ant auth login` (a Claude Console account), or
 *     ANTHROPIC_API_KEY in .dev.vars;
 *   - EVAL_SERVER_URL: the /mcp URL (default: this step's workers.dev URL);
 *   - EVAL_MCP_TOKEN: an access token for that server, from the MCP
 *     Inspector after you sign in (HANDOFF.md says how). Short-lived.
 *
 * Flags: --choice-only, --connector-only, --limit <n> (first n prompts),
 *        --connector-limit <n> (default 6),
 *        --prompts <file> (step 19: e.g. evals/dashboard-prompts.json; its
 *        table goes to evals/dashboard-results.md),
 *        --min-pass-rate <0..1> (step 18: the release gate. Exits 1, after
 *        writing the results, if the share of prompts where the model chose
 *        the right tool falls below this. CI runs it against staging before
 *        the production approval.)
 *
 * Cost: about 31 to 37 Claude Opus 5.5 requests at medium effort, a few
 * thousand input tokens each (the tool list), so cents rather than dollars.
 * The script prints the exact figure from the API's usage numbers.
 */
import Anthropic from "@anthropic-ai/sdk";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MODEL = "claude-opus-5-5";
// $ per million tokens for claude-opus-5-5 (input, output). Update if pricing changes.
const PRICE = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
const PROTOCOL_VERSION = "2026-07-28";

type Prompt = {
  id: string;
  role: "manager" | "staff";
  prompt: string;
  tool: string;
  args: Record<string, unknown>;
  widget: string | null;
  readOnly: boolean;
};
type McpTool = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
  _meta?: { ui?: { resourceUri?: string } };
};

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
const numberArg = (name: string, fallback: number) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? Number(argv[i + 1]) : fallback;
};

const PROMPTS_FILE = argv.includes("--prompts") ? argv[argv.indexOf("--prompts") + 1]! : join("evals", "prompts.json");
const RESULTS_NAME = PROMPTS_FILE.endsWith("dashboard-prompts.json") ? "dashboard-results" : "results";
const SERVER = process.env.EVAL_SERVER_URL ?? "https://learn-mcp-step-20.uzma-mcp.workers.dev/mcp";
const TOKEN = process.env.EVAL_MCP_TOKEN;
if (!TOKEN) {
  console.error("Set EVAL_MCP_TOKEN to an access token for the server (see HANDOFF.md). It is never printed.");
  process.exit(1);
}

const SYSTEM = (role: Prompt["role"]) =>
  `You are Stockroom's sales assistant, talking to a ${role === "manager" ? "sales manager (a company admin)" : "staff member (a company member)"} ` +
  "of a small distributor. Use the tools to answer or act. Pick the single most fitting tool for the request.";

/** tools/list over MCP, with the same headers a real client sends (stateless: version and capabilities on every request). */
async function listTools(): Promise<McpTool[]> {
  const tools: McpTool[] = [];
  let cursor: string | undefined;
  do {
    const response = await fetch(SERVER, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": "tools/list",
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          ...(cursor ? { cursor } : {}),
          _meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": {} },
        },
      }),
    });
    if (!response.ok) throw new Error(`tools/list failed with HTTP ${response.status}. Is EVAL_MCP_TOKEN current (it expires) and for this server?`);
    const text = await response.text();
    // The server may answer as JSON or as one SSE event.
    const json = JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5)) as {
      result?: { tools: McpTool[]; nextCursor?: string };
      error?: { message: string };
    };
    if (!json.result) throw new Error(`tools/list error: ${json.error?.message ?? "no result"}`);
    tools.push(...json.result.tools);
    cursor = json.result.nextCursor;
  } while (cursor);
  return tools;
}

/** An MCP tool as a Claude API tool definition. */
function asClaudeTool(tool: McpTool): Anthropic.Beta.BetaTool {
  const { $schema: _ignored, ...schema } = tool.inputSchema as { $schema?: string } & Record<string, unknown>;
  return { name: tool.name, description: tool.description ?? "", input_schema: { type: "object", ...schema } };
}

/** Expected arguments are a subset: strings match case-insensitively by containment, anything else exactly. */
function argsMatch(expected: Record<string, unknown>, actual: Record<string, unknown> | undefined): boolean {
  return Object.entries(expected).every(([key, want]) => {
    const got = actual?.[key];
    if (typeof want === "string") return typeof got === "string" && got.toLowerCase().includes(want.toLowerCase());
    return JSON.stringify(got) === JSON.stringify(want);
  });
}

const usageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 };
function addUsage(usage: Anthropic.Beta.BetaUsage) {
  usageTotals.input += usage.input_tokens;
  usageTotals.output += usage.output_tokens;
  usageTotals.cacheRead += usage.cache_read_input_tokens ?? 0;
  usageTotals.cacheWrite += usage.cache_creation_input_tokens ?? 0;
  usageTotals.requests += 1;
}
const costUsd = () =>
  (usageTotals.input * PRICE.input + usageTotals.output * PRICE.output + usageTotals.cacheRead * PRICE.cacheRead + usageTotals.cacheWrite * PRICE.cacheWrite) /
  1_000_000;

const client = new Anthropic(); // ANTHROPIC_API_KEY, or the `ant auth login` profile
// Server-side refusal fallback (the API's default routing), so a rare decline doesn't fail a row; the served model is recorded.
const FALLBACK: { betas: Anthropic.Beta.AnthropicBeta[]; fallbacks: "default" } = { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" };

type ChoiceRow = { id: string; prompt: string; expected: string; chosen: string; toolOk: boolean; argsOk: boolean; widgetOk: boolean; servedBy: string; note: string };

async function choiceEval(prompts: Prompt[], tools: McpTool[]): Promise<ChoiceRow[]> {
  const definitions = tools.map(asClaudeTool);
  // Cache the tool list (the same prefix for every prompt).
  definitions[definitions.length - 1] = { ...definitions[definitions.length - 1]!, cache_control: { type: "ephemeral" } };
  const widgetOf = new Map(tools.map((t) => [t.name, t._meta?.ui?.resourceUri ?? null]));
  const rows: ChoiceRow[] = [];
  for (const p of prompts) {
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 4000,
      output_config: { effort: "medium" },
      ...FALLBACK,
      system: SYSTEM(p.role),
      tools: definitions,
      tool_choice: { type: "auto" },
      messages: [{ role: "user", content: p.prompt }],
    });
    addUsage(response.usage);
    const call = response.content.find((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    const chosen = call?.name ?? "(no tool)";
    const toolOk = chosen === p.tool;
    rows.push({
      id: p.id,
      prompt: p.prompt,
      expected: p.tool,
      chosen,
      toolOk,
      argsOk: toolOk && argsMatch(p.args, call?.input as Record<string, unknown> | undefined),
      widgetOk: p.widget === null || widgetOf.get(chosen) === p.widget,
      servedBy: response.model,
      note: response.stop_reason === "refusal" ? "refused" : call ? JSON.stringify(call.input).slice(0, 80) : "answered in text",
    });
    process.stdout.write(toolOk ? "." : "x");
  }
  process.stdout.write("\n");
  return rows;
}

type ConnectorRow = { id: string; prompt: string; expected: string; called: string; toolOk: boolean; resultOk: boolean };

async function connectorRun(prompts: Prompt[], tools: McpTool[]): Promise<ConnectorRow[]> {
  // Allowlist: every tool off by default, then only the read-only ones on.
  const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);
  const rows: ConnectorRow[] = [];
  for (const p of prompts) {
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 8000,
      output_config: { effort: "medium" },
      betas: ["mcp-client-2025-11-20", ...FALLBACK.betas],
      fallbacks: FALLBACK.fallbacks,
      system: SYSTEM(p.role),
      mcp_servers: [{ type: "url", url: SERVER, name: "stockroom", authorization_token: TOKEN }],
      tools: [
        {
          type: "mcp_toolset",
          mcp_server_name: "stockroom",
          default_config: { enabled: false },
          configs: Object.fromEntries(readOnly.map((name) => [name, { enabled: true }])),
        },
      ],
      messages: [{ role: "user", content: p.prompt }],
    });
    addUsage(response.usage);
    const uses = response.content.filter((b): b is Anthropic.Beta.BetaMCPToolUseBlock => b.type === "mcp_tool_use");
    const results = response.content.filter((b): b is Anthropic.Beta.BetaMCPToolResultBlock => b.type === "mcp_tool_result");
    rows.push({
      id: p.id,
      prompt: p.prompt,
      expected: p.tool,
      called: uses.map((u) => u.name).join(", ") || "(none)",
      toolOk: uses.some((u) => u.name === p.tool),
      resultOk: results.length > 0 && results.every((r) => !r.is_error),
    });
    process.stdout.write(rows.at(-1)!.toolOk ? "." : "x");
  }
  process.stdout.write("\n");
  return rows;
}

const yes = (b: boolean) => (b ? "✅" : "❌");
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 70);

async function main() {
  // Step 19: --prompts <file> runs another set (evals/dashboard-prompts.json); results go to its own table.
  const all = JSON.parse(readFileSync(PROMPTS_FILE, "utf8")) as Prompt[];
  const prompts = all.slice(0, numberArg("--limit", all.length));
  const tools = await listTools();
  console.log(`Server: ${SERVER} (${tools.length} tools). Model: ${MODEL}.`);

  const choice = flag("--connector-only") ? [] : await choiceEval(prompts, tools);
  const connectorPrompts = prompts.filter((p) => p.readOnly && !/[0-9a-f]{8}-[0-9a-f]{4}-/.test(p.prompt)).slice(0, numberArg("--connector-limit", 6));
  const connector = flag("--choice-only") ? [] : await connectorRun(connectorPrompts, tools);

  const at = new Date().toISOString();
  const lines = [
    "# Eval results",
    "",
    `Run ${at} against \`${SERVER}\` with \`${MODEL}\` (medium effort). ${usageTotals.requests} requests, about $${costUsd().toFixed(2)}.`,
    "",
  ];
  if (choice.length > 0) {
    const score = (k: "toolOk" | "argsOk" | "widgetOk") => `${choice.filter((r) => r[k]).length}/${choice.length}`;
    lines.push(
      "## 1. Choice only (nothing runs)",
      "",
      `Right tool **${score("toolOk")}**, right arguments ${score("argsOk")}, right widget ${score("widgetOk")}.`,
      "",
      "| # | Prompt | Expected | Chosen | Tool | Args | Widget | Note |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      ...choice.map((r) => `| ${r.id} | ${cell(r.prompt)} | \`${r.expected}\` | \`${r.chosen}\` | ${yes(r.toolOk)} | ${yes(r.argsOk)} | ${yes(r.widgetOk)} | ${cell(r.note)} |`),
      "",
    );
  }
  if (connector.length > 0) {
    lines.push(
      "## 2. Connector run (read-only tools really called)",
      "",
      `Right tool called **${connector.filter((r) => r.toolOk).length}/${connector.length}**, results without error ${connector.filter((r) => r.resultOk).length}/${connector.length}. The connector returns no widgets: check those in the manual pass.`,
      "",
      "| # | Prompt | Expected | Called | Tool | Result |",
      "| --- | --- | --- | --- | --- | --- |",
      ...connector.map((r) => `| ${r.id} | ${cell(r.prompt)} | \`${r.expected}\` | ${cell(r.called)} | ${yes(r.toolOk)} | ${yes(r.resultOk)} |`),
      "",
    );
  }
  writeFileSync(join("evals", `${RESULTS_NAME}.md`), lines.join("\n"));
  mkdirSync(join("evals", "results"), { recursive: true });
  writeFileSync(join("evals", "results", `${at.replace(/[:.]/g, "-")}.json`), JSON.stringify({ at, server: SERVER, model: MODEL, usage: usageTotals, choice, connector }, null, 2));
  console.log(`Wrote evals/${RESULTS_NAME}.md. ${usageTotals.requests} requests, about $${costUsd().toFixed(2)}.`);

  // Step 18: the release gate. Judged on the right TOOL only: arguments and
  // widgets are reported above but vary more between runs.
  const minPassRate = numberArg("--min-pass-rate", Number.NaN);
  if (!Number.isNaN(minPassRate)) {
    if (choice.length === 0) {
      console.error("--min-pass-rate needs the choice-only part: don't combine it with --connector-only.");
      process.exit(1);
    }
    const rate = choice.filter((r) => r.toolOk).length / choice.length;
    const shown = `${(rate * 100).toFixed(0)}% right tool (gate ${(minPassRate * 100).toFixed(0)}%)`;
    if (rate < minPassRate) {
      console.error(`Release gate FAILED: ${shown}. See evals/results.md.`);
      process.exit(1);
    }
    console.log(`Release gate passed: ${shown}.`);
  }
}

main().catch((error: unknown) => {
  // The SDK's typed errors, most specific first; never the request body (it has the token).
  if (error instanceof Anthropic.AuthenticationError) console.error("Claude API sign-in failed: run `ant auth login`, or set ANTHROPIC_API_KEY in .dev.vars.");
  else if (error instanceof Anthropic.RateLimitError) console.error("Rate limited by the Claude API: wait a minute and run again (or use --limit).");
  else if (error instanceof Anthropic.APIError) console.error(`Claude API error ${error.status}: ${error.message}`);
  else console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
