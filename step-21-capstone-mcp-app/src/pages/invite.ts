import { htmlPage } from "./layout";

/**
 * GET /invite?id=<invitationId>: the link invite_member returns, which an
 * manager shares with the person they invited (no email is sent yet).
 *
 * The server renders nothing from the URL: the page's own script reads the
 * id and calls Better Auth's endpoints with the visitor's session cookie.
 * Better Auth then does the checks that matter:
 *   - the visitor is signed in,
 *   - their account's email is the invited email,
 *   - the invitation is still pending and not expired.
 * Accepting makes them a member and sets that company as their session's
 * active company, so the next time they connect Claude or ChatGPT, the
 * token speaks for it. Nothing changes for connections already made.
 *
 * Known gap, written down in TENANCY.md: emails aren't verified yet (no email
 * sender), so the link is the real secret. Once a sender exists, turn on
 * requireEmailVerificationOnInvitation in the organization options.
 */
export function invitePage(): Response {
  return htmlPage("Join a company", (nonce) => `
<h1>Join a company on Stockroom</h1>
<p class="lead" id="lead">Checking your invitation…</p>
<div id="actions" hidden>
  <div class="row">
    <button id="accept" type="button">Accept</button>
    <button id="decline" type="button" class="secondary">Decline</button>
  </div>
</div>
<p class="error" id="error" role="alert"></p>
<p class="muted" id="hint" hidden>Not signed in? <a href="/sign-in" target="_blank" rel="noopener">Sign in</a> with the invited email address, then reload this page.</p>
<script nonce="${nonce}">
const $ = (id) => document.getElementById(id);
const invitationId = new URLSearchParams(location.search).get("id") || "";

async function post(path, body) {
  const response = await fetch("/api/auth" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { ok: response.ok, result: await response.json().catch(() => ({})) };
}

async function start() {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(invitationId)) {
    $("lead").textContent = "This invitation link is incomplete. Ask your manager for a new one.";
    return;
  }
  const session = await fetch("/api/auth/get-session").then((r) => r.json()).catch(() => null);
  if (!session || !session.user) {
    $("lead").textContent = "Sign in first, with the email address you were invited at.";
    $("hint").hidden = false;
    return;
  }
  // textContent, never innerHTML: the email comes from the database.
  $("lead").textContent = "Signed in as " + session.user.email + ". Accept the invitation to join the company.";
  $("actions").hidden = false;
}

async function decide(accept) {
  $("error").textContent = "";
  $("accept").disabled = $("decline").disabled = true;
  try {
    const { ok, result } = await post(accept ? "/organization/accept-invitation" : "/organization/reject-invitation", { invitationId });
    if (!ok) {
      $("error").textContent = result.message || "That didn't work. The link may have expired, or be for another email address.";
      return;
    }
    $("actions").hidden = true;
    $("lead").textContent = accept
      ? "You've joined. To work in this company, disconnect and reconnect Stockroom in Claude or ChatGPT."
      : "Invitation declined.";
  } catch {
    $("error").textContent = "Couldn't reach the server. Try again.";
  } finally {
    $("accept").disabled = $("decline").disabled = false;
  }
}

$("accept").addEventListener("click", () => decide(true));
$("decline").addEventListener("click", () => decide(false));
start();
</script>`);
}
