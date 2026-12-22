import { createHash } from 'node:crypto';
import { decodeJwt } from 'jose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { obtainCode, postToken, REDIRECT_URI, startDevServer } from '../shared/dev-server.js';

const s256 = (v: string): string => createHash('sha256').update(v).digest('base64url');

let app: Awaited<ReturnType<typeof startDevServer>>['app'];

beforeEach(async () => {
  ({ app } = await startDevServer());
});
afterEach(async () => {
  await app.close();
});

const exchange = (code: string, extra: Record<string, string> = {}) =>
  postToken(app, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, ...extra });

describe('PKCE verifier', () => {
  it.each([
    ['shorter than 43 characters', 'a'.repeat(42), 400],
    ['longer than 128 characters', 'a'.repeat(129), 400],
    ['with a character outside the allowed set', 'a'.repeat(42) + '+', 400],
    ['of 43 characters', 'a'.repeat(42) + '~', 200],
    ['of 128 characters', 'a'.repeat(128), 200],
  ])('%s', async (_label, verifier, status) => {
    const code = await obtainCode(app, {
      code_challenge: s256(verifier),
      code_challenge_method: 'S256',
    });
    const res = await exchange(code, { code_verifier: verifier });
    expect(res.statusCode).toBe(status);
    if (status === 400) expect(res.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('is refused when the authorization request had no challenge', async () => {
    const res = await exchange(await obtainCode(app), { code_verifier: 'a'.repeat(43) });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'invalid_grant' });
  });
});

interface Tokens {
  scope: string;
  access_token: string;
  refresh_token: string;
  id_token?: string;
}

describe('refresh scope', () => {
  const refresh = (token: string, extra: Record<string, string> = {}) =>
    postToken(app, { grant_type: 'refresh_token', refresh_token: token, ...extra });
  const signIn = async (): Promise<Tokens> => (await exchange(await obtainCode(app))).json();

  it('can be narrowed, without shrinking the grant', async () => {
    const narrowed = (
      await refresh((await signIn()).refresh_token, { scope: 'openid' })
    ).json<Tokens>();
    expect(narrowed.scope).toBe('openid');
    expect(decodeJwt(narrowed.access_token).scope).toBe('openid');
    expect(decodeJwt(narrowed.id_token!).email).toBeUndefined();
    const full = (await refresh(narrowed.refresh_token)).json<Tokens>();
    expect(full.scope).toBe('openid profile email');
  });

  it('returns no ID token when openid is left out', async () => {
    const res = await refresh((await signIn()).refresh_token, { scope: 'email' });
    expect(res.json<Tokens>().id_token).toBeUndefined();
  });

  it('cannot be widened, and the refresh token stays usable', async () => {
    const { refresh_token } = await signIn();
    const res = await refresh(refresh_token, { scope: 'openid admin:all' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'invalid_scope' });
    expect((await refresh(refresh_token)).statusCode).toBe(200);
  });
});

describe('request objects', () => {
  it.each(['request', 'request_uri'])('refuse %s as unsupported', async (name) => {
    const query = new URLSearchParams({
      client_id: 'web',
      redirect_uri: REDIRECT_URI,
      state: 'xyz',
      [name]: 'value',
    });
    const res = await app.inject('/authorize?' + query.toString());
    expect(res.statusCode).toBe(302);
    const { searchParams } = new URL(String(res.headers.location));
    expect(searchParams.get('error')).toBe(name + '_not_supported');
    expect(searchParams.get('state')).toBe('xyz');
  });

  it('are advertised as unsupported', async () => {
    const res = await app.inject('/.well-known/openid-configuration');
    expect(res.json()).toMatchObject({
      request_parameter_supported: false,
      request_uri_parameter_supported: false,
    });
  });
});

describe('token endpoint', () => {
  it('names the client in user access tokens', async () => {
    const tokens = (await exchange(await obtainCode(app))).json<Tokens>();
    expect(decodeJwt(tokens.access_token).client_id).toBe('web');
  });

  it('answers an unparseable body with an OAuth error that is not cached', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/token',
      headers: { 'content-type': 'application/json' },
      payload: '{',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'invalid_request' });
    expect(res.headers['cache-control']).toBe('no-store');
  });
});
