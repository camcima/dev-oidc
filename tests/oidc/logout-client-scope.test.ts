import Fastify from 'fastify';
import * as jose from 'jose';
import { describe, expect, it } from 'vitest';
import type { Config } from '@/config/schema.js';
import { createRuntimeConfig } from '@/config/runtime.js';
import { registerLogout } from '@/oidc/logout.js';
import type { ActiveTenantState } from '@/hub/tenant-state.js';

// RP-Initiated Logout 1.0 section 2: post_logout_redirect_uri must be one
// registered for the client named by client_id or id_token_hint, not for any
// client in the config.

const APP_A = 'http://localhost:5173/';
const APP_B = 'http://localhost:4200/';

function buildConfig(): Config {
  const client = (clientId: string, logoutUri: string) => ({
    clientId,
    redirectUris: [`${logoutUri}cb`],
    postLogoutRedirectUris: [logoutUri],
    audience: 'api',
  });
  return {
    signingKey: { kid: 'k1', alg: 'RS256', source: 'generate' },
    clients: [client('app-a', APP_A), client('app-b', APP_B)],
    subjectClaim: 'sub',
    tokenTtlSeconds: 900,
    refreshTokenTtlSeconds: 28800,
    branding: { title: 'T', accentColor: '#000', logoUrl: null },
    profiles: [],
  };
}

function buildApp() {
  const tenant = {
    slug: '(legacy)',
    configPath: '/dev/null',
    status: 'active',
    issuer: 'http://localhost:8095',
    watcher: null,
    runtime: createRuntimeConfig(buildConfig()),
  } as unknown as ActiveTenantState;
  const app = Fastify();
  registerLogout(app, { getTenant: () => tenant });
  return app;
}

// Signed with a throwaway key: the hint names a client, it is not trusted
// for anything else, and a key rotated by a restart must not break logout.
async function idTokenFor(clientId: string): Promise<string> {
  const { privateKey } = await jose.generateKeyPair('RS256');
  return new jose.SignJWT({ azp: clientId })
    .setProtectedHeader({ alg: 'RS256' })
    .setAudience(clientId)
    .setSubject('alice')
    .setExpirationTime('-1h')
    .sign(privateKey);
}

async function logout(params: Record<string, string>) {
  const app = buildApp();
  const res = await app.inject({
    method: 'GET',
    url: `/logout?${new URLSearchParams(params).toString()}`,
  });
  await app.close();
  return res;
}

describe('logout redirect scoped to the requesting client', () => {
  it("rejects another client's post_logout_redirect_uri when client_id is given", async () => {
    const res = await logout({ client_id: 'app-a', post_logout_redirect_uri: APP_B });
    expect(res.statusCode).toBe(400);
  });

  it("accepts the client's own post_logout_redirect_uri when client_id is given", async () => {
    const res = await logout({ client_id: 'app-a', post_logout_redirect_uri: APP_A });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(APP_A);
  });

  it('rejects an unknown client_id', async () => {
    const res = await logout({ client_id: 'nope', post_logout_redirect_uri: APP_A });
    expect(res.statusCode).toBe(400);
  });

  it("rejects another client's URI when an expired id_token_hint names the client", async () => {
    const hint = await idTokenFor('app-a');
    const res = await logout({ id_token_hint: hint, post_logout_redirect_uri: APP_B });
    expect(res.statusCode).toBe(400);
  });

  it("accepts the hinted client's URI even though the hint is expired", async () => {
    const hint = await idTokenFor('app-b');
    const res = await logout({ id_token_hint: hint, post_logout_redirect_uri: APP_B });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(APP_B);
  });

  it('rejects an id_token_hint that is not a JWT', async () => {
    const res = await logout({ id_token_hint: 'garbage', post_logout_redirect_uri: APP_A });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a repeated client_id instead of ignoring it', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'GET',
      url: `/logout?client_id=app-a&client_id=app-b&post_logout_redirect_uri=${encodeURIComponent(APP_B)}`,
    });
    await app.close();
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: 'invalid_request',
      error_description: 'client_id must be a single string value',
    });
  });

  it('rejects an empty client_id instead of ignoring it', async () => {
    const res = await logout({ client_id: '', post_logout_redirect_uri: APP_B });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'invalid_request' });
  });

  it('rejects an id_token_hint issued to a different client than client_id', async () => {
    const hint = await idTokenFor('app-b');
    const res = await logout({
      client_id: 'app-a',
      id_token_hint: hint,
      post_logout_redirect_uri: APP_A,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'invalid_request' });
  });

  it('rejects an undecodable id_token_hint even when client_id is given', async () => {
    const res = await logout({
      client_id: 'app-a',
      id_token_hint: 'garbage',
      post_logout_redirect_uri: APP_A,
    });
    expect(res.statusCode).toBe(400);
  });

  it('accepts client_id with a matching id_token_hint', async () => {
    const hint = await idTokenFor('app-a');
    const res = await logout({
      client_id: 'app-a',
      id_token_hint: hint,
      post_logout_redirect_uri: APP_A,
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(APP_A);
  });

  it('still accepts any registered URI when neither client_id nor id_token_hint is sent', async () => {
    const res = await logout({ post_logout_redirect_uri: APP_B });
    expect(res.statusCode).toBe(302);
  });
});
