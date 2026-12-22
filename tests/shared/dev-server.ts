import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import pino from 'pino';
import { ConfigSchema } from '@/config/schema.js';
import { createDevOidcServer, type CreateServerOptions, type DevOidcServer } from '@/server.js';
import { makeTmpDir } from './tmp-dir.js';

export const REDIRECT_URI = 'http://localhost:3000/cb';

/** A config document with one public and one confidential client. */
export const rawConfig = {
  signingKey: { kid: 'k1' },
  clients: [
    { clientId: 'spa', redirectUris: [REDIRECT_URI], audience: 'api' },
    { clientId: 'web', clientSecret: 's3cret', redirectUris: [REDIRECT_URI], audience: 'api' },
  ],
  profiles: [{ id: 'alice', displayName: 'Alice', email: 'alice@example.test' }],
};

export interface LogLine {
  level: number;
  msg: string;
  [key: string]: unknown;
}

export function captureLogger() {
  const lines: LogLine[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      lines.push(JSON.parse(chunk.toString()) as LogLine);
      done();
    },
  });
  return { logger: pino({ level: 'info' }, stream), lines };
}

export function writeConfig(document: unknown = rawConfig): string {
  const file = path.join(makeTmpDir('dev-oidc-server-'), 'dev-oidc.config.json');
  writeFileSync(file, typeof document === 'string' ? document : JSON.stringify(document, null, 2));
  return file;
}

/** A real single-tenant server over a temporary config file, not listening. */
export async function startDevServer(
  options: Partial<CreateServerOptions> = {},
  document: unknown = rawConfig,
) {
  const { logger, lines } = captureLogger();
  const configFilePath = writeConfig(document);
  const server = await createDevOidcServer({
    config: ConfigSchema.parse(document),
    configFilePath,
    logger,
    ...options,
  });
  return { ...server, configFilePath, lines };
}

type App = DevOidcServer['app'];

/** Runs /authorize and the login page for the confidential client. */
export async function obtainCode(app: App, params: Record<string, string> = {}): Promise<string> {
  const query = new URLSearchParams({
    client_id: 'web',
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: 'openid profile email',
    ...params,
  });
  const page = await app.inject({ url: `/authorize?${query.toString()}` });
  const pendingAuthId = /name="pendingAuthId" value="([^"]+)"/.exec(page.body)?.[1] ?? '';
  const done = await app.inject({
    method: 'POST',
    url: '/authorize/complete',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ pendingAuthId, profileId: 'alice' }).toString(),
  });
  return new URL(String(done.headers.location)).searchParams.get('code') ?? '';
}

export function postToken(app: App, params: Record<string, string>) {
  return app.inject({
    method: 'POST',
    url: '/token',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({
      client_id: 'web',
      client_secret: 's3cret',
      ...params,
    }).toString(),
  });
}
