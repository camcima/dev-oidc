import { readFileSync, writeFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import path from 'node:path';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@/config/schema.js';
import { createHubServer } from '@/hub/server.js';
import { createDevOidcServer } from '@/server.js';
import { makeTmpDir } from '../shared/tmp-dir.js';

function config(): Config {
  return {
    signingKey: { kid: 'k1', alg: 'RS256', source: 'generate' },
    clients: [
      {
        clientId: 'app',
        redirectUris: ['http://localhost:5173/cb'],
        postLogoutRedirectUris: [],
        audience: 'api',
      },
    ],
    subjectClaim: 'sub',
    tokenTtlSeconds: 900,
    refreshTokenTtlSeconds: 28800,
    branding: { title: 'T', accentColor: '#000', logoUrl: null },
    profiles: [{ id: 'alice', displayName: 'Alice', email: 'a@x.com', avatar: null, claims: {} }],
  };
}

function captureWarnings() {
  const warnings: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      const line = JSON.parse(chunk.toString()) as { level: number; msg: string };
      if (line.level === 40) warnings.push(line.msg);
      done();
    },
  });
  return { logger: pino({ level: 'info' }, stream), warnings };
}

describe('legacy config reload that needs a restart', () => {
  it('warns that a signingKey change does not apply until restart', async () => {
    const { logger, warnings } = captureWarnings();
    const file = path.join(makeTmpDir('dev-oidc-legacy-signing-'), 'config.json');
    writeFileSync(file, JSON.stringify(config()));
    const server = await createDevOidcServer({ config: config(), configFilePath: file, logger });
    try {
      const next = JSON.parse(readFileSync(file, 'utf8')) as Config;
      next.signingKey = { ...next.signingKey, kid: 'k2' };
      writeFileSync(file, JSON.stringify(next));
      await vi.waitFor(
        () =>
          expect(warnings.some((m) => m.includes('signingKey') && m.includes('restart'))).toBe(
            true,
          ),
        { timeout: 5_000, interval: 20 },
      );
    } finally {
      await server.close();
    }
  });
});

describe('login page admin link', () => {
  async function loginPage(configFilePath?: string): Promise<string> {
    const server = await createDevOidcServer({
      config: config(),
      ...(configFilePath !== undefined && { configFilePath }),
      logger: pino({ level: 'silent' }),
    });
    try {
      const query = new URLSearchParams({
        client_id: 'app',
        redirect_uri: 'http://localhost:5173/cb',
        response_type: 'code',
        scope: 'openid',
        code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        code_challenge_method: 'S256',
      });
      const res = await server.app.inject({ method: 'GET', url: `/authorize?${query.toString()}` });
      return res.payload;
    } finally {
      await server.close();
    }
  }

  it('is not shown when the server has no admin UI (no config file)', async () => {
    expect(await loginPage()).not.toContain('Manage profiles');
  });

  it('is shown when the admin UI is served', async () => {
    const file = path.join(makeTmpDir('dev-oidc-admin-link-'), 'config.json');
    writeFileSync(file, JSON.stringify(config()));
    expect(await loginPage(file)).toContain('Manage profiles');
  });
});

describe('hub publicUrl with a path prefix', () => {
  it('warns that the advertised endpoints need a prefix-stripping proxy', async () => {
    const { logger, warnings } = captureWarnings();
    const hubFile = path.join(makeTmpDir('dev-oidc-hub-prefix-'), 'hub.json');
    writeFileSync(
      hubFile,
      JSON.stringify({
        version: '1',
        server: { port: 8095, host: '127.0.0.1', publicUrl: 'http://localhost:8095/idp' },
        tenants: [],
      }),
    );
    const server = await createHubServer({ hubConfigPath: hubFile, logger });
    try {
      expect(warnings.some((m) => m.includes('publicUrl has a path'))).toBe(true);
    } finally {
      await server.close();
    }
  });
});
