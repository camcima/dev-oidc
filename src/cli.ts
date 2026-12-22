#!/usr/bin/env node
import { parseArgs } from 'node:util';
import packageJson from '../package.json' with { type: 'json' };
import { startLegacy, type LegacyStartOptions } from '@/cli/legacy.js';
import { runList, runRegister, runUnregister } from '@/cli/hub-commands.js';
import { defaultHubConfigPath } from '@/hub/loader.js';
import { createLogger } from '@/logger.js';
import { TlsConfigurationError } from '@/server/tls-loader.js';
import { isValidListenHost, isValidTlsHostname, stripIpv6Brackets } from '@/shared/paths.js';
import { httpUrl } from '@/shared/url-schema.js';

const HELP = [
  'dev-oidc — a minimal OIDC provider for local development',
  '',
  'Usage:',
  '  dev-oidc start [--config <path>] [options]',
  '  dev-oidc register <project-dir-or-config-path> [--slug <name>]',
  '  dev-oidc unregister <slug>',
  '  dev-oidc list [--json]',
  '',
  'Options for `start --config`:',
  '  -c, --config <path>      Path to a project config (legacy single-tenant mode).',
  '      --port <number>      Listen port (default 8095).',
  '      --host <ip>          Listen host (default 127.0.0.1).',
  '      --public-url <url>   Issuer URL advertised in discovery (default http://host:port,',
  '                           or https:// with TLS). Falls back to DEV_OIDC_PUBLIC_URL if',
  '                           the flag is omitted; with TLS, an http:// value from that',
  '                           variable is advertised as https://.',
  '',
  'TLS options (legacy mode; mirror server.tls in hub.json for hub mode):',
  '      --tls                  Enable HTTPS with auto-mkcert provisioning.',
  '      --tls-hostname <host>  Append a SAN; repeatable. Implies --tls.',
  '      --tls-cert <path>      BYO cert file (absolute, CWD-relative, or ~/-relative path).',
  '                             Must pair with --tls-key. Implies --tls.',
  '      --tls-key <path>       BYO key file. Must pair with --tls-cert.',
  '',
  'Hub options (run without --config):',
  '      --hub-config <path>  Hub config path (default ~/.config/dev-oidc/hub.json).',
  '',
  '  -h, --help               Show this help.',
  '      --version            Show the version.',
  '',
].join('\n');

/** Reports a mistake on the command line in one line and exits. */
function usageError(message: string): never {
  process.stderr.write(`dev-oidc: ${message}\n`);
  process.exit(2);
}

function parseCliArgs() {
  return parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c' },
      port: { type: 'string' },
      host: { type: 'string' },
      'public-url': { type: 'string' },
      'hub-config': { type: 'string' },
      slug: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      tls: { type: 'boolean' },
      'tls-cert': { type: 'string' },
      'tls-key': { type: 'string' },
      'tls-hostname': { type: 'string', multiple: true },
      version: { type: 'boolean' },
    },
  });
}

// How many arguments each subcommand takes, itself included.
const MAX_POSITIONALS: Record<string, number> = { start: 1, register: 2, unregister: 2, list: 1 };

// These configure single-tenant mode; the hub reads its settings from hub.json.
const LEGACY_ONLY_FLAGS = [
  'port',
  'host',
  'public-url',
  'tls',
  'tls-cert',
  'tls-key',
  'tls-hostname',
] as const;

async function main(): Promise<void> {
  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs();
  } catch (err) {
    // Node appends advice on escaping after the first sentence.
    const message = err instanceof Error ? err.message : String(err);
    usageError(`${message.split('. ')[0]}; see dev-oidc --help`);
  }
  const { values, positionals } = parsed;

  if (values.version) {
    process.stdout.write(`${packageJson.version}\n`);
    process.exit(0);
  }

  if (values.help) {
    process.stdout.write(HELP);
    process.exit(0);
  }

  const subcommand = positionals[0];

  const extra = positionals[MAX_POSITIONALS[subcommand ?? ''] ?? positionals.length];
  if (extra !== undefined) {
    const hint = subcommand === 'start' ? `; did you mean --config ${extra}?` : '';
    usageError(`unexpected argument "${extra}"${hint}`);
  }

  switch (subcommand) {
    case 'start':
      await runStart(values);
      break;
    case 'register': {
      const target = positionals[1];
      if (!target) {
        process.stderr.write('dev-oidc: register requires a path argument\n');
        process.exit(1);
      }
      const hubConfigPath =
        typeof values['hub-config'] === 'string' ? values['hub-config'] : defaultHubConfigPath();
      const result = await runRegister({
        hubConfigPath,
        configPathArg: target,
        slug: typeof values.slug === 'string' ? values.slug : undefined,
      });
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      process.exit(result.exitCode);
      break;
    }
    case 'unregister': {
      const slug = positionals[1];
      if (!slug) {
        process.stderr.write('dev-oidc: unregister requires a slug\n');
        process.exit(1);
      }
      const hubConfigPath =
        typeof values['hub-config'] === 'string' ? values['hub-config'] : defaultHubConfigPath();
      const result = await runUnregister({ hubConfigPath, slug });
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      process.exit(result.exitCode);
      break;
    }
    case 'list': {
      const hubConfigPath =
        typeof values['hub-config'] === 'string' ? values['hub-config'] : defaultHubConfigPath();
      const result = await runList({ hubConfigPath, json: values.json === true });
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      process.exit(result.exitCode);
      break;
    }
    default:
      process.stdout.write(HELP);
      process.exit(1);
  }
}

async function runStart(
  values: Record<string, string | boolean | string[] | undefined>,
): Promise<void> {
  const logger = createLogger();
  // Test for presence, not truthiness: an empty `--config ''` used to fall
  // through to hub mode, the opposite of what the flag asks for.
  if (values.config !== undefined) {
    if (typeof values.config !== 'string' || values.config.trim() === '') {
      process.stderr.write('dev-oidc: --config requires a path\n');
      process.exit(2);
    }
    const portRaw = typeof values.port === 'string' ? values.port : '8095';
    // Digits only: parseInt alone read `8095abc` as 8095.
    const port = /^\d+$/.test(portRaw) ? Number.parseInt(portRaw, 10) : Number.NaN;
    const host = typeof values.host === 'string' ? values.host : '127.0.0.1';
    // --public-url has the highest priority. Fall back to DEV_OIDC_PUBLIC_URL
    // so the published Docker image (which sets that env var to a sane
    // default) can boot with `--host 0.0.0.0` without an explicit flag.
    const publicUrlSource =
      typeof values['public-url'] === 'string' ? '--public-url' : 'DEV_OIDC_PUBLIC_URL';
    const publicUrl =
      typeof values['public-url'] === 'string'
        ? values['public-url']
        : process.env.DEV_OIDC_PUBLIC_URL?.trim() || undefined;
    // Hold the legacy value to the same rules as hub.json's server.publicUrl.
    // Without this, a scheme-less value like `localhost:8095` parses as a URL
    // with an opaque origin and silently yields an issuer nobody can reach.
    if (publicUrl !== undefined) {
      const parsed = httpUrl({ allowQuery: false }).safeParse(publicUrl);
      if (!parsed.success) {
        const reasons = parsed.error.issues.map((issue) => issue.message).join('; ');
        process.stderr.write(`dev-oidc: ${publicUrlSource} ${reasons} (got "${publicUrl}")\n`);
        process.exit(2);
      }
    }
    // Port 0 would bind an ephemeral port while the issuer still advertised
    // ":0", so relying parties could never reach it. Reject rather than
    // silently publish an unusable issuer.
    if (!Number.isFinite(port) || port < 1 || port > 65535) {
      process.stderr.write('dev-oidc: --port must be a valid port number\n');
      process.exit(1);
    }

    const tlsCert = typeof values['tls-cert'] === 'string' ? values['tls-cert'] : undefined;
    const tlsKey = typeof values['tls-key'] === 'string' ? values['tls-key'] : undefined;
    const tlsHostnames = Array.isArray(values['tls-hostname']) ? values['tls-hostname'] : undefined;
    const tlsFlag = values.tls === true;

    if ((tlsCert && !tlsKey) || (tlsKey && !tlsCert)) {
      process.stderr.write(
        'dev-oidc: --tls-cert and --tls-key must be paired (both set or both omitted)\n',
      );
      process.exit(2);
    }
    if (tlsCert && tlsKey && tlsHostnames !== undefined) {
      process.stderr.write(
        'dev-oidc: --tls-hostname is only valid in auto-mkcert mode (when --tls-cert/--tls-key are not set)\n',
      );
      process.exit(2);
    }
    // Both values reach mkcert's command line (the host as the first default
    // SAN), where a leading '-' would be read as a flag. Reject anything that
    // is not a plain hostname or IP address before it gets that far.
    if (!isValidListenHost(host)) {
      process.stderr.write(
        `dev-oidc: --host must be a hostname or IP address (got ${JSON.stringify(host)})\n`,
      );
      process.exit(2);
    }
    const badSan = tlsHostnames?.find((name) => !isValidTlsHostname(name));
    if (badSan !== undefined) {
      process.stderr.write(
        `dev-oidc: --tls-hostname must be a hostname, IP address, or wildcard such as *.example.test (got ${JSON.stringify(badSan)})\n`,
      );
      process.exit(2);
    }

    const tls: LegacyStartOptions['tls'] | undefined =
      tlsCert && tlsKey
        ? { mode: 'byo', cert: tlsCert, key: tlsKey }
        : tlsFlag || tlsHostnames !== undefined
          ? { mode: 'auto', hostnames: tlsHostnames }
          : undefined;

    const result = await startLegacy({
      configPath: values.config,
      port,
      host,
      publicUrl,
      publicUrlFromEnv: publicUrl !== undefined && publicUrlSource === 'DEV_OIDC_PUBLIC_URL',
      logger,
      tls,
    });
    logger.info(
      { issuer: result.issuer, port: result.port, host: result.host, tls: tls !== undefined },
      'dev-oidc listening (legacy)',
    );
    setupShutdown(result.server.close, logger);
    return;
  }

  // Hub mode
  const ignored = LEGACY_ONLY_FLAGS.find((name) => values[name] !== undefined);
  if (ignored !== undefined) {
    usageError(
      `--${ignored} needs --config <path>; without it the hub starts, which reads its settings from hub.json`,
    );
  }
  const { createHubServer } = await import('@/hub/server.js');
  const hubConfigPath =
    typeof values['hub-config'] === 'string' ? values['hub-config'] : defaultHubConfigPath();
  const server = await createHubServer({ hubConfigPath, logger });
  const { host, port } = server.hubConfig.server;
  await server.app.listen({ port, host: stripIpv6Brackets(host) });
  logger.info(
    {
      // The server's own resolved value: TLS-aware and IPv6-bracketed.
      publicUrl: server.publicUrl,
      port,
      host,
      tenants: server.registry.list().length,
    },
    'dev-oidc listening (hub)',
  );
  setupShutdown(server.close, logger);
}

function setupShutdown(close: () => Promise<void>, logger: ReturnType<typeof createLogger>): void {
  const shutdown = async (): Promise<void> => {
    logger.info('dev-oidc shutting down');
    await close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((err: unknown) => {
  if (err instanceof TlsConfigurationError) {
    process.stderr.write(`${err.message}\n`);
    process.exit(2);
  }
  // `runStart` (legacy + hub) is the only path that can throw past `main()`
  // — register/unregister/list always return a CommandResult. Anything that
  // gets here is a server-startup failure.
  // Building the logger can itself fail; writing straight to stderr then
  // keeps the original error visible instead of replacing it.
  try {
    createLogger().error({ err }, 'dev-oidc failed to start');
  } catch {
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    process.stderr.write(`dev-oidc failed to start: ${detail}\n`);
  }
  process.exit(1);
});
