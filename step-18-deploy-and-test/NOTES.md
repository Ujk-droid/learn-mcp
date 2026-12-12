**Live MCP URL:** https://learn-mcp-step-18.uzma-mcp.workers.dev/mcp

# Step 18 notes: Deployment, Staging Rollback & Production Release

Stockroom is configured and deployed for Step 18 with isolated staging (`learn-mcp-step-18-staging`) and production (`learn-mcp-step-18`) Cloudflare Worker environments, built widgets and skills, verified tenant database migrations, and tested rollback recovery.

## What I built

- **Isolated staging & production environments:** Configured `wrangler.jsonc` and deployment scripts (`npm run deploy:staging`, `npm run deploy:production`, `npm run db:migrate:all:staging`, `npm run db:migrate:all:prod`) so staging and production do not share databases.
- **Pre-deploy widget & skill builds:** Built UI widgets (`widgets/dist/bundle.ts`) and shared skills (`skills/dist/skills.ts`, including `monthly-sales-review`) during predeploy, alongside `.github/workflows/step-18.yml` and `RELEASE.md`.
- **Production release (`learn-mcp-step-18`):** Configured production secrets (`BETTER_AUTH_SECRET` and `REQUEST_STATE_SECRET`), verified tenant migrations (`.env.step-11` and `.env.tenant-enterprise` up to date), and deployed version `3a2baad2-402d-4c9a-a691-8984c86b5413` to `https://learn-mcp-step-18.uzma-mcp.workers.dev`.

## Resources

- **Own / new:** `RELEASE.md`, `CHANGELOG.md`, `TEST-PLAN.md`, `test-runs/2026-12-12.md`, `.github/workflows/step-18.yml`, `claude.png`, and `chatgpt.png`.
- **Shared / reused:** Step 14 D1 auth database (`learn-mcp-step-14-auth`), KV (`4071faf88d2e4e96b0d662aaafe590fe`), Hyperdrive configs (`54764b8ee8b146dd8205b459b49e1b2b`, `b0b79fe9764f4b738b0632876f819ad1`), Durable Objects (`UserState`, `CompanyEvents`), Queues (`order-imports`, `events` + DLQs), and Workflow (`learn-mcp-step-18-sales-report`).

## Tests

- **Staging practice rollback (`RELEASE.md` Section 6):** Tested deploying temporary version `fcd2093b-4d5b-47d2-acee-5a7aef3df8c4` to staging and rolling back cleanly to `c35976c1-5443-4ab5-870d-3dc3bbeb237b`, restoring local `src/server.ts` version to `"0.18.0"`.
- **Production health check:** Verified `.well-known/oauth-protected-resource/mcp` on `https://learn-mcp-step-18.uzma-mcp.workers.dev` returns HTTP `200`.
- **Cross-client run (`test-runs/2026-12-12.md`):** Recorded client checks across claude.ai and ChatGPT.

## Live test results

- **Production Worker:** Live at `https://learn-mcp-step-18.uzma-mcp.workers.dev` (Version ID: `3a2baad2-402d-4c9a-a691-8984c86b5413`), with `.well-known/oauth-protected-resource/mcp` returning `200`.

## Screenshots

- `claude.png`: Claude client screenshot from Step 18 testing.
- `chatgpt.png`: ChatGPT client screenshot from Step 18 testing.

## In my own words

- **Why staging isolation and rollback drills matter:** Practicing a rollback in staging before releasing to production proves we can recover quickly without touching live data or guessing under pressure if an issue appears after release.

## Reflection

- **What I learned:** Running a real staging rollback drill and checking tenant migrations and secrets before deploying production makes releases predictable and verifiable.
- **What was hard and how I solved it:** Coordinating environment flags, secrets, and rollback version IDs between staging and production was smoother once each verification step (`db:migrate:all:prod`, secret upload, deploy, and `200` endpoint check) was run in order.
- **What I'll learn next:** Continuing through the remaining learning steps (`step-19-generative-ui-dashboard` and `step-20-billing-and-distribution`) and applying production release discipline to client projects.
