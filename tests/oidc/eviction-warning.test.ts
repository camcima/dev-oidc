import { Writable } from 'node:stream';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCodeStore } from '@/oidc/codes.js';
import { createEvictionReporter, evictForInsert, type Entry } from '@/oidc/expiring-map.js';
import { createPendingAuthStore } from '@/oidc/pending.js';
import type { Config } from '@/config/schema.js';
import { createDevOidcServer } from '@/server.js';

// When a store is full, inserting a record evicts the oldest live one. A
// flood of /authorize requests can therefore cancel a login in progress, and
// the user only saw "pending auth expired". These evictions are now logged,
// at most once a minute, so the cause is visible.

const pendingRecord = {
  clientId: 'app',
  redirectUri: 'http://localhost/cb',
  nonce: '',
  state: '',
  scope: 'openid',
  responseMode: 'query' as const,
};

afterEach(() => {
  vi.useRealTimers();
});

describe('evictForInsert', () => {
  it('returns how many live entries it had to evict, not counting expired ones', () => {
    const now = Date.now();
    const map = new Map<string, Entry<number>>([
      ['expired', { value: 0, expiresAt: now - 1 }],
      ['live-1', { value: 1, expiresAt: now + 60_000 }],
      ['live-2', { value: 2, expiresAt: now + 60_000 }],
    ]);
    expect(evictForInsert(map, 2)).toBe(1);
    expect([...map.keys()]).toEqual(['live-2']);
  });
});

describe('stores report live evictions', () => {
  it('pending store calls onEvictLive with the count', () => {
    const onEvictLive = vi.fn();
    const store = createPendingAuthStore({ ttlMs: 60_000, maxEntries: 2, onEvictLive });
    store.create(pendingRecord);
    store.create(pendingRecord);
    expect(onEvictLive).not.toHaveBeenCalled();
    store.create(pendingRecord);
    expect(onEvictLive).toHaveBeenCalledWith('pending', 1);
  });

  it('code store reports codes and refresh tokens separately', () => {
    const onEvictLive = vi.fn();
    const store = createCodeStore({ ttlMs: 60_000, maxEntries: 1, onEvictLive });
    const code = {
      clientId: 'app',
      redirectUri: 'x',
      profileId: 'p',
      nonce: '',
      scope: 'openid',
      authTime: 0,
    };
    store.issue(code as never);
    store.issue(code as never);
    expect(onEvictLive).toHaveBeenLastCalledWith('code', 1);
    const refresh = { clientId: 'app', profileId: 'p', scope: 'openid', authTime: 0 };
    store.issueRefresh(refresh as never);
    store.issueRefresh(refresh as never);
    expect(onEvictLive).toHaveBeenLastCalledWith('refresh', 1);
  });
});

describe('createEvictionReporter', () => {
  function capture() {
    const lines: Array<{ level: number; msg: string; evicted?: Record<string, number> }> = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, done) {
        lines.push(JSON.parse(chunk.toString()) as (typeof lines)[number]);
        done();
      },
    });
    return { logger: pino({ level: 'info' }, stream), lines };
  }

  it('warns at once, then at most once a minute with the evictions since', () => {
    vi.useFakeTimers();
    const { logger, lines } = capture();
    const report = createEvictionReporter(logger, { slug: 'app' });
    report('pending', 1);
    report('pending', 1);
    report('code', 3);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.level).toBe(40);
    expect(lines[0]!.evicted).toEqual({ pending: 1 });

    vi.advanceTimersByTime(60_001);
    report('pending', 1);
    expect(lines).toHaveLength(2);
    expect(lines[1]!.evicted).toEqual({ pending: 2, code: 3 });
  });
});

describe('legacy server wiring', () => {
  it('logs a warning when a full pending store evicts a live login', async () => {
    const warnings: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, done) {
        const line = JSON.parse(chunk.toString()) as { level: number; msg: string };
        if (line.level === 40) warnings.push(line.msg);
        done();
      },
    });
    const config: Config = {
      signingKey: { kid: 'k1', alg: 'RS256', source: 'generate' },
      clients: [
        {
          clientId: 'app',
          redirectUris: ['http://localhost/cb'],
          postLogoutRedirectUris: [],
          audience: 'api',
        },
      ],
      subjectClaim: 'sub',
      tokenTtlSeconds: 900,
      refreshTokenTtlSeconds: 28800,
      branding: { title: 'T', accentColor: '#000', logoUrl: null },
      profiles: [],
    };
    const server = await createDevOidcServer({ config, logger: pino({ level: 'info' }, stream) });
    try {
      for (let i = 0; i <= 10_000; i++) server.tenant.pending.create(pendingRecord);
      expect(warnings.some((m) => m.includes('evict'))).toBe(true);
    } finally {
      await server.close();
    }
  });
});

describe('hub registry wiring', () => {
  it('logs a warning naming the tenant when its pending store evicts a live login', async () => {
    const { writeFileSync } = await import('node:fs');
    const path = await import('node:path');
    const { makeTmpDir } = await import('../shared/tmp-dir.js');
    const { createTenantRegistry } = await import('@/hub/registry.js');
    const lines: Array<{ level: number; msg: string; slug?: string }> = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, done) {
        lines.push(JSON.parse(chunk.toString()) as (typeof lines)[number]);
        done();
      },
    });
    const cfg = path.join(makeTmpDir('dev-oidc-evict-hub-'), 'dev-oidc.config.json');
    writeFileSync(
      cfg,
      JSON.stringify({
        signingKey: { kid: 'k1' },
        clients: [{ clientId: 'app', redirectUris: ['http://localhost/cb'], audience: 'api' }],
        profiles: [],
      }),
    );
    const reg = createTenantRegistry({
      publicUrl: 'http://localhost:8095',
      logger: pino({ level: 'info' }, stream),
    });
    try {
      await reg.add({ slug: 'app', configPath: cfg, enabled: true });
      const tenant = reg.list().find((t) => t.slug === 'app');
      if (tenant?.status !== 'active') throw new Error('tenant did not activate');
      for (let i = 0; i <= 10_000; i++) tenant.pending.create(pendingRecord);
      expect(lines.some((l) => l.level === 40 && l.msg.includes('evict') && l.slug === 'app')).toBe(
        true,
      );
    } finally {
      await reg.closeAll();
    }
  });
});
