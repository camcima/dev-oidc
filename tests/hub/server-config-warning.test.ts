import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { createHubServer } from '@/hub/server.js';
import { makeTmpDir } from '../shared/tmp-dir.js';

// `server.*` changes need a restart, and the hub says so when hub.json changes.
// It used to compare every reload with the startup snapshot, so after one real
// edit it repeated the warning on every later reload, including the ones
// `dev-oidc register` and `unregister` cause.

const RESTART = 'server config changed; restart required for changes to take effect';

function captureWarnings() {
  const warnings: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      const line = JSON.parse(chunk.toString()) as { level: number; msg: string };
      if (line.level === 40) warnings.push(line.msg);
      done();
    },
  });
  return { logger: pino({ level: 'info' }, stream), warnings };
}

function setup() {
  const dir = makeTmpDir('dev-oidc-hub-server-warn-');
  const tenantConfig = path.join(dir, 'dev-oidc.config.json');
  writeFileSync(
    tenantConfig,
    JSON.stringify({
      signingKey: { kid: 'k1' },
      clients: [{ clientId: 'app', redirectUris: ['http://localhost:5173/cb'], audience: 'api' }],
      profiles: [],
    }),
  );
  const hubFile = path.join(dir, 'hub.json');
  const writeHub = (server: Record<string, unknown>, tenants: unknown[] = []): void =>
    writeFileSync(hubFile, JSON.stringify({ version: '1', server, tenants }));
  return { hubFile, tenantConfig, writeHub };
}

const BASE = { port: 8095, host: '127.0.0.1', publicUrl: 'http://localhost:8095' };

describe('hub server-config change warning', () => {
  it('warns once per real change, not on every later reload', async () => {
    const { hubFile, tenantConfig, writeHub } = setup();
    writeHub(BASE);
    const { logger, warnings } = captureWarnings();
    const server = await createHubServer({ hubConfigPath: hubFile, logger });
    try {
      writeHub({ ...BASE, port: 9000 });
      await vi.waitFor(() => expect(warnings).toContain(RESTART), { timeout: 5_000, interval: 20 });

      // An unrelated reload, as `dev-oidc register` would cause.
      writeHub({ ...BASE, port: 9000 }, [{ slug: 'app', configPath: tenantConfig }]);
      await vi.waitFor(() => expect(server.registry.list()).toHaveLength(1), {
        timeout: 5_000,
        interval: 20,
      });
      await new Promise((r) => setTimeout(r, 300));

      expect(warnings.filter((m) => m === RESTART)).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it('stays quiet when only the order of `//` comment keys changes', async () => {
    const { hubFile, tenantConfig, writeHub } = setup();
    writeHub({ ...BASE, '//a': 'first', '//b': 'second' });
    const { logger, warnings } = captureWarnings();
    const server = await createHubServer({ hubConfigPath: hubFile, logger });
    try {
      writeHub({ '//b': 'second', ...BASE, '//a': 'first' }, [
        { slug: 'app', configPath: tenantConfig },
      ]);
      await vi.waitFor(() => expect(server.registry.list()).toHaveLength(1), {
        timeout: 5_000,
        interval: 20,
      });
      await new Promise((r) => setTimeout(r, 300));

      expect(warnings).not.toContain(RESTART);
    } finally {
      await server.close();
    }
  });
});
