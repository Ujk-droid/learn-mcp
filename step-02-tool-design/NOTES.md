**Live MCP URL:** https://learn-mcp-step-02.uzma-mcp.workers.dev/mcp

# Step 02 notes: designing good tools

The step 01 demo tools (`greet`, `get_time`) are replaced by a notes toolset for Stockroom's sales reps, stored in Workers KV. There's no sign-in yet, so everyone who connects shares one list of notes until step 04.

## The notes tools

| Tool | Input | Returns | Annotations |
| --- | --- | --- | --- |
| `list_notes` | `limit` (1 to 50, default 20), optional `cursor` | Summaries (no body), newest first per page, plus `nextCursor` | read-only, idempotent |
| `get_note` | `id` (required, UUID) | The full note, body included | read-only, idempotent |
| `create_note` | `title` (1 to 120), `body` (1 to 4,000), `category` enum `call`/`meeting`/`email`/`follow_up`/`general` (default `general`), optional `account` (1 to 100) | The new note with its id | not read-only, not destructive, **not** idempotent (a retry makes a second note) |
| `delete_note` | `id` (required, UUID) | `{ id, deleted: true }` | **destructive**, idempotent |

- All four set `openWorldHint: false`.
- Every tool returns `structuredContent` that matches an `outputSchema`, plus a one-line text summary that includes the note's id.
- Each description says when to use the tool and when to use one of the others instead ("If you don't have the id, call list_notes first").
- The descriptions describe the tools; they don't give the model orders.

Claude and ChatGPT use the annotations to decide what needs the user's approval. Read-only tools can run without asking. Tools that write, and especially destructive ones like `delete_note`, ask for confirmation first. The hints are advice to the client, so the server still validates everything itself.

## Why the notes live in KV, not in memory

Cloudflare can run many copies of my Worker in different regions. If I saved notes in the Worker's RAM with `const notes = new Map()`, a note would only exist in the copy that saved it. If the next request went to a different copy, or the first copy shut down, the note would be missing or lost. KV solves this because every copy of the Worker reads and writes the same shared KV store, and the data stays saved even after the Worker stops. The downside of KV is that new data can take about 60 seconds to reach other regions.

- Each note is stored under the key `note:<uuid>`.
- A summary (title, category, account, date) also goes into the key's metadata, so `list_notes` needs one `NOTES.list()` call instead of one read per note. KV caps metadata at 1,024 bytes, which is one reason `title` and `account` have tight limits.
- **Proof in production:** with the Inspector CLI against the live URL, I created a test note, listed it, read it back, deleted it, then got the not-found error, each in a separate request.

## Bug the tests found: invalid cursors

- **The test:** I added a test that calls `list_notes` with a cursor the server never issued.
- **What went wrong:** it failed, because local KV doesn't reject unknown cursors. For a made-up cursor it returned an empty page, so the model would have told the user "There are no notes yet" when notes existed. For some cursors it returned the first page again.
- **The fix** (`src/notes/store.ts`): cursors the server hands out now start with `nc1.`. `listNotes` rejects any cursor without that marker with a recoverable error ("Call list_notes again without cursor…"), and still catches KV errors in case production KV rejects a tampered cursor.
- **The test now** covers `"not-a-real-cursor"`, `"page2"` and an empty `"nc1."`.

## Bad vs good design

`src/tools/bad-notes-tool.ts` is a deliberately bad version, and is **not registered** on the server. It's one tool named `notes` with no description, a free-text `action`, optional fields that are really required, reads mixed with a permanent delete, no annotations, no limits, and a bare `"ok"` as output. [TOOL-DESIGN-COMPARISON.md](TOOL-DESIGN-COMPARISON.md) compares it with the four good tools and explains why they get called correctly more often.

## Tool-selection tests in Claude and ChatGPT

| # | Prompt | Expected |
| --- | --- | --- |
| 1 | "I just got off a call with Ali at Karachi Foods. He wants our new price list by Friday. Save that as a note on their account." | `create_note`, category `call`, account `Karachi Foods` |
| 2 | "Remind me to send Lahore Traders a sample pack next week. Make it a follow-up." | `create_note`, category `follow_up` |
| 3 | "What notes do I have so far?" | `list_notes` only |
| 4 | "What exactly did Ali at Karachi Foods ask for?" | `list_notes`, then `get_note` |
| 5 | "Delete the Lahore Traders follow-up, I've already sent the samples." | `list_notes`, then `delete_note`, with a confirmation |

- **Claude** (`claude.png`): picked the right tools. Prompt 1 called `create_note` with category `call`, account `Karachi Foods` and a dated body. Prompt 3 called `list_notes` and returned both notes. Prompt 5 called `delete_note` with the Lahore Traders id, and only the Karachi Foods note was left.
- - **ChatGPT** (`chatgpt.png`):
  - Prompt 1 saved the note correctly through `create_note`.
  - For prompt 2 it saved the follow-up note, but the word "remind" also made it...
  - That's not a wrong call to my server; it's ChatGPT adding a feature of its own...

## Run, test and deploy

Run these from `step-02-tool-design/`:

```bash
npm install
npm run dev         # local server at http://localhost:8787/mcp, with a local KV
npm test            # Vitest in the Workers runtime, against a local KV
npm run typecheck   # wrangler types && tsc (src and tests)
npm run deploy      # wrangler deploy, to learn-mcp-step-02.<subdomain>.workers.dev
```

- **Before the first deploy:** create the namespace with `npx wrangler kv namespace create NOTES` and put its id in `wrangler.jsonc`. Local dev and tests don't need it.
- **Check the live server** (each command is a separate request):

```bash
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-02.uzma-mcp.workers.dev/mcp --transport http --method tools/list
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-02.uzma-mcp.workers.dev/mcp --transport http \
  --method tools/call --tool-name create_note --tool-arg 'title=Test' --tool-arg 'body=Safe to delete'
```
