# Bad vs good tool design: the notes tools

The model never reads our code. It chooses a tool, and fills in its arguments, only from the tool's **name, description and input schema**. This compares the deliberately bad `notes` tool (`src/tools/bad-notes-tool.ts`, not registered) with the four tools the server really exposes (`list_notes`, `get_note`, `create_note`, `delete_note`).

## Side by side

| | Bad: `notes` | Good: four notes tools |
| --- | --- | --- |
| **Name** | `notes`: a topic, not an action. | A verb plus an object: `create_note` says what happens. |
| **Description** | None. The model has to guess what the tool does and when to use it. | Says what it does, what it returns, when to use it, and when to use a sibling instead ("If you don't have the id, call list_notes first"). |
| **Choosing an action** | `action: string`. Is it `add`, `create`, `new` or `save`? The model must guess the exact word. | One tool per action, so the choice is the tool name itself. |
| **Required fields** | `id` and `text` are optional, though `get` and `remove` fail without `id`. | `id` is required and must be a UUID. `title` and `body` are required, with length limits. |
| **Allowed values** | Anything. | `category` is an enum (`call`, `meeting`, `email`, `follow_up`, `general`), and `limit` is a whole number from 1 to 50. |
| **Safety** | Read and permanent delete in one tool, with no annotations, so a host must treat every call as risky (or worse, as safe). The Anthropic Directory rejects this. | Reads are `readOnlyHint`. `delete_note` is `destructiveHint`, so the client asks the user before running it. |
| **Output** | Raw JSON of the whole store, or a bare `"ok"` after a create, with no id to refer to later. | `structuredContent` that matches an `outputSchema`, plus a one-line summary that includes the id. |
| **Size** | `list` asks for up to 1,000 notes at once. | Pages of up to 50, with `nextCursor`. |
| **Errors** | Throws `"bad action"`, or crashes on a missing `id`. The model learns nothing. | `isError` with the next step: "No note with id … Call list_notes to see the ids of existing notes." |

## Why the good version gets called correctly more often

1. **The model can see when to use each tool.** A user saying "log that I called Ali at Karachi Foods" matches the `create_note` description ("note, record, log or remember something"). Nothing in `notes` matches it except the topic.
2. **The schema blocks wrong calls before they run.** With the good tools, a missing id, an unknown category or a 5,000-character title is refused with a message that says which field is wrong, so the model fixes it on the next try. The bad tool accepts all of them and fails later, somewhere less clear.
3. **There are no hidden rules.** Everything the bad tool needs (the exact action words, which fields go with which action) lives only in the code, which the model can't read.
4. **The host can protect the user.** Annotations let Claude and ChatGPT auto-approve reads and confirm deletes. A mixed tool gets one label for everything, so either reads get confirmation prompts or deletes don't.
5. **Results lead to the next call.** Ids in every result, and errors that name the next tool, turn one tool call into a working sequence (list, then get, then delete) instead of a dead end.

The cost is four tools instead of one, a few hundred extra tokens of schema per turn. That's well within the 1 to 15 tool sweet spot in the `build-mcp-server` skill's tool-design guidance.
