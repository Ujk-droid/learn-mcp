# OBSERVABILITY.md

Stockroom Inventory uses Workers Logs and traces on the Worker `learn-mcp-step-21`. Observability is enabled in `wrangler.jsonc` with invocation logs, traces and a head sampling rate of 1 while testing; lower the rate for real traffic. Logs and traces are kept for seven days.

## What is recorded
`src/observability/trace.ts` writes one JSON object per tool call:

```
event=tool_call tool=<name> org_id=<id> user_id=<id> request_id=<id> duration_ms=<ms> outcome=<ok|refused|error|needs_confirmation> [error_type=<class>]
```

`error_type` is an error's class name, never its message. Logs never carry tool arguments or results, SQL text, connection strings, tokens, emails or product names. The audit log in Neon holds the durable record: company, user, tool, outcome, duration and request id; it is written after the response with `waitUntil`.

Custom spans are `tool <name>` (from `guardTools`), `db.transaction` (from `forTenant`) and `db.billing_lookup` (from the billing gate). Cloudflare also traces fetches, KV, D1 and Durable Object calls automatically. There are no queue or Workflow spans in this build.

## Where to look
- Cloudflare dashboard: **Workers & Pages → learn-mcp-step-21 → Observability** for logs and traces.
- Live tail from a terminal: `npx wrangler tail learn-mcp-step-21 --format json`. Logs are indexed fields, so a filter such as `event = "tool_call" AND outcome = "error"` is a field query, not a text search.
- `npm run check:queries`, `npm test` and `npm run check:architecture` are the local checks; they do not call the live Worker.

## Symptom to signal
| Symptom | Signal to look for |
| --- | --- |
| A tool returned an opaque error | `outcome=error`, `error_type=<class>`, and the span that failed. |
| A tool was refused | `outcome=refused`: wrong scope, wrong role, or the company's plan/limit. |
| A destructive tool did nothing | `outcome=needs_confirmation`: the elicitation or two-call confirmation was not completed. |
| A call is slow | `duration_ms` on the `tool <name>` span, then the `db.transaction` or `db.billing_lookup` span inside it. |
| One company may see another's data | Stop and use `tests/tenancy/cross-tenant.test.ts`; `org_id` on the log line identifies the caller, not a leak. |
| Sign-in fails | Better Auth routes under `/api/auth/`; check `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` are set, without logging their values. |

## Rules
- Add a log or span only through `src/observability/trace.ts`.
- Never log an argument, a result, a secret, a connection string, SQL text, an email or a name.
- Lower `head_sampling_rate` when traffic grows; the current value of 1 is for testing.
