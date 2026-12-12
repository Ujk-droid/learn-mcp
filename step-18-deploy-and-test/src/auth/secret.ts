/**
 * Checks BETTER_AUTH_SECRET before Better Auth uses it, and fails closed.
 *
 * The secret signs session cookies and the OAuth requests passed through the
 * sign-in and consent pages, so a guessable one would let someone forge them.
 * Better Auth itself only refuses a MISSING secret. A short one only gets a
 * warning in the logs, and its "this is the default secret" check depends on
 * detecting production, which it can't do reliably on Workers. So the Worker
 * refuses to start unless the secret is at least 32 characters long and isn't
 * the placeholder from .dev.vars.example. `openssl rand -base64 32` gives 44.
 */
const MIN_LENGTH = 32;
const KNOWN_PLACEHOLDERS = new Set([
  "replace-with-a-long-random-secret", // .dev.vars.example
  "better-auth-secret-12345678901234567890", // Better Auth's built-in default
]);

export function requireStrongSecret(secret: string | undefined): string {
  if (!secret || secret.length < MIN_LENGTH || KNOWN_PLACEHOLDERS.has(secret)) {
    // Never include the value itself in the message: it would end up in logs.
    throw new Error(
      `BETTER_AUTH_SECRET must be set to a random value of at least ${MIN_LENGTH} characters ` +
        "(generate one with `openssl rand -base64 32`).",
    );
  }
  return secret;
}
