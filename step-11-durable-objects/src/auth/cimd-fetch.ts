import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { isPublicRoutableHost } from "@better-auth/core/utils/host";

/**
 * The network transport for Client ID Metadata Documents (CIMD) on Workers.
 *
 * With CIMD, a client such as Claude identifies itself with an HTTPS URL
 * (its client_id), and our auth server fetches that URL to read the client's
 * name and redirect URIs. That means a stranger chooses a URL our server will
 * fetch: the classic setup for server-side request forgery (SSRF), where the
 * URL points at something private, such as a cloud metadata service.
 *
 * Better Auth's bundled transport (@better-auth/cimd/node) defends against
 * that by resolving DNS once and pinning the connection to the checked
 * address. It needs Node's raw sockets, which Workers don't have, and a
 * Worker's fetch() can't be pinned to an IP address. So on Workers we do this:
 *
 * 1. HTTPS only, and the host must be public by name: no IP literals in
 *    private, loopback or link-local ranges, no `localhost`, no
 *    `metadata.google.internal` (Better Auth's own syntactic check).
 * 2. Never follow redirects, so a public URL can't bounce us somewhere else.
 *    The redirect response is returned as is, and Better Auth rejects it.
 *
 * What we can't do here is stop a public name that RESOLVES to a private
 * address (DNS rebinding). That matters much less on Workers than on a VM:
 * a Worker's outbound fetch leaves from Cloudflare's network to the public
 * Internet, and this Worker isn't bound to any private network (no Tunnel or
 * VPC binding), so there's no internal service for such a request to reach.
 * If you ever bind a private network to this Worker, revisit this file.
 */
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());

  if (url.protocol !== "https:") {
    throw new TypeError(`Client metadata must be fetched over HTTPS, not ${url.protocol}`);
  }
  if (!isPublicRoutableHost(url.hostname)) {
    throw new TypeError(`Refusing to fetch client metadata from a non-public host: ${url.hostname}`);
  }

  // Better Auth passes its own timeout signal in `init`; keep it, and
  // force manual redirects whatever the caller asked for.
  return fetch(input, { ...init, redirect: "manual" });
};
