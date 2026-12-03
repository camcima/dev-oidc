import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@/config/schema.js';
import { createRuntimeConfig, restartRequiredChanges } from '@/config/runtime.js';

function baseConfig(): Config {
  return {
    signingKey: { kid: 'k1', alg: 'RS256', source: 'generate' },
    clients: [
      {
        clientId: 'a',
        redirectUris: ['http://localhost/cb'],
        postLogoutRedirectUris: [],
        audience: 'aud',
      },
    ],
    subjectClaim: 'sub',
    tokenTtlSeconds: 900,
    refreshTokenTtlSeconds: 28800,
    branding: { title: 'T', accentColor: '#000', logoUrl: null },
    profiles: [],
  };
}

describe('createRuntimeConfig', () => {
  it('exposes the initial config via get()', () => {
    const r = createRuntimeConfig(baseConfig());
    expect(r.get().signingKey.kid).toBe('k1');
  });

  it('updates and notifies handlers when set() receives a different config', () => {
    const r = createRuntimeConfig(baseConfig());
    const handler = vi.fn();
    r.onChange(handler);

    const next = { ...baseConfig(), signingKey: { ...baseConfig().signingKey, kid: 'k2' } };
    r.set(next);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(r.get().signingKey.kid).toBe('k2');
  });

  it('is a no-op when set() receives a content-equal config (same shape, key order differs)', () => {
    const r = createRuntimeConfig(baseConfig());
    const handler = vi.fn();
    r.onChange(handler);

    // Same fields, different property order — canonical form must match.
    const cfg = baseConfig();
    const reordered: Config = {
      profiles: cfg.profiles,
      branding: cfg.branding,
      refreshTokenTtlSeconds: cfg.refreshTokenTtlSeconds,
      tokenTtlSeconds: cfg.tokenTtlSeconds,
      subjectClaim: cfg.subjectClaim,
      clients: cfg.clients,
      signingKey: cfg.signingKey,
    };
    r.set(reordered);

    expect(handler).not.toHaveBeenCalled();
  });

  it('removes the handler when the unsubscribe is called', () => {
    const r = createRuntimeConfig(baseConfig());
    const handler = vi.fn();
    const unsubscribe = r.onChange(handler);
    unsubscribe();
    r.set({ ...baseConfig(), signingKey: { ...baseConfig().signingKey, kid: 'k9' } });
    expect(handler).not.toHaveBeenCalled();
  });
});

// The signing key is turned into key material once, at activation. A reload
// that changes it applies the rest of the file but not the key, and used to
// report a clean "config reloaded" anyway.
describe('restartRequiredChanges', () => {
  it('reports a changed signingKey', () => {
    const next = {
      ...baseConfig(),
      signingKey: { kid: 'k2', alg: 'RS256' as const, source: 'generate' as const },
    };
    expect(restartRequiredChanges(baseConfig(), next)).toEqual(['signingKey']);
  });

  it('reports nothing for changes that apply on reload', () => {
    const next = { ...baseConfig(), tokenTtlSeconds: 60, profiles: [] };
    expect(restartRequiredChanges(baseConfig(), next)).toEqual([]);
  });
});
