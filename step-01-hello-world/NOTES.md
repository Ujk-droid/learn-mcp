**Live MCP URL:** https://learn-mcp-step-01.uzma-mcp.workers.dev/mcp

# Step 01 notes: a minimal remote MCP server on Cloudflare

A stateless MCP server on Cloudflare Workers, serving Streamable HTTP at `/mcp` with no auth. It has two read-only tools:

- `greet` takes a required `name` and returns a friendly greeting.
- `get_time` takes an optional IANA `timezone` (UTC by default) and returns the current time. An unknown zone returns a clear, recoverable error.

## How it is built

- `src/index.ts` creates the handler once, at module level, with `createMcpHandler(createServer)` from `agents/mcp/server`. The handler holds only configuration. Every path other than `/mcp` returns 404.
- `src/server.ts` is the factory. It builds a **new** `McpServer` (MCP SDK v2, `@modelcontextprotocol/server`) and registers the tools on every request.
- `src/tools/` has one file per tool, each with a Zod input and output schema and read-only annotations.
- Nothing about a request is kept in module scope.

## Run, test and deploy

Run these from `step-01-hello-world/`:

```bash
npm install
npm run dev         # local server at http://localhost:8787/mcp
npm test            # Vitest inside the Workers runtime (@cloudflare/vitest-plugin)
npm run typecheck   # wrangler types && tsc (src and tests)
npm run deploy      # wrangler deploy, to learn-mcp-step-01.<subdomain>.workers.dev
```

To inspect the local server in a browser, run `npx @modelcontextprotocol/inspector@2.17.0`. Choose **Streamable HTTP**, enter `http://localhost:8787/mcp` and click **Connect**. To check from the command line instead:

```bash
npx @modelcontextprotocol/inspector@2.17.0 --cli http://localhost:8787/mcp --transport http --method tools/list
npx @modelcontextprotocol/inspector@2.17.0 --cli http://localhost:8787/mcp --transport http --method tools/call --tool-name greet --tool-arg name=Ayesha
```

To deploy, log in with `npx wrangler login`. On WSL, if the browser redirect times out, set `CLOUDFLARE_API_TOKEN` to an API token made from the "Edit Cloudflare Workers" template instead. Never commit the token.

## Test results: 3/3 pass

`test/stateless.test.ts` sends requests through the Worker's real `fetch`:

1. **20 concurrent `greet` calls (2026-07-28 clients)**, each with a different name. Every reply has its own `id`, its own name and a greeting no other reply has.
2. **20 concurrent `greet` calls from older 2025-era clients**, with no `_meta` and an older protocol header, which the handler's default `legacy: "stateless"` mode serves.
3. **A 404** for any path other than `/mcp`.

A warm-up request runs first, because loading the `agents` and SDK modules for the first time can take more than 5 seconds.

## What breaks if the McpServer is shared at module level

I tried it: `createServer()` returned one shared instance, and I ran the tests.

| Requests | New server per request | One shared server |
| --- | --- | --- |
| 20 concurrent, 2026-07-28 | 20/20 correct | 20/20 correct |
| 20 concurrent, 2025-era | 20/20 correct | **3/20 correct, 17 × HTTP 500** |

- **Older clients fail.** The SDK serves a 2025-era request by connecting the server to a transport for that request. A shared server is still connected when the next request arrives, so the SDK refuses it ("The factory returned an instance that is still serving another request"). Under load the connector fails intermittently.
- **New-spec requests only pass by luck.** `greet` is a pure function, so there is nothing to mix up. But the SDK writes each request's protocol version, client identity and client capabilities onto the server object. From step 4 the signed-in user and the company will be there too. A shared server lets one request see another's, which would be a cross-user or cross-tenant leak. It also means deciding whether a client supports MCP Apps or elicitation from the wrong client's capabilities.
- **Module memory is the wrong place for state anyway.** It lives as long as the isolate, which serves many users, and another isolate never sees it. Anything that must last goes in KV, D1, Neon or a Durable Object.

## Verified in Claude and ChatGPT

I added the server as a custom connector with no sign-in in claude.ai, and as a custom MCP server (plugin, no authentication) in ChatGPT. Both called `greet` on the live URL.

**Claude:** `greet` called with `name: "Uzma"`, returning "Hello, Uzma! Welcome to Stockroom."

![greet called in Claude](claude.png)

**ChatGPT:** `greet` called through the `@Stockroom Sales Assistant` plugin ("Greeted Uzma").

![greet called in ChatGPT](chatgpt.png)
