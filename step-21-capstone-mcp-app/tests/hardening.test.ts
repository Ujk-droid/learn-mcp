import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const sources = (env as unknown as { TEST_SOURCES: Record<string, string> }).TEST_SOURCES ?? {};
const all = Object.values(sources).join("\n");

describe("hardening", () => {
  it("confirms every tool marked destructive", () => {
    for (const [path, source] of Object.entries(sources)) {
      if (!path.startsWith("src/tools/")) continue;
      if (source.includes("destructiveHint: true")) {
        expect(source, `${path} has a destructive tool without confirmation`).toContain("confirmDestructive(");
      }
    }
  });

  it("opens Stripe Checkout from a sealed browser link, never in the chat", () => {
    const gate = sources["src/billing/gate.ts"] ?? "";
    const checkout = sources["src/billing/checkout.ts"] ?? "";
    expect(gate).toContain("confirmDestructive");
    expect(checkout).toContain("openUpgradeLink");
    expect(checkout).toContain("Response.redirect(session.url, 303)");
    expect(checkout).toContain('access.access.role !== "manager"');
  });

  it("enforces tool scopes before tool handlers run", () => {
    const guard = sources["src/security/guard.ts"] ?? "";
    expect(guard).toContain("stockroom:write");
    expect(guard).toContain("stockroom:read");
    expect(sources["src/server.ts"] ?? "").toContain("guardTools");
  });

  it("uses only the 2026-07-28 MCP surface", () => {
    expect(all).not.toMatch(/"initialize"|sampling\/createMessage|roots\/list|logging\/setLevel|HTTP\+SSE/);
  });

  it("never calls a client-specific API", () => {
    expect(all).not.toMatch(/window\.openai|window\.claude|AG-UI|CopilotKit|A2UI/);
  });

  it("keeps live secrets out of the source", () => {
    expect(all).not.toMatch(/sk_live_|whsec_live_|BEGIN (RSA |EC )?PRIVATE KEY/);
  });
});
