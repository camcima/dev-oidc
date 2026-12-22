import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildAdminAllowedHosts } from '@/admin/guard.js';
import { startDevServer } from '../shared/dev-server.js';

// A proxy or tunnel on the same machine makes every remote client look like a
// loopback peer, so the peer address alone cannot keep the admin API private.
const PUBLIC_URL = 'https://idp.tunnel.test';

afterEach(() => {
  vi.unstubAllEnvs();
});

const getConfig = (
  app: Awaited<ReturnType<typeof startDevServer>>['app'],
  headers: Record<string, string>,
) => app.inject({ url: '/admin/api/config', headers });

describe('admin access through a same-host proxy', () => {
  it.each([
    'forwarded',
    'via',
    'x-forwarded-for',
    'x-forwarded-host',
    'x-real-ip',
    'cf-connecting-ip',
  ])('is refused when the request carries %s', async (header) => {
    const { app } = await startDevServer();
    const res = await getConfig(app, { host: 'localhost:8095', [header]: '203.0.113.9' });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ error_description: string }>().error_description).toContain(
      'DEV_OIDC_ADMIN_ALLOW_REMOTE',
    );
    await app.close();
  });

  it('is refused by public host name even when the proxy adds no headers', async () => {
    const { app } = await startDevServer({ publicUrl: PUBLIC_URL });
    const res = await getConfig(app, { host: 'idp.tunnel.test' });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ error_description: string }>().error_description).toContain(
      'DEV_OIDC_ADMIN_ALLOWED_HOSTS',
    );
    await app.close();
  });

  it('is allowed with the remote opt-in', async () => {
    vi.stubEnv('DEV_OIDC_ADMIN_ALLOW_REMOTE', '1');
    const { app } = await startDevServer({ publicUrl: PUBLIC_URL });
    const res = await getConfig(app, {
      host: 'idp.tunnel.test',
      'x-forwarded-for': '203.0.113.9',
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});

describe('admin access by a local custom host name', () => {
  it('is allowed for names listed in DEV_OIDC_ADMIN_ALLOWED_HOSTS', async () => {
    vi.stubEnv('DEV_OIDC_ADMIN_ALLOWED_HOSTS', 'other.test, IDP.example.test');
    const { app } = await startDevServer({ publicUrl: 'http://idp.example.test:8095' });
    expect((await getConfig(app, { host: 'idp.example.test:8095' })).statusCode).toBe(200);
    expect((await getConfig(app, { host: 'evil.test:8095' })).statusCode).toBe(403);
    await app.close();
  });

  it('needs no setting for a publicUrl under .localhost', () => {
    const allowed = buildAdminAllowedHosts({
      listenHost: '127.0.0.1',
      listenPort: 8095,
      publicUrl: 'https://dev-oidc.localhost:8095',
    });
    expect(allowed.has('dev-oidc.localhost:8095')).toBe(true);
  });
});

const lanAddress = Object.values(networkInterfaces())
  .flat()
  .find((i) => i !== undefined && !i.internal && i.family === 'IPv4')?.address;

describe.skipIf(lanAddress === undefined)('admin access by LAN address', () => {
  const get = (host: string, port: number, headers: Record<string, string> = {}) =>
    new Promise<number | undefined>((resolve, reject) => {
      http
        .get({ host, port, path: '/admin', headers }, (res) => {
          res.resume();
          resolve(res.statusCode);
        })
        .on('error', reject);
    });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // A proxy on this machine can connect to this address too, for clients
  // elsewhere, so the socket alone does not show who is asking.
  it('is refused unless the address is listed', async () => {
    vi.stubEnv('DEV_OIDC_ADMIN_ALLOWED_HOSTS', '');
    const { app } = await startDevServer({ listenHost: lanAddress!, listenPort: 8095 });
    await app.listen({ host: lanAddress!, port: 0 });
    const { port } = app.server.address() as AddressInfo;
    expect(await get(lanAddress!, port)).toBe(403);
    await app.close();
  });

  it('serves a client on this machine when the address is listed', async () => {
    vi.stubEnv('DEV_OIDC_ADMIN_ALLOWED_HOSTS', lanAddress);
    const { app } = await startDevServer({ listenHost: lanAddress!, listenPort: 8095 });
    await app.listen({ host: lanAddress!, port: 0 });
    const { port } = app.server.address() as AddressInfo;
    expect(await get(lanAddress!, port)).toBe(200);
    await app.close();
  });

  it('serves a listed address when listening on every interface', async () => {
    vi.stubEnv('DEV_OIDC_ADMIN_ALLOWED_HOSTS', lanAddress);
    const { app } = await startDevServer({
      listenHost: '0.0.0.0',
      publicUrl: 'http://localhost:8095',
    });
    await app.listen({ host: '0.0.0.0', port: 0 });
    const { port } = app.server.address() as AddressInfo;
    expect(await get(lanAddress!, port)).toBe(200);
    // The peer is local, but the name was chosen by someone else.
    expect(await get(lanAddress!, port, { host: 'evil.test' })).toBe(403);
    await app.close();
  });
});
