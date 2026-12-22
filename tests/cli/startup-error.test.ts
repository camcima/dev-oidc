import { describe, expect, it, vi } from 'vitest';

interface CliResult {
  exitCode: number;
  stderr: string;
}

async function runCli(argv: string[]): Promise<CliResult> {
  const oldArgv = process.argv;
  const oldExit = process.exit;
  let exitCode: number | null = null;
  let stderr = '';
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
  }
  return { exitCode: exitCode ?? 0, stderr };
}

describe('dev-oidc top-level error handler', () => {
  it('still reports the original error when the logger cannot be built', async () => {
    // The handler used to build a fresh logger first; if that threw too, the
    // real failure (here the hub refusing to start) was replaced by the
    // logger error.
    let built = false;
    vi.doMock('@/logger.js', () => ({
      createLogger: () => {
        if (built) throw new Error('logger unavailable');
        built = true;
        return {};
      },
    }));
    vi.doMock('@/hub/server.js', () => ({
      createHubServer: async () => {
        throw new Error('original failure');
      },
    }));
    try {
      const { exitCode, stderr } = await runCli(['start']);
      expect(exitCode).toBe(1);
      expect(stderr).toContain('original failure');
    } finally {
      vi.doUnmock('@/logger.js');
      vi.doUnmock('@/hub/server.js');
    }
  });
});
