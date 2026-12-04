import { readFileSync, writeFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import pino from 'pino';
import path from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerProfilesRoutes } from '@/admin/profiles-routes.js';
import { createTenantRegistry } from '@/hub/registry.js';
import type { ActiveTenantState } from '@/hub/tenant-state.js';
import { makeTmpDir } from '../shared/tmp-dir.js';

function writeConfig(file: string, profiles: { id: string; name: string }[]): void {
  writeFileSync(
    file,
    JSON.stringify({
      signingKey: { kid: 'k1', alg: 'RS256', source: 'generate' },
      clients: [{ clientId: 'app', redirectUris: ['http://localhost/cb'], audience: 'a' }],
      profiles: profiles.map((p) => ({
        id: p.id,
        displayName: p.name,
        email: `${p.id}@example.com`,
      })),
    }),
  );
}

describe('tenant config reload emits exactly one profilesChanged', () => {
  it('does not double-fire when a watched config changes on disk', async () => {
    const reg = createTenantRegistry({ publicUrl: 'http://localhost:8095' });
    const dir = makeTmpDir('dev-oidc-emit-');
    const cfgPath = path.join(dir, 'dev-oidc.config.json');
    writeConfig(cfgPath, [{ id: 'alice', name: 'Alice' }]);

    await reg.add({ slug: 'app', configPath: cfgPath, enabled: true });

    // Count only what the on-disk edit produces, not the activation itself.
    const events: string[] = [];
    reg.events.on('profilesChanged', ({ slug }) => events.push(slug));

    writeConfig(cfgPath, [
      { id: 'alice', name: 'Alice' },
      { id: 'bob', name: 'Bob' },
    ]);
    // Wait for the reload itself, which a busy machine can make slower than
    // any fixed sleep, then leave a settle window in which a duplicate would
    // show up.
    await vi.waitFor(() => expect(events).toContain('app'), { timeout: 5_000, interval: 20 });
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(events).toEqual(['app']);
    await reg.closeAll();
  });

  it('stays silent when the rewrite leaves the config content identical', async () => {
    const reg = createTenantRegistry({ publicUrl: 'http://localhost:8095' });
    const dir = makeTmpDir('dev-oidc-emit-same-');
    const cfgPath = path.join(dir, 'dev-oidc.config.json');
    writeConfig(cfgPath, [{ id: 'alice', name: 'Alice' }]);

    await reg.add({ slug: 'app', configPath: cfgPath, enabled: true });

    const events: string[] = [];
    reg.events.on('profilesChanged', ({ slug }) => events.push(slug));

    // Touch the file with byte-identical content: runtime.set() is a no-op,
    // so no consumer should be told anything changed.
    writeConfig(cfgPath, [{ id: 'alice', name: 'Alice' }]);
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(events).toEqual([]);
    await reg.closeAll();
  });
});

describe('tenant config reload that needs a restart', () => {
  it('warns that a signingKey change does not apply until the tenant is re-registered', async () => {
    const warnings: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, done) {
        const line = JSON.parse(chunk.toString()) as { level: number; msg: string };
        if (line.level === 40) warnings.push(line.msg);
        done();
      },
    });
    const reg = createTenantRegistry({
      publicUrl: 'http://localhost:8095',
      logger: pino({ level: 'info' }, stream),
    });
    const dir = makeTmpDir('dev-oidc-signing-change-');
    const cfgPath = path.join(dir, 'dev-oidc.config.json');
    writeConfig(cfgPath, [{ id: 'alice', name: 'Alice' }]);
    await reg.add({ slug: 'app', configPath: cfgPath, enabled: true });

    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as { signingKey: { kid: string } };
    cfg.signingKey.kid = 'k2';
    writeFileSync(cfgPath, JSON.stringify(cfg));

    await vi.waitFor(() => expect(warnings.some((m) => m.includes('signingKey'))).toBe(true), {
      timeout: 5_000,
      interval: 20,
    });
    await reg.closeAll();
  });

  it('still warns when an admin edit lands before the watcher sees the signingKey change', async () => {
    // The admin edit reads the file, so it carries the new signingKey. If it
    // published that to the runtime, the watcher's reload would find nothing
    // different and never warn, while tokens kept using the old key.
    const warnings: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, done) {
        const line = JSON.parse(chunk.toString()) as { level: number; msg: string };
        if (line.level === 40) warnings.push(line.msg);
        done();
      },
    });
    const reg = createTenantRegistry({
      publicUrl: 'http://localhost:8095',
      logger: pino({ level: 'info' }, stream),
    });
    const dir = makeTmpDir('dev-oidc-signing-admin-');
    const cfgPath = path.join(dir, 'dev-oidc.config.json');
    writeConfig(cfgPath, [{ id: 'alice', name: 'Alice' }]);
    await reg.add({ slug: 'app', configPath: cfgPath, enabled: true });
    const app = Fastify();
    registerProfilesRoutes(app, { getTenant: () => reg.get('app') as ActiveTenantState });

    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as { signingKey: { kid: string } };
    cfg.signingKey.kid = 'k2';
    writeFileSync(cfgPath, JSON.stringify(cfg));
    const res = await app.inject({
      method: 'POST',
      url: '/admin/api/profiles',
      payload: { id: 'bob', displayName: 'Bob', email: 'bob@example.com' },
    });
    expect(res.statusCode).toBe(201);

    const tenant = reg.get('app') as ActiveTenantState;
    // The runtime reports the key actually signing tokens.
    expect(tenant.runtime.get().signingKey.kid).toBe('k1');
    expect(tenant.runtime.get().profiles.map((p) => p.id)).toEqual(['alice', 'bob']);
    await vi.waitFor(() => expect(warnings.some((m) => m.includes('signingKey'))).toBe(true), {
      timeout: 5_000,
      interval: 20,
    });
    await app.close();
    await reg.closeAll();
  });
});
