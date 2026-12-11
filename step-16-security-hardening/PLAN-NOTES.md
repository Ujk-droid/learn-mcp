# Step 16 plan notes: security hardening

The threat model, each risk, its fix and its test are in `SECURITY.md`. This file is what changed and why.

## Changes

1. **Confirmations for destructive tools** (`src/security/confirm.ts`). The SDK's `createRequestStateCodec` does the sealing.
   - **Elicitation:** the tool returns `input_required` with one form and a sealed `requestState`. `McpServer` is created with `requestState.verify`, so the SDK refuses a bad state with `-32602` before the tool runs.
   - **Two calls** (no elicitation): the first call returns `needs_confirmation` with a sealed `confirmation_token`. The second call must send it back, with `confirm_text` (what the user typed).
   - **What is bound:**
     - `bind` = company and user, from the verified token;
     - the payload = the tool name and a SHA-256 of its canonical arguments;
     - the expiry = 5 minutes.
   - **Tools and the word the user types:**
     - `remove_member`: the person's email;
     - `clear_draft`: CLEAR, bound to the draft's version;
     - `update_company_playbook`: REPLACE;
     - `add_policy_document`: the slug, only when it **replaces** a document;
     - `cancel_sales_report`: CANCEL (it's now marked destructive and rate-limited).
   - **The secret:** a new Wrangler secret, `REQUEST_STATE_SECRET`. If it's missing, destructive tools refuse (fail closed) and everything else works.
2. **Scopes per tool** (`src/security/guard.ts`, using the SDK's `requireScopes`):
   - `stockroom:read` for `readOnlyHint` tools, and `stockroom:write` for the rest;
   - both are added to the scopes the auth server offers;
   - a missing scope gets 403 with `insufficient_scope`;
   - `TOOL_SCOPES: "off"` in `wrangler.jsonc` is the escape hatch;
   - role checks are unchanged (they're in D1, on every request).
3. **Untrusted text:** every successful read-only result ends with a note to treat stored text as data, and carries `_meta["io.stockroom/untrusted-content"]: true`.
4. **Audit log** (migration `0017_audit_log.sql`, additive):
   - one row per tool call: company, user, tool, time, outcome, duration and request id, and never arguments;
   - append-only for the connector;
   - under row-level security;
   - written with `waitUntil` after the response.
5. **Guarding at registration:** the scope, untrusted-text and audit rules are applied in one place, by wrapping `server.registerTool` before any tool is registered. `registerAppTool` goes through it too.
6. **Earlier tests:** `callOk` and `callRefused` now confirm as the user would, so the step 1 to 15 tests of destructive tools keep testing what they tested. `confirmations.test.ts` tests the confirmation itself.

## Already in place from earlier steps (re-checked, see SECURITY.md)

- **Tokens:** audience, signature and removal (`mcp-auth.test.ts`); CSRF, redirect URIs and consent (`security.test.ts`).
- **Authority at run time:** removal and demotion mid-run, for imports, reports, tasks and events.
- **Input:** strict schemas, and caps on CSV, policies and events.
