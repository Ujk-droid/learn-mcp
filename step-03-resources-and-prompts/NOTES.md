**Live MCP URL:** https://learn-mcp-step-03.uzma-mcp.workers.dev/mcp

# Step 03 notes: resources and prompts

## What's in this step

- **Tools (from step 02):** `list_notes`, `get_note`, `create_note`, `delete_note`, still stored in Workers KV.
- **Resources:** each note is a resource at `note://{id}` (resource template). `resources/list` shows the 100 newest notes, and `resources/read` returns a note as Markdown, with the body labelled as user data. Unknown or invalid ids get a "resource not found" error.
- **Prompt:** `summarize_notes`, with an optional `tag` (one of the note categories: `call`, `meeting`, `email`, `follow_up`, `general`), which autocompletes. It summarizes the last 7 days of notes by account, follow-ups first, using the notes tools or attached resources.
- **List-changed notification:** `create_note` and `delete_note` call `notify.resourcesChanged()`, wrapped by `safeNotifier` (`src/notify.ts`) so a failed publish is logged as a warning and never fails the tool.
- **Tests:** 20 tests in the Workers runtime (`test/`): the step 02 tools, resources, the prompt and the notifier wrapper.

## How to run, test and deploy

Run these from inside `step-03-resources-and-prompts/`:

```bash
npm install
npm run dev         # local Worker at http://localhost:8787/mcp
npm run typecheck   # wrangler types + tsc
npm test            # vitest in the Workers runtime
npm run deploy      # wrangler deploy, as the Worker learn-mcp-step-03
```

To check resources and prompts by hand, run `npx @modelcontextprotocol/inspector`, connect to the local or live `/mcp` URL with Streamable HTTP, and open the **Resources** and **Prompts** tabs.

## Tools, resources and prompts (in my own words)

**Who chooses what?** The model chooses a tool by itself, based on what the job is (for example `create_note`). The user chooses a resource and attaches it to the chat (`note://{id}`). The user chooses a prompt from a menu (`summarize_notes`).

**Why `note://{id}` when `get_note` already exists?** The data is the same. Sometimes the user attaches the note as a resource, and sometimes the model feels it needs more data for its answer and fetches it itself with `get_note`.

**Why prompts are rarely used:** With a prompt, the user has to look at the menu and pick it themselves. With a skill, the user just writes what they want, and if the skill's frontmatter (description) is right, the model picks the right skill and runs it. That is why skills work better.

**Why the list-changed notification doesn't arrive:** It's like having two separate chats: what I say in one chat, the second chat doesn't know about. `create_note` is one request and the client's listening connection is another, and Cloudflare doesn't let one request write into another request's connection. So clients just list the notes again. The fix is a Durable Object in step 11.

**Client support:** The tools worked in both Claude and ChatGPT. I tested the resources and the prompt in the MCP Inspector (`resources/list`, `resources/read`, `prompts/get`), see `inspector.png`.
