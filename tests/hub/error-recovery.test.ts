import { writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTenantRegistry, type TenantRegistry } from '@/hub/registry.js';
import { captureLogger, rawConfig, writeConfig } from '../shared/dev-server.js';

// A tenant whose config failed to load used to have no watcher, so fixing the
// file did nothing until hub.json changed or the hub restarted.
let registry: TenantRegistry;

async function mountBroken(document: unknown = '{ "oops": '): Promise<string> {
  registry = createTenantRegistry({
    publicUrl: 'http://localhost:8095',
    logger: captureLogger().logger,
  });
  const configPath = writeConfig(document);
  await registry.add({ slug: 'app', configPath, enabled: true });
  expect(registry.get('app')?.status).toBe('error');
  return configPath;
}

const waitOptions = { timeout: 5_000, interval: 20 };

afterEach(async () => {
  await registry.closeAll();
});

describe('a tenant that failed to load', () => {
  it('becomes active when its config file is fixed', async () => {
    const configPath = await mountBroken();
    const statuses: string[] = [];
    registry.events.on('statusChanged', ({ status }) => statuses.push(status));
    writeFileSync(configPath, JSON.stringify(rawConfig));
    await vi.waitFor(() => expect(registry.get('app')?.status).toBe('active'), waitOptions);
    expect(statuses).toEqual(['active']);
  });

  it('hot-reloads after it recovered', async () => {
    const configPath = await mountBroken();
    writeFileSync(configPath, JSON.stringify(rawConfig));
    await vi.waitFor(() => expect(registry.get('app')?.status).toBe('active'), waitOptions);
    writeFileSync(configPath, JSON.stringify({ ...rawConfig, tokenTtlSeconds: 77 }));
    await vi.waitFor(() => {
      const tenant = registry.get('app');
      expect(tenant?.status === 'active' && tenant.runtime.get().tokenTtlSeconds).toBe(77);
    }, waitOptions);
  });

  it('shows the newest error while the file is still broken', async () => {
    const configPath = await mountBroken();
    writeFileSync(configPath, JSON.stringify({ ...rawConfig, tokenTtlSecond: 1 }));
    await vi.waitFor(() => {
      const tenant = registry.get('app');
      expect(tenant?.status === 'error' && tenant.lastError).toContain('tokenTtlSecond');
    }, waitOptions);
  });

  it('stays removed when its file is fixed after removal', async () => {
    const configPath = await mountBroken();
    await registry.remove('app');
    writeFileSync(configPath, JSON.stringify(rawConfig));
    await new Promise((r) => setTimeout(r, 600));
    expect(registry.get('app')).toBeUndefined();
  });
});
