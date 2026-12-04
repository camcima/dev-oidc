import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  defaultHubConfigPath,
  loadHubConfig,
  mutateHubConfig,
  saveHubConfig,
} from '@/hub/loader.js';
import { makeTmpDir } from '../shared/tmp-dir.js';

describe('defaultHubConfigPath', () => {
  it('honors XDG_CONFIG_HOME when set', () => {
    const orig = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = '/custom/xdg';
    try {
      expect(defaultHubConfigPath()).toBe('/custom/xdg/dev-oidc/hub.json');
    } finally {
      if (orig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = orig;
    }
  });

  // The XDG spec says a relative value must be ignored; honouring it put
  // hub.json under whatever directory dev-oidc was started in.
  it.each(['relative/xdg', '   '])('ignores XDG_CONFIG_HOME=%j', (value) => {
    vi.stubEnv('XDG_CONFIG_HOME', value);
    try {
      expect(defaultHubConfigPath()).toBe(path.join(homedir(), '.config', 'dev-oidc', 'hub.json'));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('falls back to ~/.config/dev-oidc/hub.json', () => {
    const orig = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CONFIG_HOME;
    try {
      expect(defaultHubConfigPath()).toMatch(/\/\.config\/dev-oidc\/hub\.json$/);
    } finally {
      if (orig !== undefined) process.env.XDG_CONFIG_HOME = orig;
    }
  });
});

describe('loadHubConfig', () => {
  it('auto-creates an empty hub config when the file does not exist', async () => {
    const tmp = makeTmpDir('dev-oidc-hub-');
    const filePath = path.join(tmp, 'hub.json');
    expect(existsSync(filePath)).toBe(false);

    const config = await loadHubConfig(filePath);

    expect(existsSync(filePath)).toBe(true);
    expect(config.version).toBe('1');
    expect(config.tenants).toEqual([]);
    expect(config.server.port).toBe(8095);
    expect(config.server.host).toBe('127.0.0.1');
  });

  it('writes the bootstrap with mode 0600', async () => {
    const tmp = makeTmpDir('dev-oidc-hub-');
    const filePath = path.join(tmp, 'hub.json');

    await loadHubConfig(filePath);
    const mode = statSync(filePath).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('does not create the file when createIfMissing is false', async () => {
    const tmp = makeTmpDir('dev-oidc-hub-');
    const filePath = path.join(tmp, 'hub.json');

    await expect(loadHubConfig(filePath, { createIfMissing: false })).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(existsSync(filePath)).toBe(false);
  });

  it('returns a fresh bootstrap object on each call', async () => {
    const first = await loadHubConfig(path.join(makeTmpDir('dev-oidc-hub-'), 'hub.json'));
    first.tenants.push({ slug: 'leak', configPath: '/abs/leak.json', enabled: true });

    const second = await loadHubConfig(path.join(makeTmpDir('dev-oidc-hub-'), 'hub.json'));
    expect(second.tenants).toEqual([]);
  });

  it('reads an existing valid hub config', async () => {
    const tmp = makeTmpDir('dev-oidc-hub-');
    const filePath = path.join(tmp, 'hub.json');
    writeFileSync(
      filePath,
      JSON.stringify({
        version: '1',
        server: { port: 9090, host: '0.0.0.0' },
        tenants: [{ slug: 'app', configPath: '/tmp/c.json', enabled: true }],
      }),
    );

    const config = await loadHubConfig(filePath);
    expect(config.server.port).toBe(9090);
    expect(config.tenants).toHaveLength(1);
    expect(config.tenants[0]!.slug).toBe('app');
  });

  it('throws when an existing file is invalid JSON', async () => {
    const tmp = makeTmpDir('dev-oidc-hub-');
    const filePath = path.join(tmp, 'hub.json');
    writeFileSync(filePath, 'not json');

    await expect(loadHubConfig(filePath)).rejects.toThrow(/invalid JSON/);
  });

  it('throws when an existing file fails Zod validation', async () => {
    const tmp = makeTmpDir('dev-oidc-hub-');
    const filePath = path.join(tmp, 'hub.json');
    writeFileSync(
      filePath,
      JSON.stringify({
        version: '2', // bad version
        server: { port: 8095, host: '127.0.0.1' },
        tenants: [],
      }),
    );

    await expect(loadHubConfig(filePath)).rejects.toThrow(/validation/);
  });
});

describe('saveHubConfig', () => {
  it('atomic-writes the hub config (tmp + rename)', async () => {
    const tmp = makeTmpDir('dev-oidc-hub-');
    const filePath = path.join(tmp, 'hub.json');
    await loadHubConfig(filePath); // create initial

    const updated = {
      version: '1' as const,
      server: { port: 9000, host: '127.0.0.1' },
      tenants: [],
    };
    await saveHubConfig(filePath, updated);
    const reread = JSON.parse(readFileSync(filePath, 'utf8'));
    expect(reread.server.port).toBe(9000);
  });
});

describe('mutateHubConfig', () => {
  it('applies the mutator and persists the result under the lock', async () => {
    const tmp = makeTmpDir('dev-oidc-mutate-');
    const filePath = path.join(tmp, 'hub.json');
    const next = await mutateHubConfig(filePath, (current) => ({
      ...current,
      tenants: [{ slug: 'a', configPath: '/abs/path/dev-oidc.config.json', enabled: true }],
    }));
    expect(next.tenants).toHaveLength(1);
    const persisted = JSON.parse(readFileSync(filePath, 'utf8'));
    expect(persisted.tenants[0].slug).toBe('a');
  });

  it('serializes concurrent mutations against the same file', async () => {
    const tmp = makeTmpDir('dev-oidc-concur-');
    const filePath = path.join(tmp, 'hub.json');
    // Race two register-equivalent edits. Without serialization, one
    // would overwrite the other's tenant; with the lockfile both land.
    await Promise.all([
      mutateHubConfig(filePath, (cur) => ({
        ...cur,
        tenants: [
          ...cur.tenants,
          { slug: 'a', configPath: '/abs/a/dev-oidc.config.json', enabled: true },
        ],
      })),
      mutateHubConfig(filePath, (cur) => ({
        ...cur,
        tenants: [
          ...cur.tenants,
          { slug: 'b', configPath: '/abs/b/dev-oidc.config.json', enabled: true },
        ],
      })),
    ]);
    const persisted = JSON.parse(readFileSync(filePath, 'utf8'));
    const slugs = persisted.tenants.map((t: { slug: string }) => t.slug).sort();
    expect(slugs).toEqual(['a', 'b']);
  });

  it('reclaims a stale lockfile (mtime older than the stale threshold)', async () => {
    const tmp = makeTmpDir('dev-oidc-stale-');
    const filePath = path.join(tmp, 'hub.json');
    const lockPath = `${filePath}.lock`;

    // Plant a stale lock: create the lockfile, then push its mtime back
    // by 60 seconds (well past the 30-second stale threshold).
    closeSync(openSync(lockPath, 'wx', 0o600));
    const past = new Date(Date.now() - 60_000);
    utimesSync(lockPath, past, past);

    // mutateHubConfig should reclaim the stale lock and proceed.
    const next = await mutateHubConfig(filePath, (cur) => ({
      ...cur,
      tenants: [
        ...cur.tenants,
        { slug: 'reclaimed', configPath: '/abs/r/dev-oidc.config.json', enabled: true },
      ],
    }));
    expect(next.tenants[0]!.slug).toBe('reclaimed');
    expect(existsSync(lockPath)).toBe(false);
  });

  it('propagates mutator errors so the caller can map them to user-facing exit codes', async () => {
    const tmp = makeTmpDir('dev-oidc-err-');
    const filePath = path.join(tmp, 'hub.json');
    await expect(
      mutateHubConfig(filePath, () => {
        throw new Error('__sentinel__');
      }),
    ).rejects.toThrow('__sentinel__');
    // The lock must be released even after the mutator throws.
    expect(existsSync(`${filePath}.lock`)).toBe(false);
  });

  it('runs the mutator once when it throws an EEXIST error of its own', async () => {
    const tmp = makeTmpDir('dev-oidc-eexist-');
    const filePath = path.join(tmp, 'hub.json');
    let calls = 0;
    const result = mutateHubConfig(filePath, (cur) => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error('__mutator_eexist__'), { code: 'EEXIST' });
      }
      return cur;
    });

    await expect(result).rejects.toThrow('__mutator_eexist__');
    expect(calls).toBe(1);
  });

  it('leaves a lock alone that another process took over while the mutator ran', async () => {
    // A mutator that outlives the stale threshold has its lock reclaimed by a
    // waiter. Releasing must not delete the waiter's lock, or a third process
    // could enter alongside it.
    const tmp = makeTmpDir('dev-oidc-stolen-');
    const filePath = path.join(tmp, 'hub.json');
    const lockPath = `${filePath}.lock`;

    await mutateHubConfig(filePath, (cur) => {
      writeFileSync(lockPath, 'another process');
      return cur;
    });

    expect(readFileSync(lockPath, 'utf8')).toBe('another process');
  });

  it('times out when a stale lock cannot be removed', async () => {
    const tmp = makeTmpDir('dev-oidc-lockdir-');
    const filePath = path.join(tmp, 'hub.json');
    const lockPath = `${filePath}.lock`;

    // A directory at the lock path looks like a stale lock but unlink can
    // never remove it, so only the deadline can end the wait.
    mkdirSync(lockPath);
    const past = new Date(Date.now() - 60_000);
    utimesSync(lockPath, past, past);

    await expect(mutateHubConfig(filePath, (cur) => cur, { lockTimeoutMs: 100 })).rejects.toThrow(
      /timed out waiting/,
    );
  }, 3_000);
});
