import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startLegacy } from '@/cli/legacy.js';
import { captureLogger, writeConfig } from '../shared/dev-server.js';

interface CliResult {
  exitCode: number;
  stderr: string;
  stdout: string;
}

// Port validation happens before anything is bound, so the CLI exits during
// argument parsing and never reaches the server code path.
async function runCli(argv: string[]): Promise<CliResult> {
  const oldArgv = process.argv;
  const oldExit = process.exit;
  let exitCode: number | null = null;
  let stderr = '';
  let stdout = '';
  process.argv = ['node', 'dev-oidc', ...argv];
  process.exit = (code?: number) => {
    if (exitCode === null) exitCode = code ?? 0;
    throw new Error(`__exit__:${code ?? 0}`);
  };
  const oldWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : chunk.toString();
    return true;
  };

  const oldOut = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk: string | Uint8Array) => {
    stdout += typeof chunk === 'string' ? chunk : chunk.toString();
    return true;
  };

  const onUnhandled = (reason: unknown): void => {
    if (reason instanceof Error && reason.message.startsWith('__exit__')) return;
    throw reason as Error;
  };
  process.on('unhandledRejection', onUnhandled);

  vi.resetModules();
  try {
    await import('@/cli.js');
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  } catch (err) {
    if (!String((err as Error).message).startsWith('__exit__')) throw err;
  } finally {
    process.off('unhandledRejection', onUnhandled);
    process.argv = oldArgv;
    process.exit = oldExit;
    process.stderr.write = oldWrite;
    process.stdout.write = oldOut;
  }
  return { exitCode: exitCode ?? 0, stderr, stdout };
}

describe('dev-oidc argument errors', () => {
  const createHubServer = vi.fn(async () => {
    throw new Error('hub mode must not start');
  });
  beforeEach(() => {
    vi.doMock('@/hub/server.js', () => ({ createHubServer }));
  });
  afterEach(() => {
    vi.doUnmock('@/hub/server.js');
    expect(createHubServer).not.toHaveBeenCalled();
  });

  it('rejects a config path given without --config', async () => {
    const result = await runCli(['start', './dev-oidc.config.json']);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('--config ./dev-oidc.config.json');
  });

  it.each([
    ['--port', '9000'],
    ['--host', '0.0.0.0'],
    ['--public-url', 'http://localhost:9000'],
    ['--tls'],
    ['--tls-hostname', 'a.test'],
    ['--tls-cert', 'c.pem'],
    ['--tls-key', 'k.pem'],
  ])('rejects %s without --config', async (...flag) => {
    const result = await runCli(['start', ...flag]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(flag[0]);
    expect(result.stderr).toContain('--config');
  });

  it.each([
    ['list', 'extra'],
    ['register', '.', 'extra'],
    ['unregister', 'app', 'extra'],
  ])('rejects an extra argument to %s', async (...argv) => {
    const result = await runCli(argv);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('unexpected argument "extra"');
  });

  it('rejects a port with trailing characters', async () => {
    const result = await runCli(['start', '--config', writeConfig(), '--port', '8095abc']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('--port');
  });

  it('reports an unknown option in one line', async () => {
    const result = await runCli(['start', '--prot', '9000']);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/^dev-oidc: .*--prot.*\n$/);
  });

  it('prints the package version', async () => {
    const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
    const result = await runCli(['--version']);
    expect(result.exitCode).toBe(0);
    // The stubbed process.exit throws, which main() then logs after this line.
    expect(result.stdout.split('\n')[0]).toBe(version);
  });
});

describe('startLegacy', () => {
  it('listens on a bracketed IPv6 host', async () => {
    const result = await startLegacy({
      configPath: writeConfig(),
      host: '[::1]',
      port: 18_395,
      logger: captureLogger().logger,
    });
    expect(result.issuer).toBe('http://[::1]:18395');
    expect((await fetch('http://[::1]:18395/.well-known/jwks.json')).status).toBe(200);
    await result.server.close();
  });
});
