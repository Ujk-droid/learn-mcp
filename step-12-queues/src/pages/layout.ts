/**
 * Shared pieces for the two small HTML pages the OAuth flow needs. They're
 * plain server-rendered HTML with a few lines of inline script: no framework,
 * nothing to build. React arrives in step 9, for widgets inside the chat.
 */

/** Escapes text for HTML. Use it on EVERY value that didn't come from us. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * The page's query string, keeping only what Better Auth signed. Runs in the
 * browser (inlined as a string below). Better Auth puts `sig` and a list of
 * signed parameter names (`ba_param`) on the URL when it sends the user to
 * /sign-in or /consent. Sending that back as `oauth_query` lets Better Auth
 * check nothing was changed and resume the right authorization request.
 * This mirrors buildSignedOAuthQuery in @better-auth/oauth-provider's client.
 */
export const SIGNED_QUERY_SCRIPT = `
function signedOAuthQuery() {
  const params = new URLSearchParams(location.search);
  if (!params.has("sig")) return undefined;
  const signed = new Set(params.getAll("ba_param"));
  if (signed.size === 0) return undefined;
  const out = new URLSearchParams();
  for (const [key, value] of params) {
    if (key === "sig" || key === "ba_param" || signed.has(key)) out.append(key, value);
  }
  return out.toString();
}`;

const STYLE = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
  main { width: min(26rem, 92vw); padding: 2rem; border: 1px solid #8884; border-radius: 12px; }
  h1 { font-size: 1.35rem; margin: 0 0 .25rem; }
  p.lead { margin: 0 0 1.25rem; opacity: .8; }
  label { display: block; margin: .75rem 0 .25rem; font-size: .9rem; }
  input { width: 100%; box-sizing: border-box; padding: .6rem; border: 1px solid #8886; border-radius: 8px; font: inherit; }
  button { margin-top: 1.25rem; width: 100%; padding: .7rem; border: 0; border-radius: 8px; font: inherit; cursor: pointer; background: #2f5bd3; color: white; }
  button.secondary { background: transparent; color: inherit; border: 1px solid #8886; }
  button:disabled { opacity: .6; cursor: progress; }
  .error { color: #d33; min-height: 1.2em; margin-top: .75rem; }
  .muted { font-size: .85rem; opacity: .75; word-break: break-all; }
  ul { padding-left: 1.2rem; }
  .row { display: flex; gap: .75rem; } .row button { flex: 1; }
  a { color: inherit; }
`;

/** Wraps a page body in the shared shell and returns it with safe headers. */
export function htmlPage(title: string, body: (nonce: string) => string, status = 200): Response {
  // A fresh nonce per response: only our own inline script and style run.
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Stockroom</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body><main>${body(nonce)}</main></body>
</html>`;

  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        // The page's script only talks to our own /api/auth endpoints.
        "connect-src 'self'",
        "form-action 'self'",
        "base-uri 'none'",
        // Nobody may frame these pages: a framed consent page invites
        // clickjacking ("click here" over a hidden Approve button).
        "frame-ancestors 'none'",
      ].join("; "),
      "x-frame-options": "DENY",
      // The URL carries the signed OAuth request; don't leak it to other sites.
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
