import { chmodSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigNotWritableError, writeConfigFile } from '@/config/writer.js';
import type { Config } from '@/config/schema.js';
import { makeTmpDir } from '../shared/tmp-dir.js';

// The Docker image mounts the config as a single file inside a directory the
// runtime user cannot write to. The temp-file + rename write can never work
// there, so the writer has to fall back to rewriting the file in place, and
// say clearly when even that is impossible.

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

// Permission bits do not stop root, so these cases cannot be exercised there.
const runningAsRoot = process.getuid?.() === 0;
const restore: Array<() => void> = [];
afterEach(() => {
  while (restore.length > 0) restore.pop()!();
});

function lockDir(dir: string): void {
  chmodSync(dir, 0o555);
  restore.push(() => chmodSync(dir, 0o755));
}

describe.skipIf(runningAsRoot)('writeConfigFile on a file it cannot replace', () => {
  it('rewrites the file in place when its directory is not writable', async () => {
    const dir = makeTmpDir('dev-oidc-writer-rodir-');
    const file = path.join(dir, 'config.json');
    writeFileSync(file, '{"placeholder":true}');
    lockDir(dir);

    await writeConfigFile(file, baseConfig());

    expect(JSON.parse(readFileSync(file, 'utf8')).signingKey.kid).toBe('k1');
    expect(readdirSync(dir)).toEqual(['config.json']);
  });

  it('throws ConfigNotWritableError naming the file when the file itself is read-only', async () => {
    const dir = makeTmpDir('dev-oidc-writer-rofile-');
    const file = path.join(dir, 'config.json');
    const original = '{"placeholder":true}';
    writeFileSync(file, original);
    chmodSync(file, 0o444);
    lockDir(dir);

    const attempt = writeConfigFile(file, baseConfig());

    await expect(attempt).rejects.toBeInstanceOf(ConfigNotWritableError);
    await expect(attempt).rejects.toThrow(file);
    expect(readFileSync(file, 'utf8')).toBe(original);
  });
});
