import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { HubConfig } from '@/hub/schema.js';
import { watchHubConfig } from '@/hub/watcher.js';
import { makeTmpDir } from '../shared/tmp-dir.js';

interface PendingLoad {
  resolve: (config: HubConfig) => void;
  reject: (error: Error) => void;
}

// The loader is replaced with one the test settles by hand, so close() can
// land while a reload is still in flight without depending on timing.
const loads = vi.hoisted(() => [] as PendingLoad[]);

vi.mock('@/hub/loader.js', () => ({
  loadHubConfig: () =>
    new Promise<HubConfig>((resolve, reject) => {
      loads.push({ resolve, reject });
    }),
}));

const HUB: HubConfig = {
  version: '1',
  server: { port: 8095, host: '127.0.0.1' },
  tenants: [],
};

describe('watchHubConfig close', () => {
  it.each(['resolves', 'rejects'] as const)(
    'skips callbacks for a reload that %s after close',
    async (outcome) => {
      loads.length = 0;
      const filePath = path.join(makeTmpDir('dev-oidc-hubw-close-'), 'hub.json');
      writeFileSync(filePath, JSON.stringify(HUB));

      const onReload = vi.fn();
      const onError = vi.fn();
      const watcher = await watchHubConfig(filePath, { debounceMs: 10, onReload, onError });

      writeFileSync(filePath, JSON.stringify({ ...HUB, server: { ...HUB.server, port: 9000 } }));
      await vi.waitFor(() => expect(loads).toHaveLength(1), { timeout: 5_000, interval: 20 });

      await watcher.close();
      if (outcome === 'resolves') loads[0]!.resolve(HUB);
      else loads[0]!.reject(new Error('late failure'));
      await new Promise((r) => setTimeout(r, 20));

      expect(onReload).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    },
  );
});
