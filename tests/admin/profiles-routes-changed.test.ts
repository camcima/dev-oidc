import { writeFileSync } from 'node:fs';
import type * as WriterModule from '@/config/writer.js';
import path from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@/config/schema.js';
import { createRuntimeConfig } from '@/config/runtime.js';
import { registerProfilesRoutes } from '@/admin/profiles-routes.js';
import type { ActiveTenantState } from '@/hub/tenant-state.js';
import { makeTmpDir } from '../shared/tmp-dir.js';

// The window between the admin route's read and its write is milliseconds, so
// the writer is made to report a concurrent change instead of racing a real
// one. Isolated in its own file because the module mock applies file-wide.
const seen = vi.hoisted(() => ({ expectedText: undefined as string | undefined }));
vi.mock('@/config/writer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WriterModule>();
  return {
    ...actual,
    writeConfigFile: vi.fn(
      async (
        filePath: string,
        _doc: unknown,
        _format: unknown,
        opts?: { expectedText?: string },
      ) => {
        seen.expectedText = opts?.expectedText;
        throw new actual.ConfigChangedError(filePath);
      },
    ),
  };
});

function baseConfig(): Config {
  return {
    signingKey: { kid: 'k1', alg: 'RS256', source: 'generate' },
    clients: [
      {
        clientId: 'my-app',
        redirectUris: ['http://localhost:5173/cb'],
        postLogoutRedirectUris: [],
        audience: 'my-api',
      },
    ],
    subjectClaim: 'sub',
    tokenTtlSeconds: 900,
    refreshTokenTtlSeconds: 28800,
    branding: { title: 'T', accentColor: '#000', logoUrl: null },
    profiles: [{ id: 'alice', displayName: 'Alice', email: 'a@x.com', avatar: null, claims: {} }],
  };
}

describe('admin edit racing another writer', () => {
  it('answers 409 config_changed, passes the text it read, and leaves the runtime alone', async () => {
    const file = path.join(makeTmpDir('dev-oidc-admin-changed-'), 'config.json');
    const text = JSON.stringify(baseConfig(), null, 2) + '\n';
    writeFileSync(file, text);
    const runtime = createRuntimeConfig(baseConfig());
    const tenant = {
      slug: '(legacy)',
      configPath: file,
      status: 'active',
      issuer: 'http://localhost:8095',
      watcher: null,
      runtime,
    } as unknown as ActiveTenantState;
    const app = Fastify();
    registerProfilesRoutes(app, { getTenant: () => tenant });

    const res = await app.inject({
      method: 'POST',
      url: '/admin/api/profiles',
      payload: { id: 'bob', displayName: 'Bob', email: 'b@x.com' },
    });

    expect(res.statusCode).toBe(409);
    const body = res.json() as { error: string; error_description: string };
    expect(body.error).toBe('config_changed');
    expect(body.error_description).toContain(file);
    expect(seen.expectedText).toBe(text);
    expect(runtime.get().profiles.map((p) => p.id)).toEqual(['alice']);
    await app.close();
  });
});
