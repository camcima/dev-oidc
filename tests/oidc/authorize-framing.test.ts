import { describe, expect, it } from 'vitest';
import type { Config } from '@/config/schema.js';
import { createDevOidcServer } from '@/server.js';

// The login page signs a user in with one click, so a page that frames it
// could trick that click (clickjacking). It also carries a single-use
// pendingAuthId that a shared cache must not keep.

const REDIRECT = 'http://localhost:5173/cb';
const config: Config = {
  signingKey: { kid: 'k1', alg: 'RS256', source: 'generate' },
  clients: [
    {
      clientId: 'app',
      redirectUris: [REDIRECT],
      postLogoutRedirectUris: [],
      audience: 'api',
      requirePkce: false,
    },
  ],
  subjectClaim: 'sub',
  tokenTtlSeconds: 900,
  refreshTokenTtlSeconds: 28800,
  branding: { title: 'T', accentColor: '#000', logoUrl: null },
  profiles: [{ id: 'alice', displayName: 'A', email: 'a@x.com', avatar: null, claims: {} }],
};

function authorizeUrl(extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({
    client_id: 'app',
    redirect_uri: REDIRECT,
    response_type: 'code',
    scope: 'openid',
    state: 's1',
    ...extra,
  });
  return `/authorize?${params.toString()}`;
}

async function get(url: string) {
  const server = await createDevOidcServer({ config, issuer: 'http://localhost:8095' });
  try {
    return await server.app.inject({ method: 'GET', url });
  } finally {
    await server.close();
  }
}

describe('login page framing and caching', () => {
  it('forbids framing and caching of the rendered login page', async () => {
    const res = await get(authorizeUrl());
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['content-security-policy']).toBe("frame-ancestors 'none'");
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('leaves the prompt=none redirect untouched so silent renew still works', async () => {
    // Silent renew runs in a hidden iframe; it gets a redirect, never the
    // page, so the anti-framing headers must not appear here.
    const res = await get(authorizeUrl({ prompt: 'none' }));
    expect(res.statusCode).toBe(302);
    const loc = new URL(res.headers.location as string);
    expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
    expect(loc.searchParams.get('error')).toBe('login_required');
    expect(loc.searchParams.get('state')).toBe('s1');
    expect(res.headers['x-frame-options']).toBeUndefined();
    expect(res.headers['content-security-policy']).toBeUndefined();
  });
});
