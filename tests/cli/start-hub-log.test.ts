import { afterEach, describe, expect, it, vi } from 'vitest';

// Runs the CLI's hub branch against a stubbed hub server and logger, so the
// test sees exactly what the startup log line reports.
async function runCli(argv: string[]): Promise<void> {
  const oldArgv = process.argv;
  const signalListeners = {
    SIGINT: process.listeners('SIGINT'),
    SIGTERM: process.listeners('SIGTERM'),
  };
  process.argv = ['node', 'dev-oidc', ...argv];
  vi.resetModules();
  try {
    await import('@/cli.js');
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.argv = oldArgv;
    // The hub branch installs shutdown handlers that would call process.exit.
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      for (const listener of process.listeners(signal)) {
        if (!signalListeners[signal].includes(listener)) process.off(signal, listener);
      }
    }
  }
}

afterEach(() => {
  vi.doUnmock('@/hub/server.js');
  vi.doUnmock('@/logger.js');
});

describe('dev-oidc start (hub) startup log', () => {
  it('reports the publicUrl the hub server resolved, not a hand-built http URL', async () => {
    // A hand-built `http://${host}:${port}` read `http://::1:9443` for a TLS
    // listener on IPv6: wrong scheme and no brackets.
    const info = vi.fn();
    const logger = { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    vi.doMock('@/logger.js', () => ({ createLogger: () => logger }));
    const listen = vi.fn(async () => '');
    vi.doMock('@/hub/server.js', () => ({
      createHubServer: async () => ({
        app: { listen },
        registry: { list: () => [] },
        hubConfig: { server: { host: '::1', port: 9443, tls: {} } },
        publicUrl: 'https://[::1]:9443',
        close: async () => undefined,
      }),
    }));

    await runCli(['start', '--hub-config', '/nonexistent/hub.json']);

    expect(listen).toHaveBeenCalledWith({ port: 9443, host: '::1' });
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ publicUrl: 'https://[::1]:9443' }),
      'dev-oidc listening (hub)',
    );
  });
});
