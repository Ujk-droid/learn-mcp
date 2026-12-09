import { env } from "cloudflare:workers";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { ROLES, type Role } from "./auth/options";

/**
 * Who is calling, as tools see it. Built once per request in index.ts, after
 * the access token's signature, issuer, audience and expiry have been checked.
 *
 * - userId and orgId come ONLY from the verified token. No tool, resource or
 *   prompt takes a user or company id as input.
 * - role comes from the database on EVERY request, never from the token, so
 *   removing or demoting someone takes effect on their very next call, even
 *   though their token is still valid until it expires.
 */
export interface Identity {
  userId: string;
  orgId: string;
  role: Role;
  /** The OAuth client the user connected through (e.g. Claude's client id). */
  clientId: string;
}

export type IdentityResult =
  | { ok: true; identity: Identity }
  | { ok: false; status: 401 | 403; message: string };

/** The claims we rely on, from a token requireMcpAuth has already verified. */
interface VerifiedClaims {
  sub?: unknown;
  org_id?: unknown;
  azp?: unknown;
  client_id?: unknown;
}

const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isRole = (value: unknown): value is Role => (ROLES as readonly unknown[]).includes(value);

export async function resolveIdentity(claims: VerifiedClaims): Promise<IdentityResult> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  const clientId = claims.azp ?? claims.client_id;
  if (!isNonEmptyString(userId) || !isNonEmptyString(orgId) || !isNonEmptyString(clientId)) {
    // A token from our own server always has these. One without them was
    // issued some other way, so make the client sign in again.
    return { ok: false, status: 401, message: "This access token is missing the user or company. Sign in again." };
  }

  // The current role in the company the token was issued for. D1 is the
  // source of truth; the token only says which company was chosen.
  const row = await env.DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();

  if (!row) {
    return { ok: false, status: 403, message: "You are no longer a member of this company, so this connection can't be used." };
  }
  if (!isRole(row.role)) {
    // Fail closed: a role we don't know grants nothing.
    return { ok: false, status: 403, message: `Your role "${row.role}" doesn't give access to this server.` };
  }

  return { ok: true, identity: { userId, orgId, role: row.role, clientId } };
}

// The identity rides to the server factory inside the SDK's AuthInfo.extra,
// which is the SDK's per-request, pass-through slot for verified auth data.
const IDENTITY_KEY = "stockroomIdentity";

export function withIdentity(authInfo: Omit<AuthInfo, "extra">, identity: Identity): AuthInfo {
  return { ...authInfo, extra: { [IDENTITY_KEY]: identity } };
}

/** Reads the identity back in the server factory. Throws if it's missing. */
export function identityFrom(authInfo: AuthInfo | undefined): Identity {
  const identity = authInfo?.extra?.[IDENTITY_KEY] as Identity | undefined;
  if (!identity) {
    // Only reachable if someone routes /mcp around the token check.
    throw new Error("No verified identity on this MCP request");
  }
  return identity;
}
