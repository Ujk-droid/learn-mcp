import { env } from "cloudflare:workers";

/**
 * Step 20: the two things the server asks of Stripe, with fetch and Web
 * Crypto (no SDK, so nothing extra in the bundle):
 *
 *   createCheckoutSession   a Stripe-hosted payment page for one plan
 *   verifyStripeSignature   is this webhook really from Stripe?
 *
 * The ONLY reader of STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET (Wrangler
 * secrets; .dev.vars locally). TEST MODE ONLY: a live key is refused, so a
 * bootcamp server can never take a real payment.
 */

const secrets = env as unknown as { STRIPE_SECRET_KEY?: string; STRIPE_WEBHOOK_SECRET?: string };
const vars = env as unknown as { STRIPE_PRICE_TEAM?: string; STRIPE_PRICE_BUSINESS?: string };

export class BillingNotConfiguredError extends Error {
  override name = "BillingNotConfiguredError";
}

/** The test-mode secret key, or an error that names what's missing (never the value). */
function secretKey(): string {
  const key = secrets.STRIPE_SECRET_KEY;
  if (!key) throw new BillingNotConfiguredError("STRIPE_SECRET_KEY is not set");
  if (!/^(sk|rk)_test_/.test(key)) throw new BillingNotConfiguredError("STRIPE_SECRET_KEY is not a TEST-mode key; this server only runs Stripe in test mode");
  return key;
}

/** The Stripe price id for a paid plan (wrangler.jsonc vars, from scripts/stripe-setup.ts). */
export function priceFor(plan: "team" | "business"): string {
  const price = plan === "team" ? vars.STRIPE_PRICE_TEAM : vars.STRIPE_PRICE_BUSINESS;
  if (!price || !price.startsWith("price_")) throw new BillingNotConfiguredError(`No Stripe price is set for the ${plan} plan`);
  return price;
}

export interface CheckoutSession {
  id: string;
  url: string;
}

/**
 * Creates a subscription Checkout session for one plan. The company id goes
 * in client_reference_id and metadata for the Stripe dashboard ONLY: the
 * webhook never trusts them, it finds the company from our own record of
 * the session id (checkout_sessions in Neon).
 */
export async function createCheckoutSession(input: { orgId: string; plan: "team" | "business"; origin: string }): Promise<CheckoutSession> {
  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": priceFor(input.plan),
    "line_items[0][quantity]": "1",
    success_url: `${input.origin}/billing/done`,
    cancel_url: `${input.origin}/billing/cancelled`,
    client_reference_id: input.orgId,
    "metadata[plan]": input.plan,
  });
  const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${secretKey()}`, "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = (await response.json().catch(() => ({}))) as { id?: unknown; url?: unknown; error?: { type?: string } };
  if (!response.ok || typeof json.id !== "string" || typeof json.url !== "string") {
    // Stripe's error type only: its message can echo what we sent.
    throw new Error(`Stripe refused the checkout session (HTTP ${response.status}, ${json.error?.type ?? "no error type"})`);
  }
  return { id: json.id, url: json.url };
}

/** How old a signed webhook may be (Stripe's own default): stops a captured one being replayed later. */
const TOLERANCE_SECONDS = 300;

/**
 * Checks the Stripe-Signature header: an HMAC-SHA256 of "<t>.<raw body>"
 * with the endpoint's signing secret, compared in constant time, and a
 * timestamp no more than 5 minutes old. Any failure is just "false".
 */
export async function verifyStripeSignature(rawBody: string, header: string | null, now = Date.now()): Promise<boolean> {
  const secret = secrets.STRIPE_WEBHOOK_SECRET;
  if (!secret || !header) return false;
  const parts = header.split(",").map((p) => p.trim().split("=", 2) as [string, string]);
  const timestamp = Number(parts.find(([k]) => k === "t")?.[1]);
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!Number.isInteger(timestamp) || signatures.length === 0) return false;
  if (Math.abs(now / 1000 - timestamp) > TOLERANCE_SECONDS) return false;

  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${rawBody}`)));
  const expected = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  return signatures.some((candidate) => constantTimeEqual(candidate, expected));
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
