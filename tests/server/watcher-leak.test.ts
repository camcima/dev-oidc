import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@/config/schema.js';
import type * as WatcherModule from '@/config/watcher.js';
import { createDevOidcServer } from '@/server.js';
import { makeTmpDir } from '../shared/tmp-dir.js';

// Wrap the real watcher so the test can see whether close() ran.
const closes = vi.hoisted(() => ({ count: 0 }));

vi.mock('@/config/watcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WatcherModule>();
  return {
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

const config: Config = {
  signingKey: { kid: 'test-key', alg: 'RS256', source: 'generate' },
  clients: [
    {
      clientId: 'test-app',
      redirectUris: ['http://localhost:5173/auth/callback'],
      audience: 'test-api',
      postLogoutRedirectUris: [],
    },
  ],
  subjectClaim: 'sub',
  tokenTtlSeconds: 900,
  refreshTokenTtlSeconds: 28800,
  branding: { title: 'Test', accentColor: '#000', logoUrl: null },
  profiles: [],
};

describe('createDevOidcServer', () => {
  it('closes the config watcher when construction fails after it started', async () => {
    const configFilePath = path.join(makeTmpDir('dev-oidc-leak-'), 'dev-oidc.config.json');
    writeFileSync(configFilePath, JSON.stringify(config));

    await expect(
      createDevOidcServer({
        config,
        configFilePath,
        tls: { cert: Buffer.from('not a cert'), key: Buffer.from('not a key') },
      }),
    ).rejects.toThrow();
    expect(closes.count).toBe(1);
  });
});
