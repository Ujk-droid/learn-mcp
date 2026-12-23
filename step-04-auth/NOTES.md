**Live MCP URL:** https://learn-mcp-step-04.uzma-mcp.workers.dev/mcp

# Step 04 notes: auth with Better Auth and D1

**Defence video:** https://youtu.be/Au2zVRVakyg

# Step 04 notes: auth with Better Auth and D1

**Defence video:** _(add the link here)_

## What's in this step

- **Sign-in (OAuth 2.1):** Better Auth 1.7.29 turns the Worker into its own authorization server, with its data in Cloudflare D1 (`learn-mcp-step-04-auth`, auth data only). The `mcp()` plugin handles authorize, token, consent and the discovery documents, and the `jwt()` plugin signs access tokens and publishes the public keys. Users sign in with email and password on our own `/sign-in` page, then approve the app on `/consent`, which shows the app, the signed-in email, the company and where the browser goes next.
- **Discovery:** `/.well-known/oauth-protected-resource/mcp` (RFC 9728) and `/.well-known/oauth-authorization-server/api/auth` (RFC 8414). A request to `/mcp` with no token, or a bad one, gets a `401` whose `WWW-Authenticate` header points at the first document.
- **Client registration:**
  - **Client ID Metadata Documents (CIMD)** come first: the client's id is an https URL describing it. On Workers this uses a custom fetch (`src/auth/cimd-fetch.ts`) that allows HTTPS only and public hosts only, and never follows redirects.
  - **Dynamic Client Registration (DCR)** stays on only as the fallback the spec still allows.
- **Protected `/mcp`:**
  - **Token checks:** `requireMcpAuth` checks the token's signature, issuer, audience (this server's `/mcp` URL), expiry and `azp`.
  - **Identity:** `src/identity.ts` reads the user (`sub`) and company (`org_id`) from the verified token, and looks up the user's **current** role in D1 on every request. Removing or demoting someone takes effect on their next call, even though their token is still valid.
  - **Where it goes:** the identity reaches tools through the SDK's `authInfo`. No tool takes a user or company id as input.
- **Companies and roles:**
  - The organization plugin provides two roles, `admin` and `member`.
  - Every user gets a personal company on first sign-in and is its admin. The company is created in the `session.create.before` hook, so even the first token carries it.
  - Users can't create more companies through the API.
- **Per-user notes:** every KV key is `org:<orgId>:user:<userId>:note:<noteId>`, and listing reads only that prefix. Resource lists are returned with `cacheScope: "private"`.
- **Admin-only tool:** `list_company_members` lists the caller's company (up to 100 members, with a `truncated` flag). A member gets a clear "Forbidden: only company admins…" tool error.

## Which registration Claude and ChatGPT used

Checked in the remote D1 after connecting both (`SELECT clientId, clientDiscoveryId FROM oauthClient`):

| Client | `clientId` | Method |
| --- | --- | --- |
| claude.ai (and Claude Desktop) | `https://claude.ai/oauth/mcp-oauth-client-metadata` | CIMD |
| ChatGPT | `https://chatgpt.com/oauth/client.json` | CIMD |

Both clients used CIMD, so neither needed DCR. The DCR fallback stays on for clients that don't support CIMD yet, such as some older ones. The MCP Inspector and the tests also use it.

## Security review (README instruction 8)

The review covered token validation, redirect URIs, secret handling and CORS. Each item below is pinned by a test in `test/security.test.ts`.

**Fixed:**

1. **Preview URLs were on** (Wrangler warned at deploy). Every upload also got its own public `<version>-learn-mcp-step-04…workers.dev` URL. Each one runs that version's code against the same production D1, KV and secret, and accepts the same tokens, so an old version with a bug would stay reachable after a fix. `wrangler.jsonc` now sets `"preview_urls": false`, and `"workers_dev": true` explicitly, because the live URL is on workers.dev.
2. **The secret wasn't checked for strength.** Better Auth refuses a missing secret, but only warns about a short one. Its check for the built-in default secret also depends on detecting production, which it can't do reliably on Workers. `src/auth/secret.ts` now refuses to start the Worker unless `BETTER_AUTH_SECRET` is at least 32 characters and isn't a known placeholder. The error never includes the value.
3. **The consent page trusted the app's name.** Anyone can register a DCR client called "Claude". The page now does three things:
   - It says where the app's identity comes from: a website (CIMD), or "registered itself, so its name hasn't been checked" (DCR).
   - It shows where the browser goes after Allow or Deny.
   - It reads only parameters Better Auth signed, and refuses a signed link with anything added to it.
4. **A 401 had no sign-in challenge.** This was the 401 for a valid token missing a company or user. It now carries the same `WWW-Authenticate` header as the other 401s, so the client sends the user through sign-in again.

**Checked and already safe (with a test):**

- **Token validation:** signature, issuer, audience, expiry and `azp` are checked by `requireMcpAuth`. A token minted for another audience gets `401`. Tokens can't be minted over HTTP: `signJWT` is server-only, and Better Auth's core `/token` endpoint is disabled.
- **Redirect URIs:**
  - **DCR:** Better Auth only registers https redirect URIs, or loopback http for desktop apps. It refuses `javascript:`, fragments, and `skip_consent`.
  - **Authorize:** the redirect URI must match a registered one exactly, so a code never goes anywhere else.
  - **CIMD:** documents must list valid redirect URIs.
  - **Registration spam:** DCR registration is rate-limited per IP, which the tests ran into.
- **Cross-site requests:**
  - **Sign-in and consent:** a POST from another website's origin gets `403`, and no cookie is set.
  - **`/mcp`:** the MCP handler refuses requests whose `Origin` is another website (`403`), even with a valid token.
  - **CORS:** the `Access-Control-Allow-Origin: *` header on `/mcp` is acceptable. `/mcp` authenticates only by a bearer header, never a cookie, so a browser has no ambient credential to send.
- **Pages:** a strict CSP with a nonce, `frame-ancestors 'none'` (against clickjacking), `no-referrer`, `no-store` and `nosniff`, and every value escaped.

**Accepted for this step (revisit later):**

- **Unverified email addresses.** There's no email sender yet, so addresses aren't proven. Nothing grants access by email today, but SSO or invitations must not link accounts by email until addresses are verified.
- **Token lifetime after a removal.** Access tokens live 1 hour and refresh tokens 30 days. A removed member is refused on their next call, because the role check runs on every request, but a disabled client's existing access token works until it expires.
- **CIMD fetches can't pin DNS on Workers.** I accepted this when we set up CIMD. The reasoning is in `src/auth/cimd-fetch.ts`.

## Tests

63 tests run in the Workers runtime (`npm test`). Each one goes through the real sign-in flow: DCR, PKCE, sign-in, consent, then the token. No token is faked.

| File | Tests | What it proves |
| --- | --- | --- |
| `auth-setup.test.ts` | 6 | Discovery documents (with CIMD, DCR and PKCE advertised); core `/token` disabled; personal company created with the user as admin and active in the first session; users can't create companies |
| `mcp-auth.test.ts` | 8 | `401` with discovery info (no token, fake token, wrong audience); a signed-in user gets in with `org_id`; a removed member gets `403` on the next call; safe headers on the pages; consent needs a signed request and escapes the app's name |
| `tenant-isolation.test.ts` | 14 | Another company's user, and another user in the **same** company, can't get, list, read as a resource or delete someone's note; the owner's note is untouched; KV key prefix; private cache scope; `list_company_members` shows only the admin's company, refuses a member, and applies a demotion on the next call with the same token |
| `security.test.ts` | 15 | The security review above: secret strength, no HTTP token minting, the challenge on the missing-claims 401, DCR redirect rules, no code to unregistered redirects, sign-in, consent and `/mcp` refused from another origin, consent warnings and tamper check |
| `notes.test.ts` | 9 | The notes tools (create, get, list, delete, paging, schema errors, 20 concurrent creates, older clients, 404s) |
| `resources-and-prompts.test.ts` | 9 | `note://{id}` resources and the `summarize_notes` prompt |
| `notify.test.ts` | 2 | The list-changed notifier never fails a tool |

## How to run, test and deploy

Run these from inside `step-04-auth/`:

```bash
npm install
npm run db:migrate:local   # apply the auth tables to the local D1
npm run dev                # local Worker at http://localhost:8787/mcp
npm run typecheck          # wrangler types + tsc
npm test                   # vitest in the Workers runtime
npm run deploy             # wrangler deploy, as the Worker learn-mcp-step-04
```

Local secrets go in `.dev.vars` (copy `.dev.vars.example`, then put in a value from `openssl rand -base64 32`). The production secret was set with `wrangler secret put` and is never in a file. To check sign-in by hand, run `npx @modelcontextprotocol/inspector`, connect to the local or live `/mcp` URL, and follow the OAuth flow.

## In my own words

**OAuth sign-in:** When the user doesn't have a card (token), a 401 error comes. The user fills in the sign-in form and submits it, and gets a card with a stamp (signature). After getting the card, the server checks the stamp.

**Company (`orgId`):** The `orgId` comes from the token's stamp (signature), so no one else can write it, because there is no input for it. If it were an input, data could leak. D1 tells us the current situation.

**Role from D1:** Because D1 provides the current list. If an employee left the job a day ago, this is the list that will tell us the employee is no longer a manager.

**A change I made (CIMD):** Claude told me CIMD on Workers has a weakness. CIMD checks the app's identity. I understood it and accepted it, because our system has no safe (vault) where something could be hidden or kept; there is no hidden system. Then I checked D1 and it showed both Claude and ChatGPT used CIMD.
