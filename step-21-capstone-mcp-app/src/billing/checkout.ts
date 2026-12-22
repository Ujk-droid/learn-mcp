import { env } from "cloudflare:workers";
import { forTenant } from "../db/client";
import { openUpgradeLink } from "../security/confirm";
import { loadAccess } from "../tenant/context";
import { createCheckoutSession } from "./stripe";

/**
 * Step 20: GET /billing/checkout?t=<sealed link>, opened in the BROWSER
 * (outside the chat) from an upgrade link or a URL-mode elicitation.
 *
 *   1. The seal must be intact and unexpired (src/security/confirm.ts).
 *   2. The user must STILL be a manager of that company, read from D1 now,
 *      not when the link was made: a demoted manager's old link is refused.
 *   3. The server creates the Checkout session for THAT company and records
 *      it in Neon (checkout_sessions), through forTenant, so the webhook can
 *      later find the company from the session id alone.
 *   4. A 303 redirect to Stripe's hosted page. Card details are only ever
 *      typed on Stripe's page, never in the chat or on this server.
 *
 * The plan changes only when Stripe's webhook says the payment completed.
 */

const RECORD_SESSION = `
  INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by)
  VALUES ($1, $2, $3, $4)`;

export async function handleCheckoutLink(request: Request): Promise<Response> {
  const token = new URL(request.url).searchParams.get("t") ?? "";
  const link = await openUpgradeLink(token);
  if (!link) return page(400, "This upgrade link isn't valid any more", "It may have expired (links last 15 minutes). Ask in the chat to upgrade again.");

  const access = await loadAccess(link.userId, link.orgId);
  if (!access.ok) return page(403, "You can't upgrade this company", access.message);
  if (access.access.role !== "manager") return page(403, "Only a company manager can upgrade", "Ask a manager of your company to upgrade the plan.");

  const tenant = { orgId: link.orgId, userId: link.userId, ...access.access };
  try {
    const session = await createCheckoutSession({ orgId: link.orgId, plan: link.plan, origin: env.BETTER_AUTH_URL });
    await forTenant(tenant, (tx) => tx.query(RECORD_SESSION, [session.id, link.plan, link.userId]));
    return Response.redirect(session.url, 303);
  } catch (error) {
    console.error("Checkout session failed", { orgId: link.orgId, name: error instanceof Error ? error.name : "unknown" });
    return page(503, "Checkout isn't available right now", "Nothing was charged. Try again in a few minutes, or tell your administrator.");
  }
}

/** After Stripe: the plan changes when Stripe tells the server, usually within seconds. */
export const checkoutDone = () =>
  page(200, "Thank you: payment received by Stripe", "Your plan changes as soon as Stripe confirms it to Stockroom, usually within a few seconds. Go back to the chat and ask: what's my plan?");
export const checkoutCancelled = () => page(200, "Checkout cancelled", "Nothing was charged and your plan is unchanged. You can close this tab.");

function page(status: number, title: string, text: string): Response {
  const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>Stockroom billing</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem}</style></head>` +
    `<body><h1>${escape(title)}</h1><p>${escape(text)}</p></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}
