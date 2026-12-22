/**
 * Step 15: webhook deliveries in the Events spec's profile of Standard
 * Webhooks (https://github.com/standard-webhooks/standard-webhooks):
 *
 *   POST <callback url>
 *   content-type: application/json
 *   webhook-id: msg_...                 one id per message, the same on every retry
 *   webhook-timestamp: <unix seconds>   new on every attempt
 *   webhook-signature: v1,<base64 HMAC-SHA256(secret, id + "." + timestamp + "." + body)>
 *   X-MCP-Subscription-Id: sub_...      lets the receiver pick the right secret
 *
 * The CLIENT chooses the secret (whsec_ + base64 of 24 to 64 random bytes);
 * the server never makes one up. So only the receiver that asked can verify
 * our POSTs, and a forged POST from anyone else fails its check.
 */

const SECRET = /^whsec_([A-Za-z0-9+/]+={0,2})$/;

/** The secret's raw bytes, or null if it isn't a valid whsec_ value of 24 to 64 bytes. */
export function secretBytes(secret: string): Uint8Array | null {
  const match = SECRET.exec(secret);
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[1]!), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

const toBase64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

/** The webhook-signature header value for one attempt. */
export async function sign(secret: string, webhookId: string, timestamp: number, body: string): Promise<string> {
  const raw = secretBytes(secret);
  if (!raw) throw new Error("Invalid webhook secret"); // checked at subscribe time; never expected here
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${webhookId}.${timestamp}.${body}`));
  return `v1,${toBase64(mac)}`;
}

/** A fresh, header-safe message id: msg_<type>_<random> for control envelopes, msg_<random> for events. */
export function messageId(type?: "verification" | "terminated"): string {
  const random = crypto.randomUUID().replaceAll("-", "");
  return type ? `msg_${type}_${random}` : `msg_${random}`;
}

export type PostOutcome =
  | { ok: true; status: number; body: string }
  | { ok: false; retry: boolean; reason: "timeout" | "connection_refused" | "http_3xx" | "http_4xx" | "http_5xx"; status?: number };

/** How long one POST may take before it counts as failed (the spec suggests about 5 s). */
const POST_TIMEOUT_MS = 5_000;

/**
 * One signed POST. Never follows a redirect (a redirect could point at an
 * internal address the URL check never saw): a 3xx is a failed attempt.
 * 410 Gone and 413 Payload Too Large mean "don't retry this one" (the spec).
 */
export async function postSigned(
  url: string,
  subscriptionId: string,
  secret: string,
  webhookId: string,
  payload: unknown,
): Promise<PostOutcome> {
  const body = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await sign(secret, webhookId, timestamp, body),
        "x-mcp-subscription-id": subscriptionId,
      },
      body,
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { ok: false, retry: true, reason: timedOut ? "timeout" : "connection_refused" };
  }
  // Only the start of the body is kept (a challenge echo is tiny); never logged.
  const text = (await response.text()).slice(0, 1024);
  if (response.status >= 200 && response.status < 300) return { ok: true, status: response.status, body: text };
  if (response.status >= 300 && response.status < 400) return { ok: false, retry: true, reason: "http_3xx", status: response.status };
  if (response.status === 410 || response.status === 413) return { ok: false, retry: false, reason: "http_4xx", status: response.status };
  return { ok: false, retry: true, reason: response.status >= 500 ? "http_5xx" : "http_4xx", status: response.status };
}

/** Constant-time string comparison, for the verification challenge. */
export function sameText(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/**
 * The verification handshake (the spec's anti-flooding rule): before the
 * first delivery to a URL, POST a one-time challenge; the endpoint proves it
 * wants our deliveries by echoing it as {"challenge": "..."}.
 */
export async function verifyEndpoint(url: string, subscriptionId: string, secret: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const challenge = crypto.randomUUID();
  const outcome = await postSigned(url, subscriptionId, secret, messageId("verification"), { type: "verification", challenge });
  if (!outcome.ok) return { ok: false, reason: outcome.reason };
  let echoed: unknown;
  try {
    echoed = (JSON.parse(outcome.body) as { challenge?: unknown }).challenge;
  } catch {
    echoed = undefined;
  }
  return typeof echoed === "string" && sameText(echoed, challenge) ? { ok: true } : { ok: false, reason: "challenge_failed" };
}
