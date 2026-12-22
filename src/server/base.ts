import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { RequestListener, Server as HttpServer } from 'node:http';
import { isIP } from 'node:net';
import type { TLSSocket } from 'node:tls';
import httpolyglot from '@httptoolkit/httpolyglot';
import cors from '@fastify/cors';
import formbody from '@fastify/formbody';
import {
  ADMIN_ALLOW_REMOTE_ENV,
  adminAllowedHostsFromEnv,
  adminAllowRemoteFromEnv,
  buildAdminAllowedHosts,
  isLoopbackAddress,
  registerAdminGuard,
} from '@/admin/guard.js';
import { isBindAllHost, pickRedirectHost } from '@/hub/issuer.js';
import type { ActiveTenantState } from '@/hub/tenant-state.js';
import type { DevOidcLogger } from '@/logger.js';
import { buildDiscoveryDocument, type DiscoveryDocument } from '@/oidc/discovery.js';
import { createCorsOriginDelegate, isLoopbackHostname } from '@/server/cors.js';
import { stripIpv6Brackets } from '@/shared/paths.js';
import type { TlsMaterial } from '@/server/tls-loader.js';

export interface BaseAppOptions {
  logger: DevOidcLogger;
  /** Listen address, used for the admin Host allowlist and TLS redirects. */
  listenHost: string;
  listenPort: number;
  /** The explicitly configured public URL, when there is one. */
  publicUrl?: string | undefined;
  tls?: TlsMaterial | undefined;
  /** Consulted per request so hot-reloaded config takes effect immediately. */
  corsOrigins: () => Set<string>;
  /**
   * Serve admin routes to non-loopback clients. Defaults to
   * DEV_OIDC_ADMIN_ALLOW_REMOTE, which the Docker image sets.
   */
  adminAllowRemote?: boolean | undefined;
}

// Query parameters that carry a token, code or secret. /logout legitimately
// receives an ID token this way, and the request log records every URL.
const SECRET_QUERY_PARAMS =
  /([?&](?:id_token_hint|access_token|refresh_token|client_secret|code|code_verifier)=)[^&]*/g;

/** Fastify's own request serializer, with secrets masked in the URL. */
function serializeRequest(req: FastifyRequest): Record<string, unknown> {
  return {
    method: req.method,
    url: req.url.replace(SECRET_QUERY_PARAMS, '$1[redacted]'),
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket.remotePort,
  };
}

/**
 * Longest path parameter the router accepts. Profile ids have no length limit
 * in the config, and Fastify's default of 100 made longer ones uneditable.
 */
const MAX_PARAM_LENGTH = 4096;

/** Host names warned about before the log goes quiet; clients choose them. */
const MAX_HOST_WARNINGS = 20;

/**
 * Warns when an OIDC route is reached under a name dev-oidc does not know.
 * That is how DNS rebinding looks: a page on another site points its own name
 * at this machine and becomes same-origin with the login page. It is also how
 * a container name such as `dev-oidc:8095` looks, so the request is served.
 * An IP address or loopback name cannot be rebound and never warns.
 */
function registerHostWarning(app: FastifyInstance, options: BaseAppOptions): void {
  const known = new Set([options.listenHost.toLowerCase()]);
  if (options.publicUrl) known.add(new URL(options.publicUrl).hostname);
  const warned = new Set<string>();

  // oxlint-disable-next-line typescript/require-await -- Fastify handlers and hooks must stay async
  app.addHook('onRequest', async (req) => {
    let host: string;
    try {
      host = new URL(`http://${req.headers.host ?? ''}`).hostname;
    } catch {
      return;
    }
    if (known.has(host) || warned.has(host) || warned.size >= MAX_HOST_WARNINGS) return;
    if (isLoopbackHostname(host) || isIP(stripIpv6Brackets(host)) !== 0) return;
    warned.add(host);
    options.logger.warn(
      { host },
      'request for a host name that is neither local nor the publicUrl; if you did not expect ' +
        'this name, a web page may be trying to reach dev-oidc through DNS rebinding',
    );
  });
}

/**
 * Builds the Fastify instance shared by both run modes: TLS multiplexing, the
 * HTTP→HTTPS redirect, the admin guard, CORS and form-body parsing.
 *
 * Legacy and hub mode previously carried byte-identical copies of all of this,
 * including the explanatory comments. Keeping one copy is what stops the two
 * modes drifting apart as either grows.
 */
export async function createBaseApp(options: BaseAppOptions): Promise<FastifyInstance> {
  const { tls } = options;

  // httpolyglot.createServer returns a net.Server that proxies HTTP/HTTPS/HTTP2
  // requests through the same handler. Fastify's serverFactory expects an
  // http.Server-shaped value; the multiplexer is structurally compatible at
  // runtime (it forwards request/response events), so we narrow with a cast and
  // pin Fastify's RawServer generic to http.Server to match.
  const app = Fastify<HttpServer>({
    loggerInstance: options.logger.child({}, { serializers: { req: serializeRequest } }),
    routerOptions: { maxParamLength: MAX_PARAM_LENGTH },
    ...(tls && {
      serverFactory: (handler: RequestListener): HttpServer =>
        httpolyglot.createServer(
          { tls: { cert: tls.cert, key: tls.key } },
          handler,
        ) as unknown as HttpServer,
    }),
  });

  if (tls) {
    app.addHook('onRequest', async (req, reply) => {
      const socket = req.socket as TLSSocket;
      if (!socket.encrypted) {
        // Don't echo arbitrary Host headers — `pickRedirectHost` validates
        // against an allowlist (publicUrl host, listen host:port) before
        // accepting `req.host`, falling back to a value dev-oidc owns.
        const host = pickRedirectHost({
          requestHost: req.host,
          publicUrl: options.publicUrl,
          listenHost: options.listenHost,
          listenPort: options.listenPort,
        });
        const target = `https://${host}${req.url}`;
        // 308 rather than 301: 301 lets clients rewrite POST to GET, which
        // silently turned a misconfigured POST /token into a GET.
        await reply.code(308).header('Location', target).send();
      }
    });
  }

  const adminAllowRemote = options.adminAllowRemote ?? adminAllowRemoteFromEnv();
  const extraHosts = adminAllowedHostsFromEnv();
  registerAdminGuard(app, {
    allowedHosts: buildAdminAllowedHosts({
      listenHost: options.listenHost,
      listenPort: options.listenPort,
      publicUrl: options.publicUrl,
      allowRemote: adminAllowRemote,
      extraHosts,
    }),
    allowRemote: adminAllowRemote,
    extraHosts,
    publicUrl: options.publicUrl,
  });
  registerHostWarning(app, options);
  const listensBeyondLoopback =
    isBindAllHost(options.listenHost) ||
    !(isLoopbackAddress(options.listenHost) || options.listenHost === 'localhost');
  if (adminAllowRemote && listensBeyondLoopback) {
    // Inside a container dev-oidc cannot see how the port is published, so
    // say what keeps the admin API private rather than guessing.
    options.logger.warn(
      `admin routes have no login and ${ADMIN_ALLOW_REMOTE_ENV} lets any client that can reach this port use them; ` +
        'in Docker, publish the port on loopback only (-p 127.0.0.1:8095:8095)',
    );
  }

  await app.register(cors, {
    origin: createCorsOriginDelegate(options.corsOrigins),
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  });
  await app.register(formbody);

  return app;
}

/**
 * The discovery document for one tenant. `token_endpoint_auth_methods_supported`
 * depends on whether any client actually holds a secret, so it is derived from
 * the live config rather than fixed at startup.
 */
export function buildTenantDiscovery(tenant: ActiveTenantState): DiscoveryDocument {
  const config = tenant.runtime.get();
  const hasSecretClient = config.clients.some((c) => c.clientSecret !== undefined);
  const authMethods: ('none' | 'client_secret_post' | 'client_secret_basic')[] = hasSecretClient
    ? ['none', 'client_secret_post', 'client_secret_basic']
    : ['none'];
  return buildDiscoveryDocument({
    issuer: tenant.issuer,
    signingAlg: tenant.keyMaterial.alg,
    authMethods,
    subjectClaim: config.subjectClaim,
  });
}
