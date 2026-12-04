import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as RegistryModule from '@/hub/registry.js';
import type * as WatcherModule from '@/hub/watcher.js';
import { createHubServer } from '@/hub/server.js';
import { makeTmpDir } from '../shared/tmp-dir.js';

// Wrap the real hub watcher and tenant registry so the tests can see whether
// they were shut down.
const closes = vi.hoisted(() => ({ watcher: 0, registry: 0 }));

vi.mock('@/hub/watcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WatcherModule>();
  return {
    ...actual,
    watchHubConfig: async (...args: Parameters<typeof actual.watchHubConfig>) => {
      const watcher = await actual.watchHubConfig(...args);
      return {
        close: async () => {
          closes.watcher += 1;
          await watcher.close();
        },
      };
    },
  };
});

vi.mock('@/hub/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof RegistryModule>();
  return {
    ...actual,
    createTenantRegistry: (...args: Parameters<typeof actual.createTenantRegistry>) => {
      const registry = actual.createTenantRegistry(...args);
      const closeAll = registry.closeAll.bind(registry);
      registry.closeAll = async () => {
        closes.registry += 1;
        await closeAll();
      };
      return registry;
    },
  };
});

const fixtureDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/tls');
const logger = pino({ level: 'silent' });

function writeHub(dir: string, server: Record<string, unknown>): string {
  const tenantConfig = path.join(dir, 'dev-oidc.config.json');
  writeFileSync(
    tenantConfig,
    JSON.stringify({
      signingKey: { kid: 'k1' },
      clients: [{ clientId: 'app', redirectUris: ['http://localhost:5173/cb'], audience: 'api' }],
      profiles: [{ id: 'alice', displayName: 'Alice', email: 'alice@example.com' }],
    }),
  );
  const hubConfigPath = path.join(dir, 'hub.json');
  writeFileSync(
    hubConfigPath,
    JSON.stringify({ server, tenants: [{ slug: 'app', configPath: tenantConfig }] }),
  );
  return hubConfigPath;
}

beforeEach(() => {
  closes.watcher = 0;
  closes.registry = 0;
});

describe('createHubServer publicUrl', () => {
  // The CLI's startup log used to rebuild `http://host:port` by hand, which
  // showed http for a TLS listener and an unbracketed IPv6 host.
  it('exposes the TLS-aware, bracketed publicUrl it derived', async () => {
    const dir = makeTmpDir('dev-oidc-hub-publicurl-');
    const server = await createHubServer({
      hubConfigPath: writeHub(dir, {
        host: '::1',
        port: 9443,
        tls: { cert: path.join(fixtureDir, 'cert.pem'), key: path.join(fixtureDir, 'key.pem') },
      }),
      logger,
    });
    try {
      expect(server.publicUrl).toBe('https://[::1]:9443');
    } finally {
      await server.close();
    }
  });

  it('exposes the configured publicUrl when hub.json sets one', async () => {
    const dir = makeTmpDir('dev-oidc-hub-publicurl-');
    const server = await createHubServer({
      hubConfigPath: writeHub(dir, { publicUrl: 'https://idp.example.test' }),
      logger,
    });
    try {
      expect(server.publicUrl).toBe('https://idp.example.test');
    } finally {
      await server.close();
    }
  });
});

describe('createHubServer construction failure', () => {
  it('stops the hub watcher and tenant watchers when construction fails after they started', async () => {
    // Unreadable-as-TLS files pass loadTlsMaterial (it only reads them) and
    // make the HTTPS server throw later, after the watchers are running.
    const dir = makeTmpDir('dev-oidc-hub-leak-');
    const cert = path.join(dir, 'cert.pem');
    const key = path.join(dir, 'key.pem');
    writeFileSync(cert, 'not a cert');
    writeFileSync(key, 'not a key');

    await expect(
      createHubServer({ hubConfigPath: writeHub(dir, { tls: { cert, key } }), logger }),
    ).rejects.toThrow();
    expect(closes.watcher).toBe(1);
    expect(closes.registry).toBe(1);
  });
});
