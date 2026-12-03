import { existsSync, writeFileSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import chokidar from 'chokidar';
import { describe, expect, it, vi } from 'vitest';
import { watchHubConfig } from '@/hub/watcher.js';
import { makeTmpDir } from '../shared/tmp-dir.js';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe('watchHubConfig', () => {
  it('triggers onReload when the file changes', async () => {
    const tmp = makeTmpDir('dev-oidc-hubw-');
    const filePath = path.join(tmp, 'hub.json');
    writeFileSync(
      filePath,
      JSON.stringify({ version: '1', server: { port: 8095, host: '127.0.0.1' }, tenants: [] }),
    );

    const reloads: number[] = [];
    const watcher = await watchHubConfig(filePath, {
      debounceMs: 50,
      onReload: (cfg) => reloads.push(cfg.tenants.length),
      onError: () => {},
    });

    try {
      await writeFile(
        filePath,
        JSON.stringify({
          version: '1',
          server: { port: 8095, host: '127.0.0.1' },
          tenants: [{ slug: 'app', configPath: '/tmp/c.json', enabled: true }],
        }),
      );
      await sleep(300);
      expect(reloads.at(-1)).toBe(1);
    } finally {
      await watcher.close();
    }
  });

  it('reports error on invalid JSON without crashing', async () => {
    const tmp = makeTmpDir('dev-oidc-hubw-');
    const filePath = path.join(tmp, 'hub.json');
    writeFileSync(
      filePath,
      JSON.stringify({ version: '1', server: { port: 8095, host: '127.0.0.1' }, tenants: [] }),
    );

    const errors: Error[] = [];
    const watcher = await watchHubConfig(filePath, {
      debounceMs: 50,
      onReload: () => {},
      onError: (err) => errors.push(err),
    });

    try {
      await writeFile(filePath, 'not json');
      await sleep(300);
      expect(errors.length).toBeGreaterThan(0);
    } finally {
      await watcher.close();
    }
  });

  it('keeps hub.json absent and reports an error when it is deleted before a reload', async () => {
    const tmp = makeTmpDir('dev-oidc-hubw-');
    const filePath = path.join(tmp, 'hub.json');
    const hub = (tenants: number) =>
      JSON.stringify({
        version: '1',
        server: { port: 8095, host: '127.0.0.1' },
        tenants: Array.from({ length: tenants }, (_, i) => ({
          slug: `app${String(i)}`,
          configPath: `/tmp/c${String(i)}.json`,
          enabled: true,
        })),
      });
    writeFileSync(filePath, hub(1));

    // A second watcher with the same settings sees the change event at the
    // same moment the hub watcher does, so the file can be deleted inside
    // the hub watcher's debounce window without guessing at timings.
    const probe = chokidar.watch(filePath, {
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 50, pollInterval: 20 },
    });
    await new Promise<void>((resolve) => probe.on('ready', () => resolve()));
    const changed = new Promise<void>((resolve) => probe.once('change', () => resolve()));

    const reloads: number[] = [];
    const errors: Error[] = [];
    const watcher = await watchHubConfig(filePath, {
      debounceMs: 500,
      onReload: (cfg) => reloads.push(cfg.tenants.length),
      onError: (err) => errors.push(err),
    });

    try {
      await writeFile(filePath, hub(2));
      await changed;
      await unlink(filePath);

      await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0), {
        timeout: 5_000,
        interval: 20,
      });
      expect(reloads).toEqual([]);
      expect(existsSync(filePath)).toBe(false);
    } finally {
      await probe.close();
      await watcher.close();
    }
  });
});
