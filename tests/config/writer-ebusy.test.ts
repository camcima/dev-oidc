import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { writeConfigFile } from '@/config/writer.js';
import type { Config } from '@/config/schema.js';
import { makeTmpDir } from '../shared/tmp-dir.js';

// A single-file bind mount (`-v ./config.json:/config/config.json`) is a mount
// point, and rename(2) onto a mount point fails with EBUSY. That cannot be set
// up without privileges in a test, so the error is simulated. Isolated in its
// own file because the module mock applies file-wide.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    rename: vi.fn(async () => {
      throw Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' });
    }),
  };
});

function baseConfig(): Config {
  return {
    signingKey: { kid: 'k1', alg: 'RS256', source: 'generate' },
    clients: [
      {
        clientId: 'my-app',
        redirectUris: ['http://localhost:5173/cb'],
        postLogoutRedirectUris: [],
        audience: 'my-api',
      },
    ],
    subjectClaim: 'sub',
    tokenTtlSeconds: 900,
    refreshTokenTtlSeconds: 28800,
    branding: { title: 'T', accentColor: '#000', logoUrl: null },
    profiles: [{ id: 'alice', displayName: 'Alice', email: 'a@x.com', avatar: null, claims: {} }],
  };
}

describe('writeConfigFile when rename returns EBUSY', () => {
  it('rewrites the file in place and leaves no temp file behind', async () => {
    const dir = makeTmpDir('dev-oidc-writer-ebusy-');
    const file = path.join(dir, 'config.json');
    writeFileSync(file, '{"placeholder":true}');

    await writeConfigFile(file, baseConfig());

    expect(JSON.parse(readFileSync(file, 'utf8')).signingKey.kid).toBe('k1');
    expect(readdirSync(dir)).toEqual(['config.json']);
  });
});
