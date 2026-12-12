# Changelog

Versions follow `RELEASE.md`: patch for fixes, minor for new tools or optional fields, major for anything that makes clients reconnect or breaks a tool the model already uses.

## 0.18.0 (2026-12-12)

**For users:** nothing changes in the tools. The same 30 tools, widgets and skills as step 17.

**For operators:**

- Two environments: **staging** (`learn-mcp-step-18-staging`) and **production** (`learn-mcp-step-18`), with no database shared between them (see the table at the top of `wrangler.jsonc`).
- `npm run deploy:staging` and `npm run deploy:production`; staging migrations with `npm run db:migrate:all:staging`.
- CI/CD (`.github/workflows/step-18.yml`):
  - tests on every push;
  - from `main`: deploy to staging, run the eval gate, then wait for approval before production.
- `npm run evals -- --min-pass-rate 0.9`: the eval exits 1 below the gate.
- The queue consumers recognise a queue by the end of its name (`-events`, `-dlq`), so one build serves both environments.

**Migrations:** none new (0017 is the latest).

**Reconnect needed:** yes, once: it's a new server URL.
