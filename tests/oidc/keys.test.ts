import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKeyMaterial } from '@/oidc/keys.js';
import { makeTmpDir } from '../shared/tmp-dir.js';

describe('createKeyMaterial (generate)', () => {
  it('generates an RS256 keypair when source is "generate"', async () => {
    const km = await createKeyMaterial({ kid: 'k1', alg: 'RS256', source: 'generate' });

    expect(km.kid).toBe('k1');
    expect(km.alg).toBe('RS256');
    expect(km.publicJwk.kid).toBe('k1');
    expect(km.publicJwk.alg).toBe('RS256');
    expect(km.publicJwk.use).toBe('sig');
    expect(km.publicJwk.kty).toBe('RSA');
  });

  it('produces a public JWK without private material', async () => {
    const km = await createKeyMaterial({ kid: 'k1', alg: 'RS256', source: 'generate' });

    expect(km.publicJwk.d).toBeUndefined();
    expect(km.publicJwk.p).toBeUndefined();
    expect(km.publicJwk.q).toBeUndefined();
  });
});

describe('createKeyMaterial (file-backed)', () => {
  const tmpDir = makeTmpDir('dev-oidc-keys-');

  it('generates and persists the key on first call when the file does not exist', async () => {
    const file = path.join(tmpDir, 'new-key.json');
    expect(existsSync(file)).toBe(false);

    const km = await createKeyMaterial({ kid: 'persist-1', alg: 'RS256', source: `file:${file}` });

    expect(km.kid).toBe('persist-1');
    expect(km.publicJwk.kid).toBe('persist-1');
    expect(existsSync(file)).toBe(true);

    const persisted = JSON.parse(readFileSync(file, 'utf8'));
    expect(persisted.kid).toBe('persist-1');
    expect(persisted.privateJwk).toBeDefined();
    expect(persisted.publicJwk).toBeDefined();
    expect(persisted.privateJwk.d).toBeDefined();
    expect(persisted.publicJwk.d).toBeUndefined();
  });

  it('persists a new key through a dangling symlink instead of replacing the link', async () => {
    // A key path can be a link into a shared secrets directory whose target
    // does not exist yet. The generated key belongs at the link's target.
    const secretsDir = makeTmpDir('dev-oidc-keys-secrets-');
    const target = path.join(secretsDir, 'key.json');
    const link = path.join(tmpDir, 'linked-key.json');
    symlinkSync(target, link);

    await createKeyMaterial({ kid: 'linked', alg: 'RS256', source: `file:${link}` });

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target, 'utf8')).kid).toBe('linked');
  });

  it('writes the file with restrictive 0600 permissions (owner read/write only)', async () => {
    const file = path.join(tmpDir, 'perms.json');
    await createKeyMaterial({ kid: 'perms-kid', alg: 'RS256', source: `file:${file}` });

    const mode = statSync(file).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('reuses the persisted key across restarts (same public key on second call)', async () => {
    const file = path.join(tmpDir, 'reuse.json');

    const first = await createKeyMaterial({
      kid: 'reuse-kid',
      alg: 'RS256',
      source: `file:${file}`,
    });
    const second = await createKeyMaterial({
      kid: 'reuse-kid',
      alg: 'RS256',
      source: `file:${file}`,
    });

    expect(second.publicJwk.n).toBe(first.publicJwk.n);
    expect(second.publicJwk.e).toBe(first.publicJwk.e);
    expect(second.publicJwk.kid).toBe('reuse-kid');
  });

  it('creates parent directories if they do not exist', async () => {
    const file = path.join(tmpDir, 'nested', 'dirs', 'key.json');
    await createKeyMaterial({ kid: 'nested-kid', alg: 'RS256', source: `file:${file}` });
    expect(existsSync(file)).toBe(true);
  });

  it('throws when the persisted file has a different kid than configured', async () => {
    const file = path.join(tmpDir, 'kid-mismatch.json');
    await createKeyMaterial({ kid: 'original-kid', alg: 'RS256', source: `file:${file}` });

    await expect(
      createKeyMaterial({ kid: 'different-kid', alg: 'RS256', source: `file:${file}` }),
    ).rejects.toThrow(/has kid "original-kid", but config expects "different-kid"/);
  });

  it('throws a clear error when the persisted file is invalid JSON', async () => {
    const file = path.join(tmpDir, 'corrupt.json');
    writeFileSync(file, '{not json');
    await expect(
      createKeyMaterial({ kid: 'k1', alg: 'RS256', source: `file:${file}` }),
    ).rejects.toThrow(/not valid JSON/);
  });

  it('throws a clear error when the persisted file is missing required fields', async () => {
    const file = path.join(tmpDir, 'malformed.json');
    writeFileSync(file, JSON.stringify({ kid: 'k1' })); // no privateJwk/publicJwk
    await expect(
      createKeyMaterial({ kid: 'k1', alg: 'RS256', source: `file:${file}` }),
    ).rejects.toThrow(/malformed/);
  });

  it('throws a clear error when the persisted JWK is missing kty', async () => {
    const file = path.join(tmpDir, 'no-kty.json');
    writeFileSync(
      file,
      JSON.stringify({ kid: 'k1', privateJwk: { foo: 'bar' }, publicJwk: { foo: 'bar' } }),
    );
    await expect(
      createKeyMaterial({ kid: 'k1', alg: 'RS256', source: `file:${file}` }),
    ).rejects.toThrow(/malformed/);
  });
});

describe('createKeyMaterial (ES256)', () => {
  it('generates an ES256 keypair when alg is ES256', async () => {
    const km = await createKeyMaterial({ kid: 'es-1', alg: 'ES256', source: 'generate' });
    expect(km.alg).toBe('ES256');
    expect(km.publicJwk.alg).toBe('ES256');
    expect(km.publicJwk.kty).toBe('EC');
    expect(km.publicJwk.crv).toBe('P-256');
  });

  it('persists and reloads an ES256 key from file', async () => {
    const tmpDir = makeTmpDir('dev-oidc-es-');
    const file = path.join(tmpDir, 'es-key.json');

    const first = await createKeyMaterial({
      kid: 'es-persist',
      alg: 'ES256',
      source: `file:${file}`,
    });
    const second = await createKeyMaterial({
      kid: 'es-persist',
      alg: 'ES256',
      source: `file:${file}`,
    });

    expect(second.alg).toBe('ES256');
    expect(second.publicJwk.x).toBe(first.publicJwk.x);
    expect(second.publicJwk.y).toBe(first.publicJwk.y);
  });

  it('throws when configured alg differs from persisted alg', async () => {
    const tmpDir = makeTmpDir('dev-oidc-mismatch-');
    const file = path.join(tmpDir, 'rs-key.json');

    await createKeyMaterial({ kid: 'k', alg: 'RS256', source: `file:${file}` });

    await expect(
      createKeyMaterial({ kid: 'k', alg: 'ES256', source: `file:${file}` }),
    ).rejects.toThrow(/has alg "RS256", but config expects "ES256"/);
  });
});

describe('createKeyMaterial (configDir resolution)', () => {
  it('resolves a relative file: path against configDir', async () => {
    const configDir = makeTmpDir('dev-oidc-cfgdir-');
    mkdirSync(path.join(configDir, 'keys'));
    const km = await createKeyMaterial(
      { kid: 'rel', alg: 'RS256', source: 'file:keys/k1.json' },
      { configDir },
    );

    const absoluteExpected = path.join(configDir, 'keys', 'k1.json');
    expect(existsSync(absoluteExpected)).toBe(true);
    expect(km.kid).toBe('rel');
  });

  it('uses an absolute file: path verbatim regardless of configDir', async () => {
    const configDir = makeTmpDir('dev-oidc-cfgdir-');
    const keyDir = makeTmpDir('dev-oidc-keys-');
    const absoluteKey = path.join(keyDir, 'abs.json');

    await createKeyMaterial(
      { kid: 'abs', alg: 'RS256', source: `file:${absoluteKey}` },
      { configDir },
    );

    expect(existsSync(absoluteKey)).toBe(true);
  });

  it('falls back to CWD-relative when configDir is omitted', async () => {
    // Backwards-compat: tests that don't pass configDir should still work
    // because the implementation defaults configDir to process.cwd().
    const tmpDir = makeTmpDir('dev-oidc-cwd-');
    const file = path.join(tmpDir, 'cwd-fallback.json');
    await createKeyMaterial({ kid: 'cwd', alg: 'RS256', source: `file:${file}` });
    expect(existsSync(file)).toBe(true);
  });
});

describe('key file integrity', () => {
  it('rejects a key file whose publicJwk does not match privateJwk', async () => {
    const dir = makeTmpDir('dev-oidc-keys-integrity-');
    const filePath = path.join(dir, 'key.json');
    const config = { kid: 'k1', alg: 'RS256' as const, source: `file:${filePath}` };

    // First boot persists a consistent pair.
    await createKeyMaterial(config, { configDir: dir });

    // Corrupt the public modulus.
    const persisted = JSON.parse(readFileSync(filePath, 'utf8'));
    persisted.publicJwk.n = persisted.publicJwk.n.slice(1) + 'A';
    writeFileSync(filePath, JSON.stringify(persisted));

    await expect(createKeyMaterial(config, { configDir: dir })).rejects.toThrow(
      /publicJwk.*does not match/i,
    );
  });

  it('rejects a key file whose JWKs are missing the public components entirely', async () => {
    const dir = makeTmpDir('dev-oidc-keys-missing-');
    const filePath = path.join(dir, 'key.json');

    // kty-only JWKs pass PersistedKeySchema but carry no public components;
    // this must trip the correspondence check, not a generic import error.
    writeFileSync(
      filePath,
      JSON.stringify({ kid: 'k1', privateJwk: { kty: 'RSA' }, publicJwk: { kty: 'RSA' } }),
    );

    await expect(
      createKeyMaterial(
        { kid: 'k1', alg: 'RS256', source: `file:${filePath}` },
        { configDir: dir },
      ),
    ).rejects.toThrow(/publicJwk.*does not match/i);
  });

  // The key file is meant to be written by dev-oidc, but nothing stops a
  // hand-edited file. JWKS is public, so it may only ever carry public members.
  it.each(['RS256', 'ES256'] as const)(
    'publishes only public members even when the file puts private ones in publicJwk (%s)',
    async (alg) => {
      const dir = makeTmpDir('dev-oidc-keys-leak-');
      const filePath = path.join(dir, 'key.json');
      const config = { kid: 'k1', alg, source: `file:${filePath}` };
      await createKeyMaterial(config, { configDir: dir });
      const persisted = JSON.parse(readFileSync(filePath, 'utf8'));
      persisted.publicJwk = { ...persisted.privateJwk, kid: 'k1', use: 'sig', alg };
      writeFileSync(filePath, JSON.stringify(persisted));

      const { publicJwk } = await createKeyMaterial(config, { configDir: dir });

      const expected =
        alg === 'RS256'
          ? ['alg', 'e', 'kid', 'kty', 'n', 'use']
          : ['alg', 'crv', 'kid', 'kty', 'use', 'x', 'y'];
      expect(Object.keys(publicJwk).sort()).toEqual(expected);
    },
  );

  it('rejects a key file whose privateJwk holds no private key material', async () => {
    const dir = makeTmpDir('dev-oidc-keys-nopriv-');
    const filePath = path.join(dir, 'key.json');
    const config = { kid: 'k1', alg: 'RS256' as const, source: `file:${filePath}` };
    await createKeyMaterial(config, { configDir: dir });
    const persisted = JSON.parse(readFileSync(filePath, 'utf8'));
    persisted.privateJwk = { ...persisted.publicJwk };
    writeFileSync(filePath, JSON.stringify(persisted));

    // Otherwise the first /token call fails with a 500 instead of startup
    // failing with a message that names the file.
    await expect(createKeyMaterial(config, { configDir: dir })).rejects.toThrow(
      new RegExp(`${filePath}.*no private key`),
    );
  });

  it('leaves no temp files behind after saving', async () => {
    const dir = makeTmpDir('dev-oidc-keys-tmp-');
    const filePath = path.join(dir, 'key.json');
    await createKeyMaterial(
      { kid: 'k1', alg: 'RS256', source: `file:${filePath}` },
      { configDir: dir },
    );
    const leftovers = readdirSync(dir).filter((f) => f.includes('.tmp'));
    expect(leftovers).toEqual([]);
  });
});

describe('createKeyMaterial (file-backed, home-relative path)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('expands a leading ~/ to the home directory instead of a literal "~" folder', async () => {
    const home = makeTmpDir('dev-oidc-keys-home-');
    const configDir = makeTmpDir('dev-oidc-keys-cfg-');
    vi.stubEnv('HOME', home);

    await createKeyMaterial(
      { kid: 'tilde', alg: 'RS256', source: 'file:~/keys/dev-oidc.json' },
      { configDir },
    );

    expect(existsSync(path.join(home, 'keys', 'dev-oidc.json'))).toBe(true);
    expect(existsSync(path.join(configDir, '~'))).toBe(false);
  });
});
