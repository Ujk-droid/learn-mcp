import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { adminAc, memberAc } from "better-auth/plugins/organization/access";
import { fetchClientMetadataResource } from "./cimd-fetch";

/**
 * The parts of the Better Auth config that decide its DATABASE SCHEMA: the
 * plugins and the rate-limit storage. Kept free of `cloudflare:workers` so the
 * same function feeds two places that must never drift apart:
 *
 * - src/auth/index.ts, the real auth server inside the Worker, and
 * - auth.schema.ts, which the Better Auth CLI reads (in Node.js) to generate
 *   the D1 migration in migrations/.
 *
 * If you add or remove a plugin here, regenerate the migration
 * (`npm run auth:schema`).
 */

/** App roles (PRD): staff / manager. Freshly read from D1 on every request (never cached in token).
 * Adapter: Better Auth's org plugin stores roles as "admin"/"member" in shared D1, so we map
 * stored "admin"/"owner" -> app "manager", stored "member"/other -> app "staff" at tenant resolution time.
 * The org plugin still uses adminAc/memberAc for its own permission checks. */
export const ROLES = ["staff", "manager"] as const;
export type Role = (typeof ROLES)[number];
export type StoredRole = "admin" | "member";
export function toAppRole(stored: string): Role {
  return stored === "admin" || stored === "owner" ? "manager" : "staff";
}

/**
 * The scopes a client may ask for: the standard OpenID ones, plus (step 16)
 * stockroom:read for read-only tools and stockroom:write for the rest
 * (src/security/guard.ts). Which company and role the user has is NOT a
 * scope: it's read from the database on every request.
 */
export const SCOPES = ["openid", "profile", "email", "offline_access", "stockroom:read", "stockroom:write"];

/**
 * The MCP endpoint is the protected resource. Its URL is the audience every
 * access token is bound to, so a token minted for another server is refused.
 * The auth server and the /mcp check both use this, so they always agree.
 */
export const mcpResourceUrl = (baseUrl: string) => new URL("/mcp", baseUrl).href;

/**
 * The organization plugin's options, exported so the member tools
 * (src/tenant/members.ts) use Better Auth's organization adapter with
 * exactly the same settings as the plugin itself.
 */
export const ORGANIZATION_OPTIONS = {
  // Only admin and member. Admin gets Better Auth's admin permissions
  // (manage members and invitations, update the company, not delete it);
  // member gets read-only ones. (The plugin's `ac` option is only for
  // roles stored per company, which we don't use.)
  roles: { admin: adminAc, member: memberAc },
  // The user a company is created for becomes its admin.
  creatorRole: "admin" as const,
  // Users can't create more companies through the API. Our sign-up hook
  // still creates each user's personal company, because a server-side call
  // counts as a system action.
  allowUserToCreateOrganization: false,
  // An invitation link works for 7 days (step 07's invite_member).
  invitationExpiresIn: 7 * 24 * 60 * 60,
};

export function sharedAuthOptions(baseUrl: string) {
  const mcpResource = mcpResourceUrl(baseUrl);

  return {
    // The public origin of this Worker, e.g. https://learn-mcp-step-21.<you>.workers.dev.
    // Better Auth builds its issuer and every endpoint URL from it.
    baseURL: baseUrl,
    // Better Auth's endpoints live under /api/auth (its default), so the
    // token issuer is <baseURL>/api/auth.
    basePath: "/api/auth",

    // Better Auth counts sign-in attempts per IP address. By default it keeps
    // the counts in memory, which a Worker must not do: each copy of the
    // Worker would keep its own counts. So they go in D1 (a `rateLimit` table).
    rateLimit: { enabled: true, storage: "database" as const },

    plugins: [
      // Signs the access tokens (JWTs) and publishes the public keys at
      // /api/auth/jwks, so the /mcp endpoint can check a token offline.
      // `disableSettingJwtHeader` stops every /get-session response from also
      // carrying a JWT header; MCP clients get their tokens from /oauth2/token.
      jwt({ disableSettingJwtHeader: true }),

      // Turns Better Auth into the OAuth 2.1 authorization server that Claude
      // and ChatGPT sign in through, configured for MCP's 2026-07-28 profile.
      mcp({
        // Where the browser goes to sign in, and to approve the client.
        // Both are small pages served by this Worker (src/pages/).
        loginPage: "/sign-in",
        consentPage: "/consent",
        // Tokens are audience-bound to this URL, and it's published in the
        // protected-resource metadata clients read after a 401.
        resource: mcpResource,
        scopes: SCOPES,
        // Dynamic Client Registration: deprecated in the 2026-07-28 spec, but
        // still allowed as a fallback for clients that don't do CIMD yet.
        // "Unauthenticated" means the client registers before anyone signs in,
        // which is how MCP clients do it. A registered client still can't get
        // a token until a user signs in and approves it on the consent page.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,

        // Put the user's company into the token. Better Auth stores consent
        // per "reference"; we make the reference the session's active company
        // (set at sign-in, see src/auth/index.ts). customAccessTokenClaims
        // then copies it into an `org_id` claim, so /mcp reads the company
        // from the verified token and never from a tool argument.
        postLogin: {
          // A company picker would live here once users can belong to more
          // than one company. In this step everyone has exactly one, so
          // shouldRedirect always says "no picker needed".
          page: "/choose-company",
          shouldRedirect: () => false,
          consentReferenceId: ({ session }) => {
            const orgId = session["activeOrganizationId"];
            if (typeof orgId !== "string" || orgId === "") {
              // Better Auth asks us to fail here rather than issue a token
              // with no company in it.
              throw new APIError("FORBIDDEN", { message: "Your account isn't in a company yet, so it can't connect." });
            }
            return orgId;
          },
        },
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
      }),

      // Client ID Metadata Documents, the 2026-07-28 spec's preferred way for
      // a client to identify itself: its client_id IS an HTTPS URL describing
      // it. Better Auth advertises `client_id_metadata_document_supported`
      // only while this plugin is installed. See cimd-fetch.ts for how the
      // fetch stays safe on Workers.
      cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),

      // Companies (tenants), members, roles and invitations.
      organization(ORGANIZATION_OPTIONS),
    ],
  };
}
