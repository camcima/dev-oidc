import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { configuredOrigins } from '@/server/cors.js';
import { buildTenantDiscovery, createBaseApp } from '@/server/base.js';
import path from 'node:path';
import { createLogger, type DevOidcLogger } from '@/logger.js';
import { defaultCertCacheDir, defaultTlsHostnames, expandTildePath } from '@/shared/paths.js';
import { loadHubConfig } from '@/hub/loader.js';
import { watchHubConfig, type HubConfigWatcher } from '@/hub/watcher.js';
import { loadTlsMaterial, type TlsMaterial } from '@/server/tls-loader.js';
import { createTenantRegistry, type TenantRegistry } from '@/hub/registry.js';
import { canonicalize } from '@/config/runtime.js';
import {
  deriveDefaultPublicUrl,
  publicUrlPathPrefix,
  requirePublicUrlOrSafeHost,
} from '@/hub/issuer.js';
import { isReservedSlug, SLUG_REGEX, type HubConfig } from '@/hub/schema.js';
import type { ActiveTenantState, ErrorTenantState, TenantState } from '@/hub/tenant-state.js';
import { registerAuthorize } from '@/oidc/authorize.js';
import { registerComplete } from '@/oidc/complete.js';
import { registerToken } from '@/oidc/token.js';
import { registerLogout } from '@/oidc/logout.js';
import { registerUserInfo } from '@/oidc/userinfo.js';
import { renderHubDashboard, type DashboardTenant } from '@/admin/dashboard.js';
import { renderAdminPage } from '@/admin/page.js';
import { registerProfilesRoutes } from '@/admin/profiles-routes.js';
import { createEventsEmitter, registerEventsRoute } from '@/admin/events.js';
import { html, type Html, renderToString } from '@/shared/html.js';

export interface CreateHubServerOptions {
  hubConfigPath: string;
  logger?: DevOidcLogger;
}

export interface HubServer {
  app: FastifyInstance;
  registry: TenantRegistry;
  hubConfig: HubConfig;
  /** The publicUrl in effect: hub.json's, or the TLS-aware default. */
  publicUrl: string;
  close: () => Promise<void>;
}

function resolveTenant(
  registry: TenantRegistry,
  slug: string,
):
  | { kind: 'ok'; tenant: ActiveTenantState }
  | { kind: 'not-found' }
  | { kind: 'error'; tenant: ErrorTenantState } {
  if (!SLUG_REGEX.test(slug)) return { kind: 'not-found' };
  if (isReservedSlug(slug)) return { kind: 'not-found' };
  const tenant = registry.get(slug);
  if (!tenant) return { kind: 'not-found' };
  if (tenant.status === 'error') return { kind: 'error', tenant };
  return { kind: 'ok', tenant };
}

function toDashboardTenant(t: TenantState): DashboardTenant {
  if (t.status === 'active') {
    return {
      slug: t.slug,
      status: 'active',
      issuer: t.issuer,
      configPath: t.configPath,
      profileCount: t.runtime.get().profiles.length,
      lastError: null,
    };
  }
  return {
    slug: t.slug,
    status: 'error',
    issuer: null,
    configPath: t.configPath,
    profileCount: null,
    lastError: t.lastError,
  };
}

export async function createHubServer(options: CreateHubServerOptions): Promise<HubServer> {
  const logger = options.logger ?? createLogger();
  const hubConfig = await loadHubConfig(options.hubConfigPath);
  // In hub mode, `hub.json`'s `server.publicUrl` is the only source of truth.
  // We deliberately do NOT consult DEV_OIDC_PUBLIC_URL here:
  //   - The published Docker image sets DEV_OIDC_PUBLIC_URL=http://localhost:8095
  //     so the *legacy* default CMD boots out of the box.
  //   - Reading that env var here would override the scheme-aware default
  //     when `server.tls` is set without `server.publicUrl`, advertising an
  //     `http://` issuer for an HTTPS listener — a regression of CHANGELOG
  //     0.3.1's TLS issuer fix. Hub operators put `server.publicUrl` in
  //     hub.json instead.
  const configPublicUrl = hubConfig.server.publicUrl;
  requirePublicUrlOrSafeHost({
    host: hubConfig.server.host,
    publicUrl: configPublicUrl,
  });
  const pathPrefix = configPublicUrl ? publicUrlPathPrefix(configPublicUrl) : null;
  if (pathPrefix !== null) {
    logger.warn(
      { publicUrl: configPublicUrl, path: pathPrefix },
      'publicUrl has a path, but dev-oidc serves its routes at the root; the advertised ' +
        'endpoints only work behind a reverse proxy that strips this prefix',
    );
  }
  const tlsEnabled = hubConfig.server.tls !== undefined;
  if (tlsEnabled && configPublicUrl !== undefined && /^http:/i.test(configPublicUrl)) {
    logger.warn(
      { publicUrl: configPublicUrl },
      'server.publicUrl is http, but TLS is enabled; the advertised issuers will not match the ' +
        'HTTPS listener unless a proxy in front of dev-oidc serves plain HTTP',
    );
  }
  const publicUrl =
    configPublicUrl ??
    deriveDefaultPublicUrl({
      host: hubConfig.server.host,
      port: hubConfig.server.port,
      tlsEnabled,
    });

  const hubConfigDir = path.dirname(path.resolve(options.hubConfigPath));
  let tlsMaterial: TlsMaterial | undefined;
  if (hubConfig.server.tls !== undefined) {
    const tls = hubConfig.server.tls;
    const resolveHubPath = (raw: string): string => {
      const expanded = expandTildePath(raw);
      return path.isAbsolute(expanded) ? expanded : path.resolve(hubConfigDir, expanded);
    };
    const tlsConfig =
      tls.cert !== undefined && tls.key !== undefined
        ? {
            cert: resolveHubPath(tls.cert),
            key: resolveHubPath(tls.key),
          }
        : { hostnames: tls.hostnames };
    tlsMaterial = await loadTlsMaterial({
      config: tlsConfig,
      cacheDir: defaultCertCacheDir(),
      defaultHostnames: defaultTlsHostnames(hubConfig.server.host, configPublicUrl),
    });
    logger.info({ caroot: process.env.CAROOT ?? '(default)' }, 'TLS enabled for hub mode');
  }

  const registry = createTenantRegistry({ publicUrl, logger });
  // Tenant watchers start in reconcile and the hub.json watcher right after,
  // so a later failure (invalid TLS material, for one) must stop them, or
  // they keep the process alive with nothing to serve.
  let watcher: HubConfigWatcher | null = null;
  // The server block the process is running with, and the one hub.json held
  // at the last reload. Comparing every reload with the startup snapshot alone
  // repeated the restart warning on each later reload, register and
  // unregister included, once a single real edit had been made.
  const runningServer = canonicalize(hubConfig.server);
  let lastSeenServer = runningServer;
  try {
    await registry.reconcile(hubConfig.tenants);

    watcher = await watchHubConfig(options.hubConfigPath, {
      onReload: (cfg) => {
        // None of the `server.*` keys (host, port, publicUrl, tls) take effect
        // without a process restart. Warn once per edit, so an operator who
        // tweaks them doesn't think hot-reload picked it up; reverting to the
        // running values needs no restart and stays quiet.
        const seen = canonicalize(cfg.server);
        if (seen !== lastSeenServer && seen !== runningServer) {
          logger.warn(
            { running: hubConfig.server, onDisk: cfg.server },
            'server config changed; restart required for changes to take effect',
          );
        }
        lastSeenServer = seen;
        registry
          .reconcile(cfg.tenants)
          .catch((err: unknown) => logger.warn({ err }, 'reconcile failed'));
      },
      onError: (err) => logger.warn({ err }, 'hub config reload failed'),
    });

    const app = await createBaseApp({
      logger,
      listenHost: hubConfig.server.host,
      listenPort: hubConfig.server.port,
      publicUrl: configPublicUrl,
      tls: tlsMaterial,
      corsOrigins: () =>
        configuredOrigins(
          registry
            .list()
            .filter((t) => t.status === 'active')
            .map((t) => t.runtime.get()),
          publicUrl,
        ),
    });

    // Tied to the app, so closing it directly does not leave the watchers
    // keeping the process alive.
    app.addHook('onClose', async () => {
      await watcher?.close();
      await registry.closeAll();
    });

    const getTenant = (req: FastifyRequest): ActiveTenantState => {
      return (req as FastifyRequest & { tenant: ActiveTenantState }).tenant;
    };

    // oxlint-disable-next-line typescript/require-await -- Fastify handlers and hooks must stay async
    const tenantPreHandler = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
      const slug = (req.params as { slug?: string }).slug;
      if (!slug) {
        void reply.code(404).send({ error: 'not_found' });
        return;
      }
      const result = resolveTenant(registry, slug);
      if (result.kind === 'not-found') {
        void reply.code(404).send({ error: 'not_found' });
        return;
      }
      if (result.kind === 'error') {
        // The error itself names files on the developer's machine. These routes
        // skip the admin guard, so it stays in the log and the admin dashboard.
        void reply.code(503).send({
          error: 'service_unavailable',
          error_description: `tenant "${slug}" failed to load; see the dev-oidc log or the admin dashboard`,
        });
        return;
      }
      (req as FastifyRequest & { tenant: ActiveTenantState }).tenant = result.tenant;
    };

    // Register all slug-scoped routes inside a Fastify scope so the
    // pre-handler applies only to these routes, not to the root '/'.
    await app.register(
      // oxlint-disable-next-line typescript/require-await -- Fastify handlers and hooks must stay async
      async (scope) => {
        scope.addHook('preHandler', tenantPreHandler);

        // oxlint-disable-next-line typescript/require-await -- Fastify handlers and hooks must stay async
        scope.get('/:slug/.well-known/openid-configuration', async (req) =>
          buildTenantDiscovery(getTenant(req)),
        );

        // oxlint-disable-next-line typescript/require-await -- Fastify handlers and hooks must stay async
        scope.get('/:slug/.well-known/jwks.json', async (req) => getTenant(req).jwks);

        registerAuthorize(scope, {
          getTenant,
          pathPrefix: '/:slug',
          adminPath: (slug) => `/admin/${slug}`,
        });
        registerComplete(scope, { getTenant, pathPrefix: '/:slug' });
        registerToken(scope, { getTenant, pathPrefix: '/:slug' });
        registerLogout(scope, { getTenant, pathPrefix: '/:slug' });
        registerUserInfo(scope, { getTenant, pathPrefix: '/:slug' });
      },
      { prefix: '' },
    );

    // Wire registry events → admin SSE emitter. Any of these registry events
    // surfaces to dashboard clients as a single config-changed signal,
    // prompting the dashboard to refetch.
    const eventsEmitter = createEventsEmitter();
    const forwardConfigChange = ({ slug }: { slug: string }): void =>
      eventsEmitter.emit({ type: 'config-changed', slug });
    registry.events.on('profilesChanged', forwardConfigChange);
    registry.events.on('added', forwardConfigChange);
    registry.events.on('removed', forwardConfigChange);
    // statusChanged covers the two cases the others miss: a tenant replaced in
    // place (same slug, new configPath) and one flipping between active and
    // error. Without it the dashboard would keep showing stale rows.
    registry.events.on('statusChanged', forwardConfigChange);

    // Admin dashboard.
    app.get('/admin', async (_req, reply) => {
      const tenants = registry.list().map(toDashboardTenant);
      return reply
        .code(200)
        .type('text/html; charset=utf-8')
        .send(renderHubDashboard({ publicUrl, tenants }));
    });

    // Tenant summary JSON endpoint.
    // oxlint-disable-next-line typescript/require-await -- Fastify handlers and hooks must stay async
    app.get('/admin/api/tenants', async () => registry.list().map(toDashboardTenant));

    // SSE events stream.
    registerEventsRoute(app, { emitter: eventsEmitter });

    // Per-tenant admin page.
    app.get('/admin/:slug', async (req, reply) => {
      const slug = (req.params as { slug: string }).slug;
      const tenant = registry.get(slug);
      if (!tenant) {
        return reply.code(404).send({ error: 'not_found' });
      }
      if (tenant.status === 'error') {
        const errorPage = renderToString(
          html`<!doctype html>
            <html>
              <body>
                <h1>Tenant "${slug}" error</h1>
                <pre>${tenant.lastError}</pre>
              </body>
            </html>`,
        );
        return reply.code(503).type('text/html; charset=utf-8').send(errorPage);
      }
      return reply
        .code(200)
        .type('text/html; charset=utf-8')
        .send(renderAdminPage({ config: tenant.runtime.get(), slug: tenant.slug }));
    });

    // Per-tenant profile CRUD under /admin/api/:slug/...
    await app.register(
      // oxlint-disable-next-line typescript/require-await -- Fastify handlers and hooks must stay async
      async (scope) => {
        scope.addHook('preHandler', tenantPreHandler);

        registerProfilesRoutes(scope, {
          getTenant,
          pathPrefix: '/admin/api/:slug',
        });
      },
      { prefix: '' },
    );

    // Root landing page enumerating tenants.
    app.get('/', async (_req, reply) => {
      return reply
        .code(200)
        .type('text/html; charset=utf-8')
        .send(renderHubLanding({ publicUrl, tenants: registry.list() }));
    });

    return {
      app,
      registry,
      hubConfig,
      publicUrl,
      close: async () => {
        await app.close();
      },
    };
  } catch (error) {
    await watcher?.close();
    await registry.closeAll();
    throw error;
  }
}

function renderHubLanding(input: { publicUrl: string; tenants: readonly TenantState[] }): string {
  const items: Html[] =
    input.tenants.length === 0
      ? [html`<li>(none)</li>`]
      : input.tenants.map(
          (t) =>
            html`<li>
              <code>${t.slug}</code> —
              <a href="/${encodeURIComponent(t.slug)}/.well-known/openid-configuration"
                >discovery</a
              >
              — status: ${t.status}
            </li>`,
        );
  return renderToString(
    html`<!doctype html>
      <html>
        <head>
          <meta charset="utf-8" />
          <title>dev-oidc Hub</title>
        </head>
        <body>
          <h1>dev-oidc Hub</h1>
          <p>Public URL: <code>${input.publicUrl}</code></p>
          <h2>Tenants (${input.tenants.length})</h2>
          <ul>
            ${items}
          </ul>
          <p>Run <code>dev-oidc register &lt;path&gt;</code> to mount a project.</p>
        </body>
      </html>`,
  );
}
