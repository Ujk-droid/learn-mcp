import { htmlPage, SIGNED_QUERY_SCRIPT } from "./layout";

/**
 * GET /sign-in: where Better Auth sends the browser when Claude or ChatGPT
 * starts connecting and nobody is signed in yet (the `loginPage` option).
 *
 * One form for both signing in and creating an account. The script posts to
 * Better Auth's own endpoints with the signed OAuth request attached; once
 * the session cookie is set, Better Auth continues the authorization request
 * and answers with the next URL (usually /consent), which we follow.
 * Opened directly (no OAuth request), it simply signs you in.
 */
export function signInPage(): Response {
  return htmlPage("Sign in", (nonce) => `
<h1>Sign in to Stockroom</h1>
<p class="lead" id="lead">to connect your Stockroom Inventory assistant.</p>
<form id="form" novalidate>
  <div id="name-field" hidden>
    <label for="name">Your name</label>
    <input id="name" name="name" autocomplete="name" maxlength="100">
  </div>
  <label for="email">Email</label>
  <input id="email" name="email" type="email" autocomplete="email" required maxlength="254">
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required minlength="8" maxlength="128">
  <button id="submit" type="submit">Sign in</button>
  <p class="error" id="error" role="alert"></p>
</form>
<p class="muted"><a href="#" id="toggle">New here? Create an account</a></p>
<script nonce="${nonce}">
${SIGNED_QUERY_SCRIPT}
let creating = false;
const $ = (id) => document.getElementById(id);

$("toggle").addEventListener("click", (event) => {
  event.preventDefault();
  creating = !creating;
  $("name-field").hidden = !creating;
  $("submit").textContent = creating ? "Create account" : "Sign in";
  $("toggle").textContent = creating ? "Already have an account? Sign in" : "New here? Create an account";
  $("password").autocomplete = creating ? "new-password" : "current-password";
});

$("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("error").textContent = "";
  $("submit").disabled = true;
  try {
    const body = { email: $("email").value.trim(), password: $("password").value };
    if (creating) body.name = $("name").value.trim() || body.email;
    const oauthQuery = signedOAuthQuery();
    if (oauthQuery) body.oauth_query = oauthQuery;

    const response = await fetch(creating ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      $("error").textContent = result.message || "That didn't work. Check your email and password.";
      return;
    }
    if (result.url) {
      location.assign(result.url); // next step of the OAuth flow
      return;
    }
    $("lead").textContent = "You're signed in. Go back to Claude or ChatGPT to connect.";
    $("form").hidden = true;
  } catch {
    $("error").textContent = "Couldn't reach the server. Try again.";
  } finally {
    $("submit").disabled = false;
  }
});
</script>`);
}
