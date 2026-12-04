import { describe, expect, it } from 'vitest';
import type { Config } from '@/config/schema.js';
import { createDevOidcServer } from '@/server.js';

// A pending authorization keeps state, nonce and scope until the login page
// is submitted or expires. Unbounded, a few thousand large POSTs within the
// pending TTL could hold gigabytes in a long-running hub.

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

function form(overrides: Record<string, string> = {}): string {
  return new URLSearchParams({
    client_id: 'app',
    redirect_uri: REDIRECT,
    response_type: 'code',
    scope: 'openid',
    state: 's1',
    ...overrides,
  }).toString();
}
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

async function postAuthorize(payload: string) {
  const server = await createDevOidcServer({ config, issuer: 'http://localhost:8095' });
  try {
    return await server.app.inject({ method: 'POST', url: '/authorize', headers: FORM, payload });
  } finally {
    await server.close();
  }
}

describe('authorize parameter size limits', () => {
  for (const name of ['state', 'nonce', 'scope'] as const) {
    it(`rejects a ${name} longer than 4096 characters with invalid_request`, async () => {
      const value = name === 'scope' ? `openid ${'x'.repeat(4096)}` : 'x'.repeat(4097);
      const res = await postAuthorize(form({ [name]: value }));
      expect(res.statusCode).toBe(302);
      const loc = new URL(res.headers.location as string);
      expect(loc.searchParams.get('error')).toBe('invalid_request');
      expect(loc.searchParams.get('error_description')).toContain(name);
    });
  }

  it('does not echo an oversized state back in the error redirect', async () => {
    const res = await postAuthorize(form({ state: 'x'.repeat(4097) }));
    expect(res.statusCode).toBe(302);
    const loc = new URL(res.headers.location as string);
    expect(loc.searchParams.get('error')).toBe('invalid_request');
    expect(loc.searchParams.has('state')).toBe(false);
  });

  it('accepts a state of exactly 4096 characters', async () => {
    const res = await postAuthorize(form({ state: 'x'.repeat(4096) }));
    expect(res.statusCode).toBe(200);
    expect(res.payload).toContain('name="pendingAuthId"');
  });

  it('refuses a POST /authorize body larger than 64 KiB', async () => {
    const res = await postAuthorize(form({ padding: 'x'.repeat(64 * 1024) }));
    expect(res.statusCode).toBe(413);
  });

  it('refuses a POST /authorize/complete body larger than 64 KiB', async () => {
    const server = await createDevOidcServer({ config, issuer: 'http://localhost:8095' });
    try {
      const res = await server.app.inject({
        method: 'POST',
        url: '/authorize/complete',
        headers: FORM,
        payload: new URLSearchParams({
          pendingAuthId: 'x',
          profileId: 'alice',
          padding: 'x'.repeat(64 * 1024),
        }).toString(),
      });
      expect(res.statusCode).toBe(413);
    } finally {
      await server.close();
    }
  });
});
