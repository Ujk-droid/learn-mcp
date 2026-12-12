/**
 * Step 15: is a webhook callback URL safe to POST to?
 *
 * A webhook makes OUR Worker send a request to a URL a client chose. Left
 * unchecked, that is server-side request forgery (SSRF): "subscribe
 * http://169.254.169.254/..." would turn the server into a probe of
 * internal addresses. Cloudflare's network already refuses most private
 * addresses, but the step asks us not to rely on the platform, so we check
 * ourselves, at subscribe time AND again before every delivery (a DNS
 * name can point somewhere else later: DNS rebinding):
 *
 *   - https only, port 443, no user:password@ in the URL;
 *   - no local names (localhost, *.local, *.internal, single-label hosts);
 *   - every address the name resolves to (A and AAAA) must be public;
 *     an IP literal is checked the same way;
 *   - deliveries never follow redirects (publish.ts, redirect: "manual").
 *
 * Limitation, written down rather than hidden: a Worker's fetch() can't be
 * pinned to the address we checked, so a name that changes in the instant
 * between our lookup and Cloudflare's still could. The platform's own
 * blocking of private ranges is the second line for that window.
 */

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

/** Resolves a host name to its IP addresses (A and AAAA). Injected in tests. */
export type Resolver = (host: string) => Promise<string[]>;

const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan", ".intranet", ".corp"];

/** Shape checks that need no network: scheme, port, credentials, host name. */
export function checkUrlShape(raw: string): UrlCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "The callback URL isn't a valid URL." };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "The callback URL must use https://." };
  if (url.username || url.password) return { ok: false, reason: "The callback URL must not contain a user name or password." };
  if (url.port !== "" && url.port !== "443") return { ok: false, reason: "The callback URL must use the standard https port (443)." };
  if (raw.length > 2048) return { ok: false, reason: "The callback URL is too long (2048 characters at most)." };

  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const literal = ipLiteral(host);
  if (literal) {
    return isPublicIp(literal) ? { ok: true, url } : { ok: false, reason: "The callback URL points at a private or local address." };
  }
  if (host === "localhost" || !host.includes(".") || LOCAL_SUFFIXES.some((s) => host.endsWith(s))) {
    return { ok: false, reason: "The callback URL points at a local host name." };
  }
  return { ok: true, url };
}

/** The full check: the shape, then every address the host resolves to. */
export async function checkCallbackUrl(raw: string, resolve: Resolver = resolveWithDoh): Promise<UrlCheck> {
  const shape = checkUrlShape(raw);
  if (!shape.ok || ipLiteral(shape.url.hostname)) return shape;
  let addresses: string[];
  try {
    addresses = await resolve(shape.url.hostname);
  } catch {
    return { ok: false, reason: "The callback URL's host name couldn't be looked up." };
  }
  if (addresses.length === 0) return { ok: false, reason: "The callback URL's host name doesn't resolve to any address." };
  if (!addresses.every((a) => isPublicIp(a))) {
    return { ok: false, reason: "The callback URL's host name resolves to a private or local address." };
  }
  return shape;
}

/**
 * DNS over HTTPS (Cloudflare's public resolver, JSON API): a Worker has no
 * system resolver to ask. A and AAAA both, because the connection may use either.
 */
export async function resolveWithDoh(host: string): Promise<string[]> {
  const ask = async (type: "A" | "AAAA") => {
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      redirect: "manual",
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) throw new Error(`DNS lookup failed (${response.status})`);
    const body = (await response.json()) as { Status?: number; Answer?: { type: number; data: string }[] };
    // Status 0 = NOERROR; 3 = NXDOMAIN (no such name: no addresses).
    if (body.Status !== 0 && body.Status !== 3) throw new Error(`DNS lookup failed (status ${body.Status})`);
    const wanted = type === "A" ? 1 : 28; // CNAME answers (type 5) are followed by the resolver; skip them
    return (body.Answer ?? []).filter((a) => a.type === wanted).map((a) => a.data);
  };
  const [v4, v6] = await Promise.all([ask("A"), ask("AAAA")]);
  return [...v4, ...v6];
}

// ---- IP addresses -----------------------------------------------------------

/** The host as an IP address, or null if it's a name. URL keeps IPv6 in [brackets]. */
function ipLiteral(host: string): string | null {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (parseV4(bare) || parseV6(bare)) return bare;
  return null;
}

function parseV4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return null;
  const bytes = parts.map(Number);
  return bytes.every((b) => b <= 255) ? bytes : null;
}

/** The eight 16-bit groups of an IPv6 address (with :: and a trailing IPv4 expanded), or null. */
function parseV6(ip: string): number[] | null {
  if (!ip.includes(":") || !/^[0-9a-fA-F:.]+$/.test(ip)) return null;
  let tail: number[] = [];
  let text = ip;
  const lastColon = text.lastIndexOf(":");
  if (text.slice(lastColon + 1).includes(".")) {
    const v4 = parseV4(text.slice(lastColon + 1));
    if (!v4) return null;
    tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!];
    text = text.slice(0, lastColon + 1) + "0:0";
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const groups = (s: string) => (s === "" ? [] : s.split(":"));
  const head = groups(halves[0]!);
  const rest = halves.length === 2 ? groups(halves[1]!) : [];
  const missing = 8 - head.length - rest.length;
  if ((halves.length === 2 && missing < 1) || (halves.length === 1 && missing !== 0)) return null;
  const all = [...head, ...Array(Math.max(missing, 0)).fill("0"), ...rest];
  if (all.length !== 8 || !all.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  const words = all.map((g) => parseInt(g, 16));
  if (tail.length === 2) {
    words[6] = tail[0]!;
    words[7] = tail[1]!;
  }
  return words;
}

// IPv4 ranges that are not globally reachable (IANA special-purpose registry), as [first byte..., prefix bits].
const PRIVATE_V4: [number[], number][] = [
  [[0], 8], // "this network"
  [[10], 8], // private
  [[100, 64], 10], // carrier-grade NAT
  [[127], 8], // loopback
  [[169, 254], 16], // link-local (cloud metadata lives here)
  [[172, 16], 12], // private
  [[192, 0, 0], 24], // IETF protocol assignments
  [[192, 0, 2], 24], // documentation
  [[192, 88, 99], 24], // 6to4 relay
  [[192, 168], 16], // private
  [[198, 18], 15], // benchmarking
  [[198, 51, 100], 24], // documentation
  [[203, 0, 113], 24], // documentation
  [[224], 4], // multicast
  [[240], 4], // reserved, and 255.255.255.255
];

function inV4Range(bytes: number[], [prefix, bits]: [number[], number]): boolean {
  const value = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
  const base = (((prefix[0] ?? 0) << 24) | ((prefix[1] ?? 0) << 16) | ((prefix[2] ?? 0) << 8) | (prefix[3] ?? 0)) >>> 0;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (value & mask) === (base & mask);
}

/** Is this address globally reachable? Anything we can't parse is treated as NOT public. */
export function isPublicIp(ip: string): boolean {
  const v4 = parseV4(ip);
  if (v4) return !PRIVATE_V4.some((range) => inV4Range(v4, range));
  const v6 = parseV6(ip);
  if (!v6) return false;
  const [a, b] = [v6[0]!, v6[1]!];
  if (v6.every((w) => w === 0)) return false; // ::
  if (v6.slice(0, 7).every((w) => w === 0) && v6[7] === 1) return false; // ::1 loopback
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d): judge the IPv4 address inside.
  const embedded = [v6[6]! >> 8, v6[6]! & 255, v6[7]! >> 8, v6[7]! & 255].join(".");
  if (v6.slice(0, 5).every((w) => w === 0) && v6[5] === 0xffff) return isPublicIp(embedded);
  if (a === 0x64 && b === 0xff9b && v6.slice(2, 6).every((w) => w === 0)) return isPublicIp(embedded);
  if ((a & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
  if ((a & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((a & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (a === 0x2001 && b === 0x0db8) return false; // 2001:db8::/32 documentation
  if (a === 0x0100 && v6.slice(1, 4).every((w) => w === 0)) return false; // 100::/64 discard
  if (a === 0) return false; // the rest of ::/16 (old compatible forms): not global
  return true;
}
