# Where to look when something breaks (step 18)

The server writes one JSON log line per tool call and wraps its slow calls in named spans. Both go to **Workers Logs and traces** (`observability` in `wrangler.jsonc`), kept for 7 days. The code is in `src/observability/trace.ts`, and the guard (`src/security/guard.ts`) applies it to every tool.

## What gets recorded

**One log line per tool call** (`event = "tool_call"`):

| Field | What it holds |
| --- | --- |
| `tool` | The tool's name |
| `org_id`, `user_id` | The company and user, from the verified token |
| `request_id` | The same id the audit log and any background work carry |
| `duration_ms` | How long the call took |
| `outcome` | `ok`, `refused`, `needs_confirmation` or `error` |
| `error_type` | For `error` or `refused` only: the error's class name, never its message |

A log line **never** holds tool arguments, results, SQL, emails, names, secrets or connection strings. The `hardening` and `observability` tests and `npm run check:queries` check this.

**Custom spans** (Cloudflare traces fetches, D1, KV, queue and Durable Object calls by itself; these add our names):

| Span | Where | Attributes |
| --- | --- | --- |
| `tool <name>` | every tool call (the guard) | `mcp.tool`, `stockroom.org_id`, `stockroom.read_only` |
| `db.transaction` | `src/db/client.ts` | `db.binding` (shared or enterprise), `db.read_only` |
| `queue.send` | events and order imports | `queue.name`, `queue.messages` |
| `workflow.create`, `.status`, `.terminate`, `.send_event` | sales reports | `workflow.name`, `workflow.event` |

A failed span carries `error.type`.

## Where to find it

In the Cloudflare dashboard: **Workers & Pages → learn-mcp-step-18 → Observability**.

- **Logs:** filter on fields, for example `event = "tool_call"` and `outcome = "error"`, or `tool = "list_orders"`.
- **Traces:** open one request to see `tool <name>`, then its `db.transaction` or `queue.send` spans, with timings.
- **Metrics** (the Worker's **Metrics** tab): requests, errors, CPU time and duration.

From a terminal, `npx wrangler tail learn-mcp-step-18 --format json` shows live log lines (read only, nothing changes).

## When something breaks

| Symptom | Look at | Likely cause |
| --- | --- | --- |
| A tool returns an error | Logs: `tool = "<name>"`, `outcome = "error"`, then `error_type` | `error_type` names the class; open the trace with the same `request_id` |
| A tool is slow | Traces: the `tool <name>` span and its children | A slow `db.transaction` points at Neon or Hyperdrive; many short ones point at a loop |
| A tool is refused | Logs: `outcome = "refused"` | A missing scope (`insufficient_scope`), a role check, or rate limiting |
| A destructive tool "does nothing" | Logs: `outcome = "needs_confirmation"` | The user hasn't confirmed yet; that's correct behaviour |
| An import or event never arrives | Traces: `queue.send`, then the consumer's own invocation | The consumer is failing; after its retries the message goes to the dead-letter queue, whose consumer logs it |
| A report is stuck | Traces: `workflow.status`; then the Workflow's own page in the dashboard | Waiting for an approval event (`step.waitForEvent`) or a failed step |
| Someone sees the wrong company's data | **Stop.** Audit log in Neon (`audit_log`) by `request_id`, and the cross-tenant tests | Treat it as a security incident, see `SECURITY.md` |
| Everyone is signed out | Logs: errors from the auth routes | `BETTER_AUTH_SECRET` changed (it's shared by steps 14 to 20) |

## What it can't tell you

Logs and traces show what happened and how long it took, never the data. To see the data a call used, reproduce it with the same user in a client, or query Neon as the owner on the dev branch.
