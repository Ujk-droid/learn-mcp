**Live MCP URL:** https://learn-mcp-step-14.uzma-mcp.workers.dev/mcp

# Step 14 notes: Background Sales Reports & Tasks

Stockroom's background sales report tasks now run durably with explicit approval before publication while enforcing strict tenant isolation across companies.

## What I built

- **Step 14 deployment (`learn-mcp-step-14`):** Applied D1 migrations (`0015_report_tasks.sql`), uploaded `BETTER_AUTH_SECRET`, seeded and embedded tenant data, and deployed the Worker with its bindings (`USER_STATE`, `SALES_REPORTS`, `TENANT_CACHE`, `ORDER_IMPORTS`, `DB`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `AI`).
- **Task & report workflow:** Verified starting background sales reports, checking status/metrics, approving/publishing reports, and enforcing company-scoped access checks.

## Resources

- **Reused / shared due to free-plan limits (10/10):** Reused existing D1 database `learn-mcp-step-14-auth` (with secret in `~/.stockroom-step14-secret`), existing Hyperdrive configs, and existing Neon branches/databases rather than creating new capped resources.

## Tests

- Ran migrations across tenant databases and verified test coverage for Step 14 task/report workflows and tenant isolation.

## Live test results

| Client | User / Company | What happened |
| --- | --- | --- |
| **ChatGPT** | enzo14@test.com (`enzo14's company`) | Started 2026 background sales report (Run ID `4721d8e7-dff2-4182-90f6-c20dfa9af1de`), reviewed metrics (`£11,102.05` revenue, `108` orders, `2,273` units sold, top products and customers), approved and published (`PUBLISHED`), and verified that cross-company `uzma14` report/task lookup was not exposed |
| **Claude** | `Stockroom step 14` | Connected MCP server and initiated the background/year-end sales report tool flow |

- **Tenant isolation:** Checked cross-tenant task/report access boundaries so data remains scoped to the signed-in organization.

## In my own words

- **Background report task and waiting for approval:** When a larger report is prepared in the background and waits before being published, it is important to wait for the proper authorities to check the work first. Just like when we buy a house, we first inspect everything carefully to make sure it is right before approval is given.
- **Tenant isolation (keeping each company's data separate):** This is necessary because if all companies shared the same data, one would find out another's details—such as how much revenue each has—and that would cause problems.

## Screenshots

- `claude.png`: starting/running the sales report flow in Claude
- `chatgpt.png`: generating, approving, and publishing the 2026 sales report in ChatGPT and checking task/tenant boundaries

## Reflection

- **What I learned:** When my Claude subscription ended, I learned how to set up OpenCode and manage my workflow around it. I also learned a smarter way to work—like running tasks at night and delegating work to Claude Code while it runs in the background so I can even rest or sleep instead of doing everything manually at once.
- **What was hard and how I solved it:** Since most of my work had been running through Claude, shifting and handling everything across the setup felt a bit difficult at first, and I adapted by setting up OpenCode and planning tasks more smartly.
- **What I'll learn next:** Next time, I will keep this smarter workflow in mind—assigning tasks to Claude Code and letting it run in the background while I rest—and carry this approach into the remaining steps and milestones.