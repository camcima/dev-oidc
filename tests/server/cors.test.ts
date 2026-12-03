import { describe, expect, it } from 'vitest';
import type { Config } from '@/config/schema.js';
import { createDevOidcServer } from '@/server.js';
import { configuredOrigins, isLoopbackOrigin } from '@/server/cors.js';

function config(): Config {
  return {
    signingKey: { kid: 'k1', alg: 'RS256', source: 'generate' },
    clients: [
      {
        clientId: 'my-app',
        redirectUris: ['http://app.test:4000/cb'],
        postLogoutRedirectUris: [],
        audience: 'my-api',
      },
    ],
    subjectClaim: 'sub',
    tokenTtlSeconds: 900,
    refreshTokenTtlSeconds: 28800,
    branding: { title: 'T', accentColor: '#000', logoUrl: null },
    profiles: [],
  };
}

describe('isLoopbackOrigin', () => {
  it.each([
    'http://localhost:5173',
    'http://127.0.0.1:3000',
    'http://127.0.0.2:3000',
    'https://app.localhost:8443',
    'http://[::1]:5173',
  ])('accepts %s', (origin) => {
    expect(isLoopbackOrigin(origin)).toBe(true);
  });

  it.each(['https://evil.example', 'http://notlocalhost.com', 'http://10.0.0.5:3000'])(
    'rejects %s',
    (origin) => {
      expect(isLoopbackOrigin(origin)).toBe(false);
    },
  );
});

async function originAllowed(origin: string): Promise<boolean> {
  const server = await createDevOidcServer({ config: config(), issuer: 'http://localhost:8095' });
  try {
    const res = await server.app.inject({
      method: 'GET',
      url: '/.well-known/openid-configuration',
      headers: { origin },
    });
    return res.headers['access-control-allow-origin'] !== undefined;
  } finally {
    await server.close();
  }
}

describe('CORS is limited to local development origins', () => {
  it('allows a loopback origin', async () => {
    expect(await originAllowed('http://localhost:5173')).toBe(true);
  });

  it('allows an origin registered as a client redirect URI', async () => {
    // Supports LAN/mobile and custom-domain setups without extra config.
    expect(await originAllowed('http://app.test:4000')).toBe(true);
  });

  it('refuses an arbitrary public website', async () => {
    expect(await originAllowed('https://evil.example')).toBe(false);
  });

  it('still serves requests that carry no Origin header at all', async () => {
    const server = await createDevOidcServer({ config: config(), issuer: 'http://localhost:8095' });
    try {
      const res = await server.app.inject({
        method: 'GET',
        url: '/.well-known/openid-configuration',
      });
      expect(res.statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });
});

describe('CORS helpers tolerate malformed input', () => {
  it.each(['', 'not a url', 'null', '://missing-scheme'])(
    'treats %o as a non-loopback origin rather than throwing',
    (value) => {
      expect(isLoopbackOrigin(value)).toBe(false);
    },
  );

  it('skips config entries that are not parseable URLs', () => {
    const origins = configuredOrigins(
      [
        {
          ...config(),
          clients: [
            {
              ...config().clients[0]!,
              redirectUris: ['http://good.test:3000/cb', 'nonsense'],
              postLogoutRedirectUris: [],
            },
          ],
        },
      ],
      'also-not-a-url',
    );
    expect([...origins]).toEqual(['http://good.test:3000']);
  });

  it('collects postLogoutRedirectUris as well as redirectUris', () => {
    const origins = configuredOrigins(
      [
        {
          ...config(),
          clients: [
            {
              ...config().clients[0]!,
              redirectUris: ['http://a.test:1/cb'],
              postLogoutRedirectUris: ['http://b.test:2/bye'],
            },
          ],
        },
      ],
      undefined,
    );
    expect([...origins].sort()).toEqual(['http://a.test:1', 'http://b.test:2']);
  });

  it('skips values whose origin is opaque instead of allowlisting "null"', () => {
    // A custom-scheme redirect URI (native apps) or a scheme-less publicUrl
    // parses as a URL but has the opaque origin "null", which browsers send
    // as the Origin header from sandboxed iframes and file:// pages.
    const origins = configuredOrigins(
      [
        {
          ...config(),
          clients: [
            {
              ...config().clients[0]!,
              redirectUris: ['com.example.app:/callback', 'http://good.test:3000/cb'],
              postLogoutRedirectUris: [],
            },
          ],
        },
      ],
      'localhost:8095',
    );
    expect([...origins]).toEqual(['http://good.test:3000']);
  });
});

// /authorize and /authorize/complete are pages a browser navigates to, never
// endpoints a script needs to read. With response_mode=form_post the complete
// step returns the authorization code in its body, so CORS on it let any
// allowed origin's script mint tokens with no user interaction.
describe('CORS stays off the navigation endpoints', () => {
  async function allowOriginHeader(method: 'GET' | 'POST', url: string, payload?: string) {
    const server = await createDevOidcServer({ config: config(), issuer: 'http://localhost:8095' });
    try {
      const res = await server.app.inject({
        method,
        url,
        headers: {
          origin: 'http://localhost:5173',
          ...(payload !== undefined && { 'content-type': 'application/x-www-form-urlencoded' }),
        },
        ...(payload !== undefined && { payload }),
      });
      return res.headers['access-control-allow-origin'];
    } finally {
      await server.close();
    }
  }

  it('sends no Access-Control-Allow-Origin on GET /authorize', async () => {
    const query = new URLSearchParams({
      client_id: 'my-app',
      redirect_uri: 'http://app.test:4000/cb',
      response_type: 'code',
      scope: 'openid',
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      code_challenge_method: 'S256',
    });
    expect(await allowOriginHeader('GET', `/authorize?${query.toString()}`)).toBeUndefined();
  });

  it('sends no Access-Control-Allow-Origin on POST /authorize/complete', async () => {
    const payload = 'pendingAuthId=x&profileId=y';
    expect(await allowOriginHeader('POST', '/authorize/complete', payload)).toBeUndefined();
  });

  it('keeps CORS on the token endpoint, which SPAs call from script', async () => {
    expect(await allowOriginHeader('POST', '/token', 'grant_type=x')).toBe('http://localhost:5173');
  });
});
