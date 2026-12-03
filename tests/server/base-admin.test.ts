import { Writable } from 'node:stream';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBaseApp } from '@/server/base.js';

function captureLogger() {
  const lines: Array<{ level: number; msg: string }> = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      lines.push(JSON.parse(chunk.toString()) as { level: number; msg: string });
      done();
    },
  });
  return { logger: pino({ level: 'info' }, stream), lines };
}

async function build(listenHost: string, adminAllowRemote?: boolean) {
  const { logger, lines } = captureLogger();
  const app = await createBaseApp({
    logger,
    listenHost,
    listenPort: 8095,
    publicUrl: 'http://localhost:8095',
    corsOrigins: () => new Set(),
    ...(adminAllowRemote !== undefined && { adminAllowRemote }),
  });
  app.get('/admin/api/test', async () => ({ ok: true }));
  const fromBridge = () =>
    app.inject({
      method: 'GET',
      url: '/admin/api/test',
      remoteAddress: '172.17.0.1',
      headers: { host: 'localhost:8095' },
    });
  return { app, lines, fromBridge };
}

const warnings = (lines: Array<{ level: number; msg: string }>) =>
  lines.filter((l) => l.level === 40).map((l) => l.msg);

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('createBaseApp remote admin access', () => {
  it('refuses non-loopback admin clients by default', async () => {
    vi.stubEnv('DEV_OIDC_ADMIN_ALLOW_REMOTE', '');
    const { app, fromBridge } = await build('0.0.0.0');
    expect((await fromBridge()).statusCode).toBe(403);
    await app.close();
  });

  it('takes the opt-in from DEV_OIDC_ADMIN_ALLOW_REMOTE when no option is passed', async () => {
    vi.stubEnv('DEV_OIDC_ADMIN_ALLOW_REMOTE', '1');
    const { app, fromBridge } = await build('0.0.0.0');
    expect((await fromBridge()).statusCode).toBe(200);
    await app.close();
  });

  it('lets an explicit option override the environment', async () => {
    vi.stubEnv('DEV_OIDC_ADMIN_ALLOW_REMOTE', '1');
    const { app, fromBridge } = await build('0.0.0.0', false);
    expect((await fromBridge()).statusCode).toBe(403);
    await app.close();
  });

  it('warns at startup when the admin API is open to the network', async () => {
    const { app, lines } = await build('0.0.0.0', true);
    expect(warnings(lines).some((m) => m.includes('127.0.0.1:8095:8095'))).toBe(true);
    await app.close();
  });

  it('does not warn when listening on loopback only', async () => {
    const { app, lines } = await build('127.0.0.1', true);
    expect(warnings(lines)).toEqual([]);
    await app.close();
  });
});
