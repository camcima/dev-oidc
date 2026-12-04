import { isIPv6 } from 'node:net';

export function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export function computeIssuer(input: { publicUrl: string; slug: string }): string {
  return `${stripTrailingSlash(input.publicUrl)}/${input.slug}`;
}

/**
 * Returns the path of a publicUrl that is not served from the root, or null.
 * dev-oidc mounts its routes at `/`, so an issuer like `https://host/idp`
 * advertises endpoints (`/idp/token`) that only resolve behind a reverse
 * proxy that strips the prefix. Proxy setups need this, so callers warn
 * rather than reject.
 */
export function publicUrlPathPrefix(publicUrl: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(publicUrl).pathname;
  } catch {
    return null;
  }
  return pathname === '/' || pathname === '' ? null : pathname;
}

/**
 * True when listening on `host` binds every interface. A literal list missed
 * equivalent spellings: Node treats an empty host as "any", the resolver reads
 * inet_aton forms such as `0` or `0x0` as 0.0.0.0, and `::ffff:0.0.0.0` is the
 * IPv4-mapped any-address. The WHATWG URL parser normalizes all of them.
 */
export function isBindAllHost(host: string): boolean {
  if (host === '') return true;
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  try {
    if (isIPv6(bare)) {
      const normalized = new URL(`http://[${bare}]`).hostname;
      return normalized === '[::]' || normalized === '[::ffff:0:0]';
    }
    return new URL(`http://${bare}`).hostname === '0.0.0.0';
  } catch {
    return false;
  }
}

/**
 * Builds a `host:port` URL authority, bracketing bare IPv6 hosts so the
 * result is a valid URL. `::1` becomes `[::1]:8095`; IPv4/hostname hosts and
 * already-bracketed IPv6 hosts pass through unchanged.
 */
export function formatHostPort(host: string, port: number): string {
  return `${formatHost(host)}:${port.toString()}`;
}

/** A host as it appears in a URL authority: bare IPv6 addresses get brackets. */
export function formatHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export function deriveDefaultPublicUrl(input: {
  host: string;
  port: number;
  tlsEnabled?: boolean;
}): string {
  const scheme = input.tlsEnabled ? 'https' : 'http';
  return `${scheme}://${formatHostPort(input.host, input.port)}`;
}

/**
 * Picks the host:port to use in the HTTPS redirect Location header.
 *
 * The HTTP→HTTPS hook fires before any host validation (OIDC routes are
 * intentionally not host-checked because relying parties hit them
 * cross-origin). Echoing `req.host` directly would let an attacker send a
 * Host header of `evil.com:443` and walk away with a `Location:
 * https://evil.com:443/...` response — open-redirect-shaped behavior, even
 * though dev-oidc is normally only reachable on a developer's loopback.
 *
 * Strategy:
 *   - If the request's Host header matches the configured publicUrl host or
 *     the listen host, redirect to that authority (preserves operator-chosen
 *     aliases like `idp.example.test:8095`).
 *   - Otherwise, fall back to the publicUrl host or listenHost:listenPort —
 *     values dev-oidc owns and trusts.
 *
 * A Host header without a port is never echoed as is: the client would read
 * `https://host/` as port 443, not the port dev-oidc listens on. It maps to
 * the listen host:port, or to the publicUrl authority when it names that.
 */
export function pickRedirectHost(input: {
  requestHost: string | undefined;
  publicUrl: string | undefined;
  listenHost: string;
  listenPort: number;
}): string {
  // Accepted Host header → authority to redirect to.
  const allowed = new Map<string, string>();
  if (!isBindAllHost(input.listenHost)) {
    const listenAuthority = formatHostPort(input.listenHost, input.listenPort);
    allowed.set(listenAuthority, listenAuthority);
    allowed.set(formatHost(input.listenHost), listenAuthority);
  }
  let publicHost: string | undefined;
  if (input.publicUrl) {
    try {
      const u = new URL(input.publicUrl);
      publicHost = u.host;
      allowed.set(u.host, u.host);
      allowed.set(u.hostname, u.host);
    } catch {
      // ignore unparseable publicUrl
    }
  }
  const matched = input.requestHost ? allowed.get(input.requestHost) : undefined;
  if (matched !== undefined) {
    return matched;
  }
  if (publicHost) return publicHost;
  return isBindAllHost(input.listenHost)
    ? formatHostPort('127.0.0.1', input.listenPort)
    : formatHostPort(input.listenHost, input.listenPort);
}

/**
 * If the user binds to all interfaces (0.0.0.0 / ::) without setting an
 * explicit publicUrl, the issuer would advertise an unreachable address and
 * relying parties would fail token verification (issuer mismatch). Refuse to
 * start with a clear error.
 */
export function requirePublicUrlOrSafeHost(input: { host: string; publicUrl?: string }): void {
  if (input.publicUrl) return;
  if (isBindAllHost(input.host)) {
    throw new Error(
      `dev-oidc: refusing to start with host "${input.host}" and no publicUrl. ` +
        `An issuer of "http://${input.host}:<port>/..." is not reachable by relying parties. ` +
        `Set --public-url <url> (legacy) or server.publicUrl in hub.json (hub mode).`,
    );
  }
}
