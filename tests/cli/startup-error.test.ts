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
  process.exit = ((code?: number) => {
    if (exitCode === null) exitCode = code ?? 0;
    throw new Error(`__exit__:${code ?? 0}`);
  }) as never;
  const oldWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : chunk.toString();
    return true;
  }) as typeof process.stderr.write;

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
    // real failure (here an unknown flag) was replaced by the logger error.
    vi.doMock('@/logger.js', () => ({
      createLogger: () => {
        throw new Error('logger unavailable');
      },
    }));
    try {
      const { exitCode, stderr } = await runCli(['--bogus']);
      expect(exitCode).toBe(1);
      expect(stderr).toContain('--bogus');
    } finally {
      vi.doUnmock('@/logger.js');
    }
  });
});
