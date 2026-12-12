import type { TenantContext } from "./context";

/**
 * Tenant-scoped NAMES (book lesson 18.12): everything the server stores or
 * sends outside Postgres starts with the company, so two companies can never
 * share an entry. Every KV key, cache entry and Durable Object name is built
 * here, from the VERIFIED tenant context, never from tool input.
 *
 *   tenantKey(ctx, "settings")          -> "org:<orgId>:settings"
 *   tenantKey(ctx, "user", ctx.userId)  -> "org:<orgId>:user:<userId>"
 *   tenantObjectName(ctx)               -> "org:<orgId>:user:<userId>"   (per user)
 *   tenantObjectName(ctx, "company")    -> "org:<orgId>"                 (company-wide)
 */

/** The shape of every id and key part: no ':' (the separator), no spaces, nothing empty. */
const PART = /^[A-Za-z0-9_.@-]{1,128}$/;

function checkedPart(value: string, what: string): string {
  // A ':' inside a part could forge a key that LOOKS like another company's
  // ("x:org:other"). Refuse it rather than escape it: these are our names.
  if (!PART.test(value)) throw new Error(`Invalid ${what} for a tenant-scoped name`);
  return value;
}

export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company");
  return ["org", checkedPart(ctx.orgId, "company id"), ...parts.map((p) => checkedPart(p, "key part"))].join(":");
}

export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  const company = `org:${checkedPart(ctx.orgId, "company id")}`;
  return scope === "company" ? company : `${company}:user:${checkedPart(ctx.userId, "user id")}`;
}
