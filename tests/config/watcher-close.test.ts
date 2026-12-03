import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@/config/schema.js';
import { watchConfig } from '@/config/watcher.js';
import { makeTmpDir } from '../shared/tmp-dir.js';

interface PendingLoad {
  resolve: (config: Config) => void;
  reject: (error: Error) => void;
}

// The loader is replaced with one the test settles by hand, so close() can
// land while a reload is still in flight without depending on timing.
const loads = vi.hoisted(() => [] as PendingLoad[]);

vi.mock('@/config/loader.js', () => ({
  loadConfig: () =>
    new Promise<Config>((resolve, reject) => {
      loads.push({ resolve, reject });
    }),
}));

describe('watchConfig close', () => {
  it.each(['resolves', 'rejects'] as const)(
    'skips callbacks for a reload that %s after close',
    async (outcome) => {
      loads.length = 0;
      const filePath = path.join(makeTmpDir('dev-oidc-watch-close-'), 'config.json');
      writeFileSync(filePath, '{}');

      const onReload = vi.fn();
      const onError = vi.fn();
      const watcher = await watchConfig(filePath, { debounceMs: 10, onReload, onError });

      writeFileSync(filePath, '{"changed":true}');
      await vi.waitFor(() => expect(loads).toHaveLength(1), { timeout: 5_000, interval: 20 });

      await watcher.close();
      if (outcome === 'resolves') loads[0]!.resolve({} as Config);
      else loads[0]!.reject(new Error('late failure'));
      await new Promise((r) => setTimeout(r, 20));

      expect(onReload).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    },
  );
});
