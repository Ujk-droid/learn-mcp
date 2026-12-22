# Copilot handoff: learn-mcp bootcamp (Uzma Khan)

Read this file and `AGENTS.md` before doing anything. Keep this file OUT of git (add it to `.git/info/exclude`, never commit it).

## Who and what
- Uzma Khan, fork `github.com/Ujk-droid/learn-mcp`, local `D:\learn-mcp` (WSL `/mnt/d/learn-mcp`).
- Panaversity CCDV-F bootcamp (FDE hackathon). Deadline **13 Dec**.
- Live Workers: `https://learn-mcp-step-NN.uzma-mcp.workers.dev/mcp`.

## Hard rules (never break)
1. **Never** run `git commit`, `git push`, `wrangler deploy`, `wrangler secret put`. Uzma does those herself.
2. **Never** print, ask for, or write a connection string, password, token or secret into chat, files, NOTES.md or git. Secrets live only in `.dev.vars`, `.env*` and `wrangler secret put`.
3. **Never** edit course files: `README.md`, `AGENTS.md`, `CLAUDE.md`, `SUBMITTING.md`, `.claude/skills/`, any step `README.md`.
4. **Never** open a pull request to `panaversity/learn-mcp`.
5. "In my own words" and "Reflection" in NOTES.md are written by **Uzma** (in Roman Urdu, then translated). Copy her words **exactly**; never write them for her.
6. Neon migrations must be **additive only** (steps 11 to 14 share the same Neon branches).

## Free-plan limits (FULL)
| Resource | Used | Plan for next steps |
| --- | --- | --- |
| Hyperdrive | 10/10 | REUSE `HYPERDRIVE = 54764b8ee8b146dd8205b459b49e1b2b`, `HYPERDRIVE_ENTERPRISE = b0b79fe9764f4b738b0632876f819ad1` |
| Neon branches | 10/10 | REUSE `step-11` (prod) and `step-11-dev` |
| D1 | 10/10 after step 14 | Steps 15+ REUSE `learn-mcp-step-14-auth` and the secret saved in `~/.stockroom-step14-secret` (pipe it: `npx wrangler secret put BETTER_AUTH_SECRET < ~/.stockroom-step14-secret`) |
| KV, Queues, Workflows | fine | Each step gets its own KV and queues (a queue has one consumer) |

## How to do each step (15 onward)
1. Read `step-NN-*/README.md` and "Copying a step" in AGENTS.md.
2. Copy the previous step into the new folder. Rename `step-(NN-1)` to `step-NN` everywhere except course files. Copy the `.env*` files with `cp` without opening them.
3. Plan first, show the plan, then code.
4. Tests (WSL needs this prefix):
   `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npx vitest run --fileParallelism=false --maxWorkers=2`
   New test files first, then one full run. Neon network timeouts are not code failures: re-run only those files. Raise hook timeouts if cleanup is slow.
5. Give Uzma ONE block, in this order:
   - `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npm run db:migrate:all:prod`
   - secret put FIRST (it creates the Worker), then `npm run deploy`
   - D1 query for emails and org ids
   - seed + embed:
     `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npm run db:seed:prod -- --org <orgId>`
     `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npm run embed:prod -- --org <orgId> --policies fern-valley --products` (riverside for the second company)
6. Live test in Claude and ChatGPT, two different companies, plus one isolation check (other company's ID gives "not found").
7. NOTES.md: live URL first, what I built, tests, live results, "In my own words", Screenshots (`claude.png`, `chatgpt.png`), Reflection (3 lines).
8. Commit only that step's folder + `.github/workflows/step-NN.yml`. Push workflow files from **GitHub Desktop** (the terminal token has no `workflow` scope). Tag `step-NN-done`.

## Known gotchas
- **Sign-in "That didn't work"** with `{"error":"invalid_signature"}` in DevTools = the sign-in link expired. Close the tab and Connect again; sign up within a few minutes.
- Password must be **8+ characters**.
- Chrome remembers the last sign-in (cookie). Use Incognito or clear site data to switch user.
- No logout / forgot-password in this auth (known gap).
- GitHub Desktop auto-ticks new files: commit from the terminal with `git add step-NN-*/` instead.
- `compatibility_date` must be `2026-12-04` (newest the local runtime supports).

## Status (9 Dec 2026, 23:20)
| Step | Status |
| --- | --- |
| 04, 08, 10 | Code pushed. **Defence video needed** (voice-over on the edited videos), then tag |
| 05, 06, 07, 09 | Tagged, plus `-v2` with reflection |
| 11, 12, 13 | Tagged `step-NN-done` |
| 14 | Started (Claude Code) |
| 15, 18, 21 | Milestones: need a defence video (max 5 min; 21 is the 10-min capstone) |
| 16, 17, 19, 20 | Normal steps |
| 22, 23, 24 | Exam prep: no deploy |

Defence video must show: (1) demo, (2) one tool end to end, (3) one tenant-isolation decision, (4) one change Uzma made to the AI's work.

## Accounts per step (passwords are in Uzma's notebook, never here)
- Steps 11/12: `uzma12@test.com`, `enzo@test.com`
- Step 13: `uzma13@test.com`, `enzo13@test.com`
- Step 14: new accounts (own D1)

## After 13 Dec
Delete the Cloudflare API token "mcp". Keep Workers running until grading is done.
