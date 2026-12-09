**Live MCP URL:** https://learn-mcp-step-11.uzma-mcp.workers.dev/mcp

# Step 11 notes: Per-User State with Durable Objects

Stockroom's sales assistant can now build an order over several messages. Each signed-in user gets their own small, strongly consistent store (a Durable Object) that keeps their draft order and their write count, while the MCP server itself still remembers nothing between requests.

## What I built

| Piece | What it does |
| --- | --- |
| **`UserState` Durable Object** | One object per user in one company, named `org:<orgId>:user:<userId>`. The company and user come only from the verified token, never from tool input |
| **`add_to_draft`** | Adds products (and the customer, date, order reference) to the user's draft |
| **`view_draft`** | Shows the current draft |
| **`clear_draft`** | Empties the draft |
| **`submit_draft`** | Turns the draft into a real order in Neon, then clears the draft |
| **Rate limit** | At most **20 write actions per 60 seconds** per user, counted in the same Durable Object. Every write tool checks it first and says when to try again |
| **24-hour alarm** | A draft not touched for 24 hours is deleted by the object's alarm, so old drafts don't pile up |

- **`submit_draft` writes to Neon first and is safe to retry.** The order is saved before the draft is cleared. Each order made from a draft stores its `draft_id` (migration `0012_order_draft_id.sql`, unique per company). If the connection drops after the order is saved but before the draft is cleared, a retry finds the order it already made and returns it (`already_submitted: true`) instead of making a second one.

## Bug found and fixed: two submits at the same moment

Two `submit_draft` calls for the same draft at the same moment both tried to save the order. Both generated the same order reference (`SR-YYYYMMDD-NNN`), so the second one could fail on the **order reference** unique rule before reaching the `draft_id` rule. It then reported "another order took the same reference" instead of returning the order the draft had already become.

**Fix:** when a save from a draft hits any unique-rule conflict, the server looks up the order for that `draft_id` and, if it exists, returns it. A test now sends two submits of one draft at once and checks that exactly one order is made.

## Tests

`npm test`: **20 test files, 290 passed, 1 skipped.** The skipped test only runs when the enterprise (dedicated) database can't be reached.

## Live test results

| Client | User and company | What happened |
| --- | --- | --- |
| **Claude** | Uzma (Fern) | Built a draft and submitted it: order **SR-20261205-001**, total **£140.60** |
| **ChatGPT** | Enzo | Added 8 then 3 Green Tea (**11** in total) and submitted: order **SR-20261205-001**, total **£70.50** |

- **Both companies got `001`.** Each company numbers its own orders, so the two numbering sequences are separate.
- **Rate limit:** I hit the limit and saw the rate-limit error telling me when to try again.
- **State follows the user, not the app.** Enzo was signed in on BOTH Claude and ChatGPT, and the two apps shared ONE draft: the counts jumped when both added to it, and after I cleared the draft in Claude, ChatGPT's `clear_draft` returned `cleared: false` because it was already empty.

## In my own words

- The server forgets, but when a user signs in, their account is created and all the information about them goes into that account. That's why the draft is saved there, in the locker.
- Because this way, only that user's data is shown and no one else's. The user and company come from the sign-in token, not from the model. If the ID came from the model, the data would not be secure.
- The rate limit is needed because without it, if someone (or a script) keeps sending write actions again and again, like adding to a draft or creating orders, it affects our app. With a rate limit of 20 write actions per minute for each user, the traffic on our app stays under control.
- The draft we made is a copy we call a temporary copy, while the order is something permanent, because all its requirements are complete and it has been submitted. That's why its data is sent to the database.
- In any shop, its bill book starts from 001. Since the two companies are separate, each one's bill book also starts from 001.
- Enzo was in both apps. The count jumped (10, 12, 14, 19, 25) because one locker opened, and both apps added Green Tea into that same locker at the same time. The same happened with clearing: I first emptied the locker in Claude, and when I went to ChatGPT it used the same one, so it was already empty because of Claude. The rate limit also counted both apps' writes together, because it is per user, not per app.

## Screenshots

- `claude.png`: building and submitting a draft order in Claude, and the rate-limit error
- `chatgpt.png`: building (8 + 3 = 11) and submitting a draft order in ChatGPT, and the rate-limit result

## Reflection

- What I learned: State goes with the user.
- What was hard and how I solved it: The logout part was the hard thing, because without it I had to create a new company, and it wasted my time.
- What I'll learn next: In the auth I built, there is no logout after signing in. When I build further, I need to add it.