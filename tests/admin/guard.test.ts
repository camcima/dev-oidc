import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  adminAllowRemoteFromEnv,
  buildAdminAllowedHosts,
  registerAdminGuard,
} from '@/admin/guard.js';

describe('buildAdminAllowedHosts', () => {
  it('includes the configured listen host:port and bare host', () => {
    const allowed = buildAdminAllowedHosts({ listenHost: '127.0.0.1', listenPort: 8095 });
    expect(allowed.has('127.0.0.1:8095')).toBe(true);
    expect(allowed.has('127.0.0.1')).toBe(true);
  });

  it('adds loopback aliases when binding loopback', () => {
    const allowed = buildAdminAllowedHosts({ listenHost: '127.0.0.1', listenPort: 8095 });
    expect(allowed.has('localhost:8095')).toBe(true);
    expect(allowed.has('localhost')).toBe(true);
    expect(allowed.has('[::1]:8095')).toBe(true);
  });

  it('adds loopback aliases when binding bind-all', () => {
    const allowed = buildAdminAllowedHosts({ listenHost: '0.0.0.0', listenPort: 8095 });
    expect(allowed.has('localhost:8095')).toBe(true);
    expect(allowed.has('127.0.0.1:8095')).toBe(true);
    // does not add the bind-all host itself
    expect(allowed.has('0.0.0.0:8095')).toBe(false);
  });

  it('honors a non-local publicUrl host only when opted in', () => {
    const input = {
      listenHost: '127.0.0.1',
      listenPort: 8095,
      publicUrl: 'https://idp.example.com',
    };
    const has = (extra: object) =>
      buildAdminAllowedHosts({ ...input, ...extra }).has('idp.example.com');
    expect(has({})).toBe(false);
    expect(has({ allowRemote: true })).toBe(true);
    expect(has({ extraHosts: ['idp.example.com'] })).toBe(true);
  });
});

describe('admin guard', () => {
  let app: FastifyInstance;

  beforeEach(() => {
    app = Fastify();
    registerAdminGuard(app, {
      allowedHosts: buildAdminAllowedHosts({ listenHost: '127.0.0.1', listenPort: 8095 }),
    });
    app.get('/admin/api/test', async () => ({ ok: true }));
    app.get('/some-tenant/.well-known/jwks.json', async () => ({ keys: [] }));
  });

  afterEach(async () => {
    await app.close();
  });

  it('allows admin requests with same-origin Host', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/admin/api/test',
      headers: { host: 'localhost:8095' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('allows the default fastify-inject Host (localhost:80) via :80 normalization', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/api/test' });
    expect(res.statusCode).toBe(200);
  });

  it('forbids framing admin responses, including rejected and unknown admin paths', async () => {
    // A page on another origin could otherwise frame the admin UI and trick a
    // click into a profile edit.
    for (const [url, host] of [
      ['/admin/api/test', 'localhost:8095'],
      ['/admin/api/test', 'evil.com'],
      ['/admin/nope', 'localhost:8095'],
    ] as const) {
      const res = await app.inject({ method: 'GET', url, headers: { host } });
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['content-security-policy']).toBe("frame-ancestors 'none'");
    }
  });

  it('leaves framing headers off non-admin routes', async () => {
    const res = await app.inject({ method: 'GET', url: '/some-tenant/.well-known/jwks.json' });
    expect(res.headers['x-frame-options']).toBeUndefined();
    expect(res.headers['content-security-policy']).toBeUndefined();
  });

  it('rejects admin requests with a foreign Host (DNS rebinding defense)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/admin/api/test',
      headers: { host: 'evil.com' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('rejects admin requests with cross-site Sec-Fetch-Site', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/admin/api/test',
      headers: { host: 'localhost:8095', 'sec-fetch-site': 'cross-site' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('rejects admin requests with foreign Origin', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/admin/api/test',
      headers: { host: 'localhost:8095', origin: 'https://evil.com' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('accepts admin requests with same-origin Origin', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/admin/api/test',
      headers: { host: 'localhost:8095', origin: 'http://localhost:8095' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('does not block non-admin (OIDC) routes', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/some-tenant/.well-known/jwks.json',
      headers: { host: 'evil.com', origin: 'https://evil.com' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('does not match sibling paths beginning with the literal "admin"', async () => {
    // `/administer` and `/admin-foo` should NOT trigger the guard. We
    // register a probe route and verify it serves with a foreign Host —
    // the guard would have rejected if it had matched.
    app.get('/administer', async () => ({ ok: true }));
    app.get('/admin-foo', async () => ({ ok: true }));
    for (const url of ['/administer', '/admin-foo']) {
      const res = await app.inject({
        method: 'GET',
        url,
        headers: { host: 'evil.com', origin: 'https://evil.com' },
      });
      expect(res.statusCode, url).toBe(200);
    }
  });

  // Fastify's router decodes percent-escapes before matching, so a guard that
  // compared the raw URL let `/%61dmin/...` reach admin handlers unchecked.
  it.each([
    '/%61dmin/api/test',
    '/adm%69n/api/test',
    '/%61%64%6d%69%6e/api/test',
    '/admin/%61pi/test',
    '/%41dmin/api/test',
  ])('rejects a foreign Host on the percent-encoded admin path %s', async (url) => {
    app.post('/admin/api/test', async () => ({ ok: true }));
    const res = await app.inject({
      method: 'POST',
      url,
      headers: { host: 'evil.test', origin: 'https://evil.test', 'sec-fetch-site': 'cross-site' },
    });
    expect(res.statusCode).not.toBe(200);
  });

  it('rejects cross-site Fetch Metadata on an encoded admin path with an allowed Host', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/%61dmin/api/test',
      headers: { host: 'localhost:8095', 'sec-fetch-site': 'cross-site' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('still matches /admin with a query string', async () => {
    app.get('/admin', async () => ({ ok: true }));
    const res = await app.inject({
      method: 'GET',
      url: '/admin?foo=bar',
      headers: { host: 'evil.com' },
    });
    expect(res.statusCode).toBe(403);
  });
});

// The Host allowlist is a DNS-rebinding control: any non-browser client can
// send `Host: localhost:8095`. When dev-oidc listens on a non-loopback address,
// only the peer address keeps the unauthenticated admin API off the network.
describe('admin guard peer address', () => {
  function appWith(allowRemote: boolean): FastifyInstance {
    const app = Fastify();
    registerAdminGuard(app, {
      allowedHosts: buildAdminAllowedHosts({ listenHost: '0.0.0.0', listenPort: 8095 }),
      allowRemote,
    });
    app.get('/admin/api/test', async () => ({ ok: true }));
    app.get('/some-tenant/.well-known/jwks.json', async () => ({ keys: [] }));
    return app;
  }

  const fromPeer = (app: FastifyInstance, remoteAddress: string, url = '/admin/api/test') =>
    app.inject({ method: 'GET', url, remoteAddress, headers: { host: 'localhost:8095' } });

  it('rejects an admin request from a non-loopback peer even with a loopback Host', async () => {
    const app = appWith(false);
    const res = await fromPeer(app, '192.168.1.50');
    expect(res.statusCode).toBe(403);
    expect(res.json<{ error_description: string }>().error_description).toContain(
      'DEV_OIDC_ADMIN_ALLOW_REMOTE',
    );
    await app.close();
  });

  it.each(['127.0.0.1', '127.0.0.2', '::1', '::ffff:127.0.0.1'])(
    'accepts an admin request from loopback peer %s',
    async (peer) => {
      const app = appWith(false);
      expect((await fromPeer(app, peer)).statusCode).toBe(200);
      await app.close();
    },
  );

  it('accepts a non-loopback peer when remote admin access is allowed', async () => {
    const app = appWith(true);
    expect((await fromPeer(app, '172.17.0.1')).statusCode).toBe(200);
    await app.close();
  });

  it('never restricts OIDC routes by peer address', async () => {
    const app = appWith(false);
    const res = await fromPeer(app, '192.168.1.50', '/some-tenant/.well-known/jwks.json');
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});

describe('adminAllowRemoteFromEnv', () => {
  it.each(['1', 'true', 'TRUE', ' yes '])('reads %j as allowed', (value) => {
    expect(adminAllowRemoteFromEnv({ DEV_OIDC_ADMIN_ALLOW_REMOTE: value })).toBe(true);
  });

  it.each([undefined, '', '0', 'false', 'no'])('reads %j as not allowed', (value) => {
    expect(adminAllowRemoteFromEnv({ DEV_OIDC_ADMIN_ALLOW_REMOTE: value })).toBe(false);
  });
});

// Origin/Referer must name this exact origin. Comparing the claimed host with
// the Host allowlist let a different port (`http://localhost` against
// :8095) or scheme through, because that allowlist holds bare hostnames.
describe('admin guard origin check', () => {
  let app: FastifyInstance;

  beforeEach(() => {
    app = Fastify();
    registerAdminGuard(app, {
      allowedHosts: buildAdminAllowedHosts({
        listenHost: '127.0.0.1',
        listenPort: 8095,
        publicUrl: 'https://idp.example.com',
        extraHosts: ['idp.example.com'],
      }),
      publicUrl: 'https://idp.example.com',
    });
    app.post('/admin/api/test', async () => ({ ok: true }));
  });

  afterEach(async () => {
    await app.close();
  });

  const post = (headers: Record<string, string>) =>
    app.inject({ method: 'POST', url: '/admin/api/test', headers });

  it.each([
    ['another port on the same host', 'http://localhost'],
    ['another scheme on the same host:port', 'https://localhost:8095'],
    ['an explicit :443 on plain http', 'http://localhost:443'],
  ])('rejects an Origin from %s', async (_label, origin) => {
    expect((await post({ host: 'localhost:8095', origin })).statusCode).toBe(403);
  });

  it('rejects an empty Origin instead of skipping the check', async () => {
    const res = await post({ host: 'localhost:8095', origin: '', referer: 'https://evil.com/' });
    expect(res.statusCode).toBe(403);
  });

  it('rejects a Referer that is not an absolute URL', async () => {
    expect((await post({ host: 'localhost:8095', referer: 'not a url' })).statusCode).toBe(403);
  });

  it('rejects a Referer from another port when Origin is absent', async () => {
    const res = await post({ host: 'localhost:8095', referer: 'http://localhost/page' });
    expect(res.statusCode).toBe(403);
  });

  it('accepts a same-origin Referer when Origin is absent', async () => {
    const res = await post({ host: 'localhost:8095', referer: 'http://localhost:8095/admin' });
    expect(res.statusCode).toBe(200);
  });

  it('treats a default port in Host as the same origin', async () => {
    expect((await post({ host: 'localhost:80', origin: 'http://localhost' })).statusCode).toBe(200);
  });

  it('accepts the publicUrl origin when TLS ends at a proxy in front of dev-oidc', async () => {
    const res = await post({ host: 'idp.example.com', origin: 'https://idp.example.com' });
    expect(res.statusCode).toBe(200);
  });
});
