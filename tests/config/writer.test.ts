import { lstatSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigChangedError, writeConfigFile } from '@/config/writer.js';
import type { Config } from '@/config/schema.js';
import { makeTmpDir } from '../shared/tmp-dir.js';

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
    branding: { title: 'Dev OIDC Login', accentColor: '#1f6feb', logoUrl: null },
    profiles: [{ id: 'alice', displayName: 'Alice', email: 'a@x.com', avatar: null, claims: {} }],
  };
}

describe('writeConfigFile', () => {
  const dir = makeTmpDir('dev-oidc-writer-');

  it('writes the config atomically (tmp + rename) with 2-space indent', async () => {
    const file = path.join(dir, 'config.json');
    writeFileSync(file, '{"placeholder":true}');

    await writeConfigFile(file, baseConfig());

    const content = readFileSync(file, 'utf8');
    const parsed = JSON.parse(content);
    expect(parsed.signingKey.kid).toBe('k1');
    expect(content).toContain('\n  "signingKey"');
  });

  it('leaves the target file unchanged on error (atomic)', async () => {
    const file = path.join(dir, 'config2.json');
    const original = '{"placeholder":true}';
    writeFileSync(file, original);

    // Force a serialization error by passing a config with a circular ref
    const bad = baseConfig() as unknown as Record<string, unknown>;
    bad.self = bad;

    await expect(writeConfigFile(file, bad as unknown as Config)).rejects.toThrow();
    expect(readFileSync(file, 'utf8')).toBe(original);
  });

  it('writes through a symlinked config instead of replacing the link', async () => {
    // The write lock follows the link (it keys on the real file), so the write
    // must too: renaming onto the link left the real file stale and turned
    // the link into an unrelated regular file.
    const realDir = makeTmpDir('dev-oidc-writer-real-');
    const real = path.join(realDir, 'real.json');
    writeFileSync(real, '{"placeholder":true}');
    const link = path.join(dir, 'linked.json');
    symlinkSync(real, link);

    await writeConfigFile(link, baseConfig());

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, 'utf8')).signingKey.kid).toBe('k1');
  });
});

// Admin edits read the file, change one profile and write it back. Another
// process (an editor, a second dev-oidc) writing in between used to be
// silently overwritten; the write now fails instead.
describe('writeConfigFile with an expected current text', () => {
  const dir = makeTmpDir('dev-oidc-writer-cas-');

  it('writes when the file still holds the text that was read', async () => {
    const file = path.join(dir, 'same.json');
    writeFileSync(file, '{"read":true}\n');
    await writeConfigFile(file, { written: true }, undefined, { expectedText: '{"read":true}\n' });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ written: true });
  });

  it('throws ConfigChangedError and keeps the newer file when it changed since the read', async () => {
    const file = path.join(dir, 'changed.json');
    writeFileSync(file, '{"edited":"elsewhere"}\n');
    await expect(
      writeConfigFile(file, { written: true }, undefined, { expectedText: '{"read":true}\n' }),
    ).rejects.toBeInstanceOf(ConfigChangedError);
    expect(readFileSync(file, 'utf8')).toBe('{"edited":"elsewhere"}\n');
    expect(readdirSync(dir).filter((f) => f.includes('.tmp'))).toEqual([]);
  });
});
