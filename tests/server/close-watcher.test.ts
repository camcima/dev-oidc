import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type * as WatcherModule from '@/config/watcher.js';
import type * as HubWatcherModule from '@/hub/watcher.js';
import { createHubServer } from '@/hub/server.js';
import { makeTmpDir } from '../shared/tmp-dir.js';
import { captureLogger, startDevServer, writeConfig } from '../shared/dev-server.js';

// Wrap the real watchers so the test can see whether close() ran.
const closed = vi.hoisted(() => ({ config: 0, hub: 0 }));

vi.mock('@/config/watcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WatcherModule>();
  return {
    watchConfig: async (...args: Parameters<typeof actual.watchConfig>) => {
      const watcher = await actual.watchConfig(...args);
      return {
        close: async () => {
          closed.config += 1;
          await watcher.close();
        },
      };
    },
  };
});

vi.mock('@/hub/watcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof HubWatcherModule>();
  return {
    watchHubConfig: async (...args: Parameters<typeof actual.watchHubConfig>) => {
      const watcher = await actual.watchHubConfig(...args);
      return {
        close: async () => {
          closed.hub += 1;
          await watcher.close();
        },
      };
    },
  };
});

describe('closing the Fastify app directly', () => {
  it('stops the config watcher', async () => {
    closed.config = 0;
    const { app } = await startDevServer();
    await app.close();
    expect(closed.config).toBe(1);
  });

  it('stops the hub and tenant watchers', async () => {
    closed.config = 0;
    const hubConfigPath = path.join(makeTmpDir('dev-oidc-close-'), 'hub.json');
    writeFileSync(
      hubConfigPath,
      JSON.stringify({ version: '1', tenants: [{ slug: 'app', configPath: writeConfig() }] }),
    );
    const { app } = await createHubServer({ hubConfigPath, logger: captureLogger().logger });
    await app.close();
    expect(closed).toEqual({ config: 1, hub: 1 });
  });
});
