import { env } from "cloudflare:workers";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { auth } from "../auth";
import { escapeHtml, htmlPage, SIGNED_QUERY_SCRIPT } from "./layout";

// What each scope means, in words a user can judge.
const SCOPE_WORDS: Record<string, string> = {
  openid: "Know who you are (your account id)",
  profile: "See your name",
  email: "See your email address",
  offline_access: "Stay connected without asking you to sign in again",
};

/**
 * GET /consent: where Better Auth sends a signed-in user to approve a client
 * (the `consentPage` option). Rendered on the server so the user sees, before
 * deciding, WHICH app is asking, WHO they're signed in as and WHICH company
 * the connection will act in. Approve or deny posts to /api/auth/oauth2/consent
 * and follows the URL it returns (back to the client, with a code or an error).
 */
export async function consentPage(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const oauthQuery = url.search.slice(1);

  // Only show a consent screen for a request Better Auth itself signed and
  // that hasn't expired. A hand-made /consent link gets nothing, and neither
  // does a signed link with something added to it afterwards: everything
  // this page displays must come from the signed part.
  if (
    !oauthQuery ||
    !onlySignedParams(url.searchParams) ||
    !(await verifyOAuthQueryParams(oauthQuery, env.BETTER_AUTH_SECRET))
  ) {
    return messagePage("This link has expired", "Start connecting again from Claude or ChatGPT.", 400);
  }

  // Where the browser goes after Allow or Deny. Better Auth already checked
  // it exactly against the client's registered redirect URIs. A desktop
  // app's custom scheme (com.example.app:/callback) has no host, so we
  // show its scheme instead.
  const returnHost = destinationOf(single(url.searchParams, "redirect_uri"));
  if (!returnHost) {
    return messagePage("This link has expired", "Start connecting again from Claude or ChatGPT.", 400);
  }

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    // Signed out in between: sign in first, keeping the signed request.
    return Response.redirect(new URL(`/sign-in${url.search}`, url).href, 302);
  }

  const clientId = single(url.searchParams, "client_id") ?? "";
  let clientName = "An app";
  try {
    const client = await auth.api.getOAuthClientPublic({ query: { client_id: clientId }, headers: request.headers });
    if (client.client_name) clientName = client.client_name;
  } catch {
    return messagePage("Unknown app", "This app isn't registered with Stockroom. Start connecting again from the app.", 400);
  }

  // The organization plugin adds this column to the session, but Better
  // Auth's inferred session type doesn't include it here, so we name it.
  const orgId = (session.session as { activeOrganizationId?: string | null }).activeOrganizationId;
  const company = orgId
    ? await env.DB.prepare("SELECT name FROM organization WHERE id = ?").bind(orgId).first<{ name: string }>()
    : null;
  if (!company) {
    return messagePage("No company", "Your account isn't in a company yet, so it can't connect.", 403);
  }

  const scopes = (single(url.searchParams, "scope") ?? "").split(" ").filter(Boolean);
  const scopeItems = scopes.map((s) => `<li>${escapeHtml(SCOPE_WORDS[s] ?? s)}</li>`).join("");

  // client_name is chosen by whoever registered the client, so it's
  // escaped like everything else, and it proves nothing: anyone can register
  // an app called "Claude". What the user CAN judge is where the app's
  // identity lives and where the browser goes next:
  // - a CIMD client's id is an https URL on the app's own website (Claude's
  //   and ChatGPT's are on claude.ai and chatgpt.com), so we name that site;
  // - a DCR client registered itself with a random id, so we say its name
  //   wasn't checked.
  const cimdHost = clientId.startsWith("https://") ? hostOf(clientId) : undefined;
  const identityLine = cimdHost
    ? `Identified by its website: <strong>${escapeHtml(cimdHost)}</strong>`
    : `<strong>This app registered itself, so its name hasn't been checked.</strong>
       Only allow it if you started connecting from it just now.`;

  return htmlPage("Allow access", (nonce) => `
<h1>Allow ${escapeHtml(clientName)} to use your Stockroom Inventory assistant?</h1>
<p class="lead">Signed in as <strong>${escapeHtml(session.user.email)}</strong>,
in <strong>${escapeHtml(company.name)}</strong>.</p>
<p>It will be able to read <strong>this company's</strong> inventory data (read-only), and to:</p>
<ul>${scopeItems}</ul>
<p>${identityLine}</p>
<p>After you choose, you'll go back to <strong>${escapeHtml(returnHost)}</strong>.</p>
<p class="muted">App id: ${escapeHtml(clientId)}</p>
<div class="row">
  <button class="secondary" id="deny" type="button">Deny</button>
  <button id="allow" type="button">Allow</button>
</div>
<p class="error" id="error" role="alert"></p>
<script nonce="${nonce}">
${SIGNED_QUERY_SCRIPT}
async function decide(accept) {
  for (const id of ["allow", "deny"]) document.getElementById(id).disabled = true;
  try {
    const response = await fetch("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accept, oauth_query: signedOAuthQuery() }),
    });
    const result = await response.json().catch(() => ({}));
    if (response.ok && result.url) {
      location.assign(result.url); // back to the app
      return;
    }
    document.getElementById("error").textContent = result.message || result.error_description || "That didn't work. Start again from the app.";
  } catch {
    document.getElementById("error").textContent = "Couldn't reach the server. Try again.";
  }
  for (const id of ["allow", "deny"]) document.getElementById(id).disabled = false;
}
document.getElementById("allow").addEventListener("click", () => decide(true));
document.getElementById("deny").addEventListener("click", () => decide(false));
</script>`);
}

/**
 * True if every parameter on the URL is one Better Auth signed (listed in
 * ba_param), apart from the signature fields themselves. Extra parameters
 * wouldn't break the signature check, but they could change what this page
 * reads, e.g. a second redirect_uri showing a reassuring host.
 */
function onlySignedParams(params: URLSearchParams): boolean {
  const signed = new Set(params.getAll("ba_param"));
  for (const key of params.keys()) {
    if (key !== "sig" && key !== "ba_param" && !signed.has(key)) return false;
  }
  return true;
}

/** The parameter's value if it appears exactly once, otherwise undefined. */
function single(params: URLSearchParams, name: string): string | undefined {
  const values = params.getAll(name);
  return values.length === 1 ? values[0] : undefined;
}

/** The host of a URL (e.g. "claude.ai"), or undefined if it has none. */
function hostOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value).host || undefined;
  } catch {
    return undefined;
  }
}

/** Where a redirect URI leads: its host, or for a custom scheme, the scheme. */
function destinationOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.host || url.protocol;
  } catch {
    return undefined;
  }
}

function messagePage(title: string, message: string, status: number): Response {
  return htmlPage(title, () => `<h1>${escapeHtml(title)}</h1><p class="lead">${escapeHtml(message)}</p>`, status);
}
