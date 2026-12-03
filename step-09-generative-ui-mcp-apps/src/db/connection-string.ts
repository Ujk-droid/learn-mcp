/**
 * Makes the Neon connection string ask for the strongest TLS check, without
 * you editing the string you copied from the Neon console.
 *
 * Neon's strings say `sslmode=require`. Today `pg` treats require as
 * `verify-full` (encrypt, check Neon's certificate AND that it was issued for
 * this host) and prints a warning, because from pg 9 `require` will only
 * encrypt, without checking who is on the other end. Saying verify-full
 * explicitly keeps today's protection and silences the warning.
 *
 * Modes that would allow an unencrypted connection are refused: the string
 * carries a database password and every row we read.
 *
 * Shared by the Worker (src/db/client.ts) and the Node scripts, so it must not
 * import anything Workers-only.
 */
export function withVerifiedTls(connectionString: string): string {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    // Don't echo the string: it contains the password.
    throw new Error("DATABASE_URL is not a valid postgresql:// connection string.");
  }

  const mode = url.searchParams.get("sslmode");
  // Step 08: one exception, for a throwaway database on this same machine
  // (CI's pgvector container): no TLS when the string asks for none AND the
  // host is local. Nothing crosses a network, so there is nothing to encrypt.
  // Every other host still gets verify-full.
  if (mode === "disable" && (url.hostname === "localhost" || url.hostname === "127.0.0.1")) return url.toString();
  if (mode === "disable" || mode === "allow") {
    throw new Error(`DATABASE_URL has sslmode=${mode}, which can connect without encryption. Use sslmode=require or verify-full.`);
  }
  url.searchParams.set("sslmode", "verify-full");
  return url.toString();
}
