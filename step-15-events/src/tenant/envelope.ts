import { loadAccess, type TenantContext } from "./context";

/**
 * THE TENANT ENVELOPE: the company, user and request that every piece of
 * background work carries (queue messages from step 12, Workflow params
 * from step 13, tasks from step 14, events from step 15).
 *
 * Background work can run long after the request that started it, and the
 * user may have been removed or demoted since. So the envelope holds only
 * WHO and FOR WHICH COMPANY, never a role, and the handler calls
 * recheckEnvelope() right before acting: it reads the user's CURRENT
 * membership, role and the company's tier from D1, exactly as a new request would.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

/** Built from the verified context only. */
export function envelopeFor(ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Checks the SHAPE of an envelope read back from a queue, a Workflow or
 * storage. Exactly these three fields, each a plain id; anything else is
 * refused, never half-used.
 */
export function parseEnvelope(value: unknown): TenantEnvelope | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const keys = Object.keys(value).sort();
  if (keys.join(",") !== "orgId,requestId,userId") return null;
  const { orgId, userId, requestId } = value as Record<string, unknown>;
  if (typeof orgId !== "string" || typeof userId !== "string" || typeof requestId !== "string") return null;
  if (!ID.test(orgId) || !ID.test(userId) || !ID.test(requestId)) return null;
  return { orgId, userId, requestId };
}

export type RecheckResult = { ok: true; tenant: Omit<TenantContext, "clientId"> } | { ok: false; reason: string };

/**
 * Re-checks an envelope right before a consequential action. Returns the
 * CURRENT tenant context, or a clear reason to stop and do nothing.
 */
export async function recheckEnvelope(value: unknown): Promise<RecheckResult> {
  const envelope = parseEnvelope(value);
  if (!envelope) return { ok: false, reason: "The work item's tenant envelope is missing or malformed." };
  const access = await loadAccess(envelope.userId, envelope.orgId);
  if (!access.ok) return { ok: false, reason: access.message };
  return { ok: true, tenant: { ...envelope, ...access.access } };
}
