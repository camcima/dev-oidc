import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { formatHost, formatHostPort, isBindAllHost } from '@/hub/issuer.js';
import { isLoopbackHostname } from '@/server/cors.js';

export const ADMIN_ALLOW_REMOTE_ENV = 'DEV_OIDC_ADMIN_ALLOW_REMOTE';
export const ADMIN_ALLOWED_HOSTS_ENV = 'DEV_OIDC_ADMIN_ALLOWED_HOSTS';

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
  /** Accept the publicUrl host whatever it is; set with `allowRemote`. */
  allowRemote?: boolean;
  /** Extra host names that reach dev-oidc from this machine only. */
  extraHosts?: readonly string[];
}

/** Reads the comma-separated host names that may serve the admin UI. */
export function adminAllowedHostsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env[ADMIN_ALLOWED_HOSTS_ENV] ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Builds the set of acceptable values for the HTTP `Host` header on admin
 * routes. Used to defend against DNS rebinding: an attacker's page resolves
 * a malicious hostname to 127.0.0.1, but the Host header carries that
 * hostname and gets rejected here.
 *
 * The publicUrl host is accepted only when it is a loopback name, is listed in
 * `extraHosts`, or remote access is allowed. Any other public name may belong
 * to a proxy or tunnel on this machine, whose remote clients all arrive from
 * loopback and so pass the peer-address check.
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
  const extraHosts = input.extraHosts ?? [];
  for (const name of extraHosts) {
    allowed.add(name);
    allowed.add(`${name}${portSuffix}`);
  }
  if (input.publicUrl) {
    const url = safeParseUrl(input.publicUrl);
    if (
      url &&
      (input.allowRemote || isLoopbackHostname(url.hostname) || extraHosts.includes(url.hostname))
    ) {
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
  /** Listed names; also the own addresses clients on this machine may use. */
  extraHosts?: readonly string[];
  /**
   * The configured public URL. Its origin is accepted as same-origin too, for
   * a proxy that terminates TLS in front of dev-oidc: the browser's Origin is
   * then `https://…` while the request reaches dev-oidc over plain http.
   */
  publicUrl?: string | undefined;
}

/** Reads the remote-admin opt-in. Only an explicit yes turns it on. */
export function adminAllowRemoteFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[ADMIN_ALLOW_REMOTE_ENV]?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

/** 127.0.0.0/8, ::1, and IPv4 loopback seen through a dual-stack socket. */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false;
  return address === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(unmapIpv4(address));
}

function unmapIpv4(address: string): string {
  return address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
}

/**
 * The address a client on this machine used when it connected to one of the
 * machine's own non-loopback addresses: both ends of the socket are then the
 * same. Only an address listed in `extraHosts` counts, because that client may
 * be a proxy relaying for someone else.
 */
function listedOwnAddress(
  socket: FastifyRequest['socket'],
  extraHosts: readonly string[],
): string | undefined {
  const { remoteAddress, localAddress } = socket;
  if (remoteAddress === undefined || remoteAddress !== localAddress) return undefined;
  const address = unmapIpv4(remoteAddress);
  return extraHosts.includes(address) || extraHosts.includes(formatHost(address))
    ? address
    : undefined;
}

// Any of these means a proxy relayed the request, so the peer address is the
// proxy's and says nothing about where the client is.
const FORWARDING_HEADERS = [
  'forwarded',
  'via',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-real-ip',
  'cf-connecting-ip',
] as const;

/**
 * Registers an `onRequest` hook that protects `/admin` and `/admin/...`
 * routes from other machines and from cross-origin attacks.
 *
 * - Other machines: unless `allowRemote` is set, the peer must be on this
 *   machine (loopback, or a listed address of this machine connecting to itself). Every
 *   header below is chosen by the client, so this is the only check a
 *   non-browser client on the network cannot get around.
 * - Proxies on this machine: unless `allowRemote` is set, a request carrying a
 *   forwarding header is refused, since its peer is the proxy, not the client.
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
  const { allowedHosts, allowRemote = false, extraHosts = [] } = options;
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

    const ownAddress = listedOwnAddress(req.socket, extraHosts);
    if (!allowRemote && ownAddress === undefined && !isLoopbackAddress(req.socket.remoteAddress)) {
      void reply.code(403).send({
        error: 'forbidden',
        error_description: `admin routes only answer clients on this machine; to use one of its own network addresses, list it in ${ADMIN_ALLOWED_HOSTS_ENV}; set ${ADMIN_ALLOW_REMOTE_ENV}=1 to allow others (the admin API has no login)`,
      });
      return;
    }

    if (!allowRemote && FORWARDING_HEADERS.some((name) => req.headers[name] !== undefined)) {
      void reply.code(403).send({
        error: 'forbidden',
        error_description: `admin routes do not answer requests relayed by a proxy; set ${ADMIN_ALLOW_REMOTE_ENV}=1 to allow them (the admin API has no login)`,
      });
      return;
    }

    const host = req.headers.host;
    // A listed own address is accepted on any port: the Host is then that
    // literal address, which DNS rebinding cannot forge.
    const isOwnAddress =
      host !== undefined &&
      ownAddress !== undefined &&
      safeParseUrl(`http://${host}`)?.hostname === formatHost(ownAddress);
    if (!host || !(isOwnAddress || allowedHosts.has(normalizeHostHeader(host)))) {
      void reply.code(403).send({
        error: 'forbidden',
        error_description: `host header not allowed; if this name reaches dev-oidc from this machine only, list it in ${ADMIN_ALLOWED_HOSTS_ENV}`,
      });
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
