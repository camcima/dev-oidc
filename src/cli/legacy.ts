import { loadConfig } from '@/config/loader.js';
import { createDevOidcServer, type DevOidcServer } from '@/server.js';
import {
  formatHostPort,
  publicUrlPathPrefix,
  requirePublicUrlOrSafeHost,
  stripTrailingSlash,
} from '@/hub/issuer.js';
import { createLogger, type DevOidcLogger } from '@/logger.js';
import { loadTlsMaterial, type TlsMaterial } from '@/server/tls-loader.js';
import path from 'node:path';
import {
  defaultCertCacheDir,
  defaultTlsHostnames,
  expandTildePath,
  stripIpv6Brackets,
} from '@/shared/paths.js';

export interface LegacyStartOptions {
  configPath: string;
  port: number;
  host: string;
  publicUrl?: string;
  /** True when publicUrl came from DEV_OIDC_PUBLIC_URL, not --public-url. */
  publicUrlFromEnv?: boolean;
  logger?: DevOidcLogger;
  tls?: { mode: 'auto'; hostnames?: string[] } | { mode: 'byo'; cert: string; key: string };
}

export interface LegacyStartResult {
  server: DevOidcServer;
  port: number;
  host: string;
  issuer: string;
}

/**
 * With TLS on, an http publicUrl advertises an issuer that relying parties
 * reach only through the HTTPS redirect, and tokens then fail issuer
 * validation. The Docker image sets DEV_OIDC_PUBLIC_URL=http://localhost:8095
 * for the plain-HTTP default, so an env-supplied http URL is switched to
 * https (keeping its host and port, which still describe how clients reach
 * the container). An explicit --public-url is the operator's choice and is
 * kept, with a warning.
 */
function tlsAwarePublicUrl(options: LegacyStartOptions, logger: DevOidcLogger): string | undefined {
  const { publicUrl } = options;
  if (options.tls === undefined || publicUrl === undefined) return publicUrl;
  if (!/^http:/i.test(publicUrl)) return publicUrl;
  if (options.publicUrlFromEnv) {
    const upgraded = `https:${publicUrl.slice('http:'.length)}`;
    logger.warn(
      { publicUrl: upgraded, envPublicUrl: publicUrl },
      'DEV_OIDC_PUBLIC_URL is http, but TLS is enabled; advertising https instead. ' +
        'Set DEV_OIDC_PUBLIC_URL or --public-url to an https URL to silence this warning',
    );
    return upgraded;
  }
  logger.warn(
    { publicUrl },
    '--public-url is http, but TLS is enabled; the advertised issuer will not match the ' +
      'HTTPS listener unless a proxy in front of dev-oidc serves plain HTTP',
  );
  return publicUrl;
}

export async function startLegacy(options: LegacyStartOptions): Promise<LegacyStartResult> {
  const logger = options.logger ?? createLogger();
  const publicUrl = tlsAwarePublicUrl(options, logger);
  requirePublicUrlOrSafeHost({ host: options.host, publicUrl });
  const pathPrefix = publicUrl ? publicUrlPathPrefix(publicUrl) : null;
  if (pathPrefix !== null) {
    logger.warn(
      { publicUrl, path: pathPrefix },
      'publicUrl has a path, but dev-oidc serves its routes at the root; the advertised ' +
        'endpoints only work behind a reverse proxy that strips this prefix',
    );
  }
  const config = await loadConfig(options.configPath);

  let tlsMaterial: TlsMaterial | undefined;
  if (options.tls) {
    const cwd = process.cwd();
    const resolveCliPath = (raw: string): string => {
      const expanded = expandTildePath(raw);
      return path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded);
    };
    const tlsConfig =
      options.tls.mode === 'byo'
        ? {
            cert: resolveCliPath(options.tls.cert),
            key: resolveCliPath(options.tls.key),
          }
        : { hostnames: options.tls.hostnames };
    tlsMaterial = await loadTlsMaterial({
      config: tlsConfig,
      cacheDir: defaultCertCacheDir(),
      defaultHostnames: defaultTlsHostnames(options.host, publicUrl),
    });
  }

  const scheme = tlsMaterial ? 'https' : 'http';
  const issuer = stripTrailingSlash(
    publicUrl ?? `${scheme}://${formatHostPort(options.host, options.port)}`,
  );
  const server = await createDevOidcServer({
    config,
    configFilePath: options.configPath,
    issuer,
    listenHost: options.host,
    listenPort: options.port,
    publicUrl,
    logger,
    tls: tlsMaterial,
  });
  try {
    await server.app.listen({ port: options.port, host: stripIpv6Brackets(options.host) });
  } catch (error) {
    // The config watcher is already running; leaving it (and the app) open
    // after a failed listen keeps the process alive with nothing to serve.
    await server.close();
    throw error;
  }
  return { server, port: options.port, host: options.host, issuer };
}
