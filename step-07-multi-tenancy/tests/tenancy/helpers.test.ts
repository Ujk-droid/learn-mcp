import { describe, expect, it } from "vitest";
import { databaseFor, DEDICATED_DATABASES } from "../../src/db/client";
import { envelopeFor, parseEnvelope } from "../../src/tenant/envelope";
import { tenantKey, tenantObjectName } from "../../src/tenant/keys";

/**
 * Unit tests for the tenant helpers every later step reuses: KV keys,
 * Durable Object names, the tenant envelope, and the tenant router's choice
 * of database. No database or network needed.
 */

const acme = { orgId: "orgAcme01", userId: "userAmna01", requestId: "req-1" };
const globex = { orgId: "orgGlobex02", userId: "userAmna01", requestId: "req-2" };

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey(acme, "settings")).toBe("org:orgAcme01:settings");
    expect(tenantKey(acme, "user", acme.userId, "draft")).toBe("org:orgAcme01:user:userAmna01:draft");
  });

  it("gives the same name in two companies two different keys", () => {
    expect(tenantKey(acme, "settings")).not.toBe(tenantKey(globex, "settings"));
  });

  it.each([[""], ["a:b"], ["x:org:orgGlobex02"], ["has space"], ["a".repeat(129)]])("refuses the key part %j", (part) => {
    expect(() => tenantKey(acme, part)).toThrow(/Invalid key part/);
  });

  it("refuses a key with nothing after the company, and a malformed company", () => {
    expect(() => tenantKey(acme)).toThrow(/at least one part/);
    expect(() => tenantKey({ orgId: "org:other" }, "settings")).toThrow(/company id/);
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow(/company id/);
  });
});

describe("tenantObjectName", () => {
  it("names per-user objects by company AND user, and company-wide ones by company", () => {
    expect(tenantObjectName(acme)).toBe("org:orgAcme01:user:userAmna01");
    expect(tenantObjectName(acme, "company")).toBe("org:orgAcme01");
  });

  it("gives the same user in two companies two different objects", () => {
    expect(tenantObjectName(acme)).not.toBe(tenantObjectName(globex));
  });

  it("refuses ids that could forge another name", () => {
    expect(() => tenantObjectName({ orgId: "orgAcme01", userId: "x:user:y" })).toThrow(/user id/);
  });
});

describe("tenant envelope", () => {
  it("carries exactly the company, user and request, never a role", () => {
    const envelope = envelopeFor({ ...acme, role: "admin" } as typeof acme);
    expect(envelope).toEqual({ orgId: "orgAcme01", userId: "userAmna01", requestId: "req-1" });
  });

  it("round-trips through JSON (a queue message, Workflow params)", () => {
    expect(parseEnvelope(JSON.parse(JSON.stringify(envelopeFor(acme))))).toEqual(envelopeFor(acme));
  });

  it.each([
    [null],
    ["org:orgAcme01"],
    [[]],
    [{ orgId: "orgAcme01", userId: "userAmna01" }],
    [{ orgId: "orgAcme01", userId: "userAmna01", requestId: "r", role: "admin" }],
    [{ orgId: "orgAcme01", userId: 7, requestId: "r" }],
    [{ orgId: "org Acme", userId: "userAmna01", requestId: "r" }],
  ])("refuses the malformed envelope %j", (value) => {
    expect(parseEnvelope(value)).toBeNull();
  });
});

describe("tenant router (databaseFor)", () => {
  it("sends a shared-tier company to the shared database", () => {
    expect(databaseFor({ tier: "shared", database: null })).toBe("HYPERDRIVE");
  });

  it("sends a dedicated company to its own database", () => {
    expect(databaseFor({ tier: "dedicated", database: "HYPERDRIVE_ENTERPRISE" })).toBe("HYPERDRIVE_ENTERPRISE");
    expect(DEDICATED_DATABASES).not.toContain("HYPERDRIVE");
  });

  it("never falls back to the shared database for a dedicated company", () => {
    expect(() => databaseFor({ tier: "dedicated", database: null })).toThrow();
    // A name the deployment doesn't know (only reachable through a bad cast).
    expect(() => databaseFor({ tier: "dedicated", database: "HYPERDRIVE" as never })).toThrow();
  });
});
