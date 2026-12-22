import { env } from "cloudflare:workers";
import type { AuthContext } from "better-auth";
import { getOrgAdapter } from "better-auth/plugins/organization";
import { auth } from "../auth";
import { ORGANIZATION_OPTIONS, toAppRole, type Role, type StoredRole } from "../auth/options";
import type { TenantContext } from "./context";

/**
 * A company's life (book lesson 18.14): which companies I'm in, inviting
 * someone, removing someone. Auth data, so it lives in D1 and goes through
 * Better Auth's organization adapter, the same code its own endpoints use.
 *
 * Those endpoints expect a browser session cookie, and an MCP request has a
 * bearer token instead, so the tools call the adapter directly. That makes
 * THESE functions responsible for the checks the endpoints would do:
 * the caller is a manager of the company (checked by the tools from the
 * role read for this request), and every query names the company from the
 * verified token, never from input.
 */

// `auth.$context` is typed with OUR plugins (a narrower type than the plain
// AuthContext the adapter asks for); at run time it is that same context.
const authContext = async () => (await auth.$context) as unknown as AuthContext;
const orgAdapter = async () => getOrgAdapter(await authContext(), ORGANIZATION_OPTIONS);

export interface MyCompany {
  name: string;
  role: Role;
  current: boolean;
}

/** Every company the caller belongs to, marking the one this connection speaks for. */
export async function listMyCompanies(ctx: Pick<TenantContext, "orgId" | "userId">): Promise<MyCompany[]> {
  const { results } = await env.DB.prepare(
    `SELECT o.id AS id, o.name AS name, m.role AS role
       FROM member m JOIN organization o ON o.id = m.organizationId
      WHERE m.userId = ?
      ORDER BY m.createdAt ASC
      LIMIT 50`,
  )
    .bind(ctx.userId)
    .all<{ id: string; name: string; role: string }>();
  // Company ids stay on the server: the model never needs one, because no
  // tool takes one.
  return results.map((row) => ({
    name: row.name,
    role: toAppRole(row.role),
    current: row.id === ctx.orgId,
  }));
}

export type InviteResult =
  | { ok: true; email: string; role: Role; expiresAt: string; acceptUrl: string; alreadyInvited: boolean }
  | { ok: false; message: string };

/**
 * Invites someone into the CALLER's company. Nothing is sent: no email
 * sender exists yet, so the manager shares the link themselves. The invitee
 * opens it while signed in with that email address, and Better Auth's own
 * acceptInvitation checks the email matches, the invitation is pending and
 * it hasn't expired.
 */
export async function inviteMember(ctx: Pick<TenantContext, "orgId" | "userId">, email: string, role: Role): Promise<InviteResult> {
  const normalized = email.trim().toLowerCase();
  const adapter = await orgAdapter();

  const existing = await adapter.findMemberByEmail({ email: normalized, organizationId: ctx.orgId });
  if (existing) return { ok: false, message: `${normalized} is already a member of your company.` };

  const acceptUrl = (id: string) => new URL(`/invite?id=${encodeURIComponent(id)}`, env.BETTER_AUTH_URL).href;
  const [pending] = await adapter.findPendingInvitation({ email: normalized, organizationId: ctx.orgId });
  if (pending) {
    return {
      ok: true,
      email: normalized,
      role: toAppRole(pending.role as StoredRole),
      expiresAt: new Date(pending.expiresAt).toISOString(),
      acceptUrl: acceptUrl(pending.id),
      alreadyInvited: true,
    };
  }

  // The inviter: Better Auth records who sent each invitation.
  const inviter = await (await authContext()).internalAdapter.findUserById(ctx.userId);
  if (!inviter) return { ok: false, message: "Your account couldn't be found. Sign in again." };
  const storedRole: StoredRole = role === "manager" ? "admin" : "member";
  const invitation = await adapter.createInvitation({
    invitation: { email: normalized, role: storedRole, organizationId: ctx.orgId, teamIds: [] },
    user: inviter,
  });
  return {
    ok: true,
    email: normalized,
    role,
    expiresAt: new Date(invitation.expiresAt).toISOString(),
    acceptUrl: acceptUrl(invitation.id),
    alreadyInvited: false,
  };
}

export type RemoveResult = { ok: true; email: string } | { ok: false; message: string };

/**
 * Removes someone from the CALLER's company. Their access token stays
 * signed and unexpired, but tenant/context.ts reads membership on every
 * request, so their very next call is refused.
 */
export async function removeMember(ctx: Pick<TenantContext, "orgId" | "userId">, email: string): Promise<RemoveResult> {
  const normalized = email.trim().toLowerCase();
  const adapter = await orgAdapter();

  const member = await adapter.findMemberByEmail({ email: normalized, organizationId: ctx.orgId });
  if (!member) return { ok: false, message: `${normalized} isn't a member of your company.` };
  if (member.userId === ctx.userId) {
    // A manager removing themselves could leave a company with no manager.
    return { ok: false, message: "You can't remove yourself. Ask another manager of your company to do it." };
  }

  await adapter.deleteMember({ memberId: member.id, organizationId: ctx.orgId, userId: member.userId });
  return { ok: true, email: normalized };
}
