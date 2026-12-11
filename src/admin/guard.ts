import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { formatHost, formatHostPort, isBindAllHost } from '@/hub/issuer.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

function safeParseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * Normalize an HTTP `Host` header (or URL `host`) by stripping the default
 * HTTP/HTTPS ports per RFC 7230. `localhost:80` and `localhost` are
 * equivalent identifiers for the same authority on plain HTTP.
 */
function normalizeHostHeader(host: string): string {
  if (host.endsWith(':80')) return host.slice(0, -3);
  if (host.endsWith(':443')) return host.slice(0, -4);
  return host;
}

export interface BuildAllowedHostsInput {
  listenHost: string;
  listenPort: number;
  publicUrl?: string | undefined;
}

/**
 * Builds the set of acceptable values for the HTTP `Host` header on admin
 * routes. Used to defend against DNS rebinding: an attacker's page resolves
 * a malicious hostname to 127.0.0.1, but the Host header carries that
 * hostname and gets rejected here.
 */
export function buildAdminAllowedHosts(input: BuildAllowedHostsInput): Set<string> {
  const allowed = new Set<string>();
  const portSuffix = `:${input.listenPort.toString()}`;

  if (!isBindAllHost(input.listenHost)) {
    allowed.add(formatHostPort(input.listenHost, input.listenPort));
    allowed.add(formatHost(input.listenHost));
  }
  if (LOOPBACK_HOSTS.has(input.listenHost) || isBindAllHost(input.listenHost)) {
    for (const lb of LOOPBACK_HOSTS) {
      allowed.add(`${lb}${portSuffix}`);
      allowed.add(lb);
    }
  }
  if (input.publicUrl) {
    const url = safeParseUrl(input.publicUrl);
    if (url) {
      allowed.add(url.host);
      allowed.add(url.hostname);
    }
  }
  return allowed;
}

/**
 * Matches exactly /admin and the /admin/<...> subtree. `startsWith('/admin')`
 * would also match sibling paths like `/administer` or `/admin-foo`.
 */
function isAdminPath(path: string | undefined): boolean {
  if (path === undefined) return false;
  return path === '/admin' || path.startsWith('/admin/');
}

/** Path component of a request URL with percent-escapes decoded. */
function decodedPath(url: string): string {
  const q = url.indexOf('?');
  const raw = q === -1 ? url : url.slice(0, q);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export interface AdminGuardOptions {
  allowedHosts: Set<string>;
  /**
   * Serve admin routes to clients that are not on this machine. Off by
   * default: the admin API has no login, and the Host allowlist only stops
   * browsers. Docker needs it on, because published-port traffic reaches the
   * container from the bridge gateway, not from loopback; there the host port
   * mapping (`-p 127.0.0.1:8095:8095`) is what keeps the admin API private.
   */
  allowRemote?: boolean;
  /**
   * The configured public URL. Its origin is accepted as same-origin too, for
   * a proxy that terminates TLS in front of dev-oidc: the browser's Origin is
   * then `https://…` while the request reaches dev-oidc over plain http.
   */
  publicUrl?: string | undefined;
}

export const ADMIN_ALLOW_REMOTE_ENV = 'DEV_OIDC_ADMIN_ALLOW_REMOTE';

/** Reads the remote-admin opt-in. Only an explicit yes turns it on. */
export function adminAllowRemoteFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[ADMIN_ALLOW_REMOTE_ENV]?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

/** 127.0.0.0/8, ::1, and IPv4 loopback seen through a dual-stack socket. */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false;
  const v4 = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
  return address === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

/**
 * Registers an `onRequest` hook that protects `/admin` and `/admin/...`
 * routes from other machines and from cross-origin attacks.
 *
 * - Other machines: unless `allowRemote` is set, the peer address must be
 *   loopback. Every header below is chosen by the client, so this is the only
 *   check a non-browser client on the network cannot get around.
 * - DNS rebinding: requires `Host` to be in `allowedHosts`.
 * - CSRF: rejects requests where `Sec-Fetch-Site` is cross-site/same-site,
 *   or where `Origin` (or, when it is absent, `Referer`) is not exactly this
 *   request's origin: scheme, host and port. A header that is present but
 *   does not parse is rejected too. Requests without either header, like
 *   curl's, are allowed.
 * - Clickjacking: every admin response forbids framing.
 *
 * OIDC routes (discovery, jwks, authorize, token, logout) are intentionally
 * not protected — RP SPAs need cross-origin access to them.
 */
export function registerAdminGuard(app: FastifyInstance, options: AdminGuardOptions): void {
  const { allowedHosts, allowRemote = false } = options;
  const publicOrigin = options.publicUrl ? safeParseUrl(options.publicUrl)?.origin : undefined;

  // oxlint-disable-next-line typescript/require-await -- Fastify handlers and hooks must stay async
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    // The router decodes percent-escapes before matching, so the raw URL is
    // not what decides which handler runs: `/%61dmin/api/profiles` reaches the
    // profile routes. Ask the router which route it matched, and also check the
    // decoded path so unmatched requests (CORS preflight's wildcard route, 404s)
    // under /admin are still covered.
    const isAdmin = isAdminPath(req.routeOptions.url) || isAdminPath(decodedPath(req.url));
    if (!isAdmin) return;

    // The admin UI edits config with a click, so no other page may frame it
    // (clickjacking). Set before the checks below so rejections carry them too.
    void reply.header('X-Frame-Options', 'DENY');
    void reply.header('Content-Security-Policy', "frame-ancestors 'none'");

    if (!allowRemote && !isLoopbackAddress(req.socket.remoteAddress)) {
      void reply.code(403).send({
        error: 'forbidden',
        error_description: `admin routes only answer clients on this machine; set ${ADMIN_ALLOW_REMOTE_ENV}=1 to allow others (the admin API has no login)`,
      });
      return;
    }

    const host = req.headers.host;
    if (!host || !allowedHosts.has(normalizeHostHeader(host))) {
      void reply
        .code(403)
        .send({ error: 'forbidden', error_description: 'host header not allowed' });
      return;
    }

    const fetchSite = req.headers['sec-fetch-site'];
    if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      void reply
        .code(403)
        .send({ error: 'forbidden', error_description: 'cross-site request rejected' });
      return;
    }

    // Presence, not truthiness: an empty Origin must not skip the check, and
    // Referer is consulted only when Origin is absent altogether.
    const claimed = req.headers.origin ?? req.headers.referer;
    if (claimed !== undefined) {
      const claimedOrigin = safeParseUrl(claimed)?.origin;
      // URL drops only the scheme's real default port, so `localhost:80` and
      // `http://localhost` compare equal while `http://localhost:443` does not.
      const ownOrigin = safeParseUrl(`${req.protocol}://${host}`)?.origin;
      const sameOrigin =
        claimedOrigin !== undefined &&
        claimedOrigin !== 'null' &&
        (claimedOrigin === ownOrigin || claimedOrigin === publicOrigin);
      if (!sameOrigin) {
        void reply.code(403).send({ error: 'forbidden', error_description: 'origin not allowed' });
        return;
      }
    }
  });
}
