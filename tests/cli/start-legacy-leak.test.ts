import net from 'node:net';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type * as WatcherModule from '@/config/watcher.js';
import { startLegacy } from '@/cli/legacy.js';
import { createLogger } from '@/logger.js';
import { makeTmpDir } from '../shared/tmp-dir.js';

// Wrap the real config watcher so the test can see whether close() ran.
const closes = vi.hoisted(() => ({ count: 0 }));

vi.mock('@/config/watcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WatcherModule>();
  return {
    ...actual,
    watchConfig: async (...args: Parameters<typeof actual.watchConfig>) => {
      const watcher = await actual.watchConfig(...args);
      return {
        close: async () => {
          closes.count += 1;
          await watcher.close();
        },
      };
    },
  };
});

function projectConfig(): string {
  const file = path.join(makeTmpDir('dev-oidc-listen-leak-'), 'dev-oidc.config.json');
  writeFileSync(
    file,
    JSON.stringify({
      signingKey: { kid: 'k1' },
      clients: [{ clientId: 'app', redirectUris: ['http://localhost:5173/cb'], audience: 'api' }],
      profiles: [],
    }),
  );
  return file;
}

async function occupiedPort(): Promise<{ port: number; release: () => Promise<void> }> {
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve());
  });
  const address = srv.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { port, release: () => new Promise((resolve) => srv.close(() => resolve())) };
}

describe('startLegacy listen failure', () => {
  it('closes the config watcher and the app when the port is already taken', async () => {
    // The server (and its watcher) exist before listen(); a failed listen
    // used to leave the watcher running, keeping the process alive.
    const { port, release } = await occupiedPort();
    try {
      await expect(
        startLegacy({
          configPath: projectConfig(),
          port,
          host: '127.0.0.1',
          logger: createLogger({ level: 'silent' }),
        }),
      ).rejects.toThrow(/EADDRINUSE/);
      expect(closes.count).toBe(1);
    } finally {
      await release();
    }
  });
});
