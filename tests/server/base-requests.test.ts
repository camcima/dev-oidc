import { describe, expect, it } from 'vitest';
import { rawConfig, startDevServer } from '../shared/dev-server.js';

const DISCOVERY = '/.well-known/openid-configuration';

describe('unexpected Host on OIDC routes', () => {
  it('is served, with one warning per host name', async () => {
    const { app, lines } = await startDevServer();
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({ url: DISCOVERY, headers: { host: 'evil.test:8095' } });
      expect(res.statusCode).toBe(200);
    }
    const warnings = lines.filter((l) => l.level === 40);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ host: 'evil.test' });
    await app.close();
  });

  it.each([
    'localhost:8095',
    'app.localhost',
    '[::1]:8095',
    '192.168.1.5:8095',
    'idp.example.test',
  ])('does not warn for %s', async (host) => {
    const { app, lines } = await startDevServer({ publicUrl: 'https://idp.example.test' });
    await app.inject({ url: DISCOVERY, headers: { host } });
    expect(lines.filter((l) => l.level === 40)).toEqual([]);
    await app.close();
  });

  it('stops warning after a bounded number of names', async () => {
    const { app, lines } = await startDevServer();
    for (let i = 0; i < 40; i++) {
      await app.inject({ url: DISCOVERY, headers: { host: 'h' + String(i) + '.test' } });
    }
    expect(lines.filter((l) => l.level === 40)).toHaveLength(20);
    await app.close();
  });
});

describe('request log', () => {
  it('masks tokens in the query string and keeps the rest', async () => {
    const { app, lines } = await startDevServer();
    await app.inject('/logout?state=xyz&id_token_hint=SECRET.JWT.VALUE');
    const log = JSON.stringify(lines);
    expect(log).not.toContain('SECRET.JWT.VALUE');
    expect(log).toContain('/logout?state=xyz&id_token_hint=[redacted]');
    await app.close();
  });
});

describe('long profile ids', () => {
  it('can be deleted through the admin API', async () => {
    const id = 'x'.repeat(300);
    const { app } = await startDevServer(
      {},
      { ...rawConfig, profiles: [{ id, displayName: 'Long', email: 'l@example.test' }] },
    );
    const res = await app.inject({ method: 'DELETE', url: '/admin/api/profiles/' + id });
    expect(res.statusCode).toBe(204);
    await app.close();
  });
});

describe('login page without profiles', () => {
  it('says that there is nobody to sign in as', async () => {
    const { app } = await startDevServer({}, { ...rawConfig, profiles: [] });
    const res = await app.inject(
      '/authorize?client_id=web&redirect_uri=http://localhost:3000/cb&response_type=code&scope=openid',
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('No profiles configured');
    await app.close();
  });
});
