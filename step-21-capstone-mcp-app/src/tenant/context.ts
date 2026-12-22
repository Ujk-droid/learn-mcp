import { env } from "cloudflare:workers";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { toAppRole, type Role } from "../auth/options";
import { DEDICATED_DATABASES, type DedicatedDatabase } from "../db/client";

/**
 * THE TENANT CONTEXT: who is calling, for which company, with what rights,
 * and where that company's data lives. Resolved ONCE per request (index.ts),
 * after the access token's signature, issuer, audience and expiry have been
 * checked, then handed to every tool. Nothing in it comes from tool input.
 *
 * - orgId and userId come ONLY from the verified token. The user picks the
 *   company when they connect, and a token speaks for that one company for
 *   its whole life. To work in another company, they reconnect.
 * - role is read from D1 on EVERY request, never from the token: removing
 *   or demoting someone takes effect on their very next call (book 18.14).
 *   Membership decides WHICH company's data a call may touch; the role
 *   decides WHAT the call may do there.
 * - tier says where the company's data lives: "shared" (the shared Neon
 *   database, row-level security) or "dedicated" (its own Neon database,
 *   through its own Hyperdrive binding). Tools never look at it: forTenant
 *   (db/client.ts) routes by it.
 * - requestId ties together everything one request does, and travels in the
 *   tenant envelope (envelope.ts) to background work in later steps.
 */
export type Tier = "shared" | "dedicated";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: Role;
  tier: Tier;
  /** Only for the dedicated tier: which binding reaches the company's own database. */
  database: DedicatedDatabase | null;
  /** The OAuth client the user connected through (e.g. Claude's client id). */
  clientId: string;
  requestId: string;
}

export type TenantResult =
  | { ok: true; tenant: TenantContext }
  | { ok: false; status: 401 | 403 | 503; message: string };

/** The claims we rely on, from a token requireMcpAuth has already verified. */
interface VerifiedClaims {
  sub?: unknown;
  org_id?: unknown;
  azp?: unknown;
  client_id?: unknown;
}

const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
// DB stores Better Auth org roles ("admin"/"member"): admin maps to the app's manager,
// member maps to staff. Fresh lookup every request (never cached in token).
const isStoredRole = (value: unknown): value is string => value === "admin" || value === "member" || value === "owner";
const isDedicatedDatabase = (value: unknown): value is DedicatedDatabase => (DEDICATED_DATABASES as readonly unknown[]).includes(value);

export async function resolveTenant(claims: VerifiedClaims, requestId: string = crypto.randomUUID()): Promise<TenantResult> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  const clientId = claims.azp ?? claims.client_id;
  if (!isNonEmptyString(userId) || !isNonEmptyString(orgId) || !isNonEmptyString(clientId)) {
    // A token from our own server always has these. One without them was
    // issued some other way, so make the client sign in again.
    return { ok: false, status: 401, message: "This access token is missing the user or company. Sign in again." };
  }

  const access = await loadAccess(userId, orgId);
  if (!access.ok) return access;
  return { ok: true, tenant: { orgId, userId, clientId, requestId, ...access.access } };
}

type Access = Pick<TenantContext, "role" | "tier" | "database">;

/**
 * The user's CURRENT access to a company, straight from D1: their membership
 * and role, and the company's tier. One query, so the three can't disagree.
 * Also used to re-check a tenant envelope before background work acts
 * (envelope.ts), because the user may have been removed since.
 */
export async function loadAccess(
  userId: string,
  orgId: string,
): Promise<{ ok: true; access: Access } | { ok: false; status: 403 | 503; message: string }> {
  // LEFT JOIN: a company with no row in `tenant` is on the shared tier, the
  // default. A dedicated company has a row naming its database binding.
  const row = await env.DB.prepare(
    `SELECT m.role AS role, t.tier AS tier, t.database AS database
       FROM member m
       LEFT JOIN tenant t ON t.orgId = m.organizationId
      WHERE m.userId = ? AND m.organizationId = ?`,
  )
    .bind(userId, orgId)
    .first<{ role: string; tier: string | null; database: string | null }>();

  if (!row) {
    return { ok: false, status: 403, message: "You are no longer a member of this company, so this connection can't be used." };
  }
  if (!isStoredRole(row.role)) {
    // Fail closed: unknown role grants nothing.
    return { ok: false, status: 403, message: `Your role "${row.role}" doesn't give access to this server.` };
  }
  const role = toAppRole(row.role);
  if (row.tier === null || row.tier === "shared") return { ok: true, access: { role, tier: "shared", database: null } };
  if (row.tier === "dedicated" && isDedicatedDatabase(row.database)) {
    return { ok: true, access: { role, tier: "dedicated", database: row.database } };
  }
  // A dedicated company whose database this deployment doesn't know. NEVER
  // fall back to the shared database: its data would land in the wrong place.
  console.error("Tenant has an unknown tier or database", { orgId });
  return { ok: false, status: 503, message: "Your company's database isn't available on this server right now. Tell your administrator." };
}

/** Step 12: the service identity background work records bookkeeping under, never a person. */
export const SERVICE_USER_ID = "service:order-import";

/**
 * Step 12: where a company's data lives, for work with NO person behind it:
 * the queue consumer recording that an import was refused (its user was
 * removed) or that a batch ran out of retries. Reads only D1's `tenant` row,
 * not a membership, so it works after the user is gone.
 *
 * It grants nothing a user could: the consumer uses it ONLY to write
 * import bookkeeping (imports, import_row_results), never orders, and
 * forTenant still sets this company, so row-level security keeps it to
 * this company's rows. Returns null for a tier this deployment can't serve
 * (never falls back to the shared database).
 */
export async function tenantForService(orgId: string): Promise<Pick<TenantContext, "orgId" | "userId" | "tier" | "database"> | null> {
  const row = await env.DB.prepare(`SELECT tier, database FROM tenant WHERE orgId = ?`)
    .bind(orgId)
    .first<{ tier: string | null; database: string | null }>();
  if (!row || row.tier === null || row.tier === "shared") return { orgId, userId: SERVICE_USER_ID, tier: "shared", database: null };
  if (row.tier === "dedicated" && isDedicatedDatabase(row.database)) {
    return { orgId, userId: SERVICE_USER_ID, tier: "dedicated", database: row.database };
  }
  return null;
}

// The tenant rides to the server factory inside the SDK's AuthInfo.extra,
// which is the SDK's per-request, pass-through slot for verified auth data.
const TENANT_KEY = "stockroomTenant";

export function withTenant(authInfo: Omit<AuthInfo, "extra">, tenant: TenantContext): AuthInfo {
  return { ...authInfo, extra: { [TENANT_KEY]: tenant } };
}

/** Reads the tenant back in the server factory. Throws if it's missing. */
export function tenantFrom(authInfo: AuthInfo | undefined): TenantContext {
  const tenant = authInfo?.extra?.[TENANT_KEY] as TenantContext | undefined;
  if (!tenant) {
    // Only reachable if someone routes /mcp around the token check.
    throw new Error("No verified tenant on this MCP request");
  }
  return tenant;
}
