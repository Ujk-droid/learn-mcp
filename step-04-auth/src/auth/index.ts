import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { sharedAuthOptions } from "./options";
import { requireStrongSecret } from "./secret";

/**
 * The Better Auth instance: this Worker's OAuth authorization server.
 *
 * Created once per isolate, like the MCP handler in index.ts. That's safe
 * because it holds configuration and a database binding, never per-request
 * data: users, sessions, clients and tokens all live in D1. `env` comes from
 * `cloudflare:workers`, which gives bindings and secrets at module scope.
 */
export const auth = betterAuth({
  ...sharedAuthOptions(env.BETTER_AUTH_URL),

  // D1 is used ONLY for auth data. Better Auth talks to it through its
  // built-in Kysely adapter. Business data never goes here.
  database: env.DB,

  // Signs and encrypts cookies and tokens. A Wrangler secret in production
  // and a line in .dev.vars locally; never in code or wrangler.jsonc.
  // A missing, short or placeholder secret stops the Worker (see secret.ts).
  secret: requireStrongSecret(env.BETTER_AUTH_SECRET),

  // Sign in with an email and password. No email sender exists yet, so
  // addresses aren't verified; don't rely on an email being proven.
  emailAndPassword: { enabled: true },

  // Better Auth's core /token endpoint returns a session JWT. The MCP plugin
  // asks for it to be disabled so the only token endpoint is /oauth2/token.
  disabledPaths: ["/token"],

  advanced: {
    // Rate limiting keys on the client's IP. On Workers, Cloudflare puts it here.
    ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
  },

  databaseHooks: {
    session: {
      create: {
        // Every session starts with the user's company as its active company,
        // and the OAuth flow copies it into the access token's org_id claim
        // (see postLogin in options.ts).
        //
        // The personal company is created HERE, not in a user.create.after
        // hook: on sign-up Better Auth creates the first session before that
        // hook runs, so the first session (and the first token) would have
        // no company.
        before: async (session): Promise<{ data: typeof session & { activeOrganizationId: string } }> => {
          const activeOrganizationId = await ensurePersonalCompany(session.userId);
          return { data: { ...session, activeOrganizationId } };
        },
      },
    },
  },
});

/** The user's first company, by when they joined it. */
async function firstCompanyOf(userId: string): Promise<string | undefined> {
  const row = await env.DB.prepare("SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1")
    .bind(userId)
    .first<{ organizationId: string }>();
  return row?.organizationId;
}

/**
 * Returns the user's company, first creating a personal one (with them as
 * its admin) if they have none, so every user belongs to a tenant from their
 * very first sign-in.
 */
async function ensurePersonalCompany(userId: string): Promise<string> {
  const existing = await firstCompanyOf(userId);
  if (existing) return existing;

  const user = await env.DB.prepare('SELECT name, email FROM "user" WHERE id = ?')
    .bind(userId)
    .first<{ name: string; email: string }>();
  try {
    const company = await auth.api.createOrganization({
      body: {
        name: `${user?.name || user?.email || "My"}'s company`,
        // Slugs are unique, so this one can exist only once per user.
        slug: `personal-${userId.toLowerCase()}`,
        // No request headers + a userId = a server-side system action.
        userId,
      },
    });
    return company.id;
  } catch (error) {
    // Two first sign-ins at once: the other one created it a moment ago.
    const created = await firstCompanyOf(userId);
    if (created) return created;
    throw error;
  }
}
