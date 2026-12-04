import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '@/config/loader.js';
import { createRuntimeConfig } from '@/config/runtime.js';
import { registerProfilesRoutes } from '@/admin/profiles-routes.js';
import type { ActiveTenantState } from '@/hub/tenant-state.js';
import { makeTmpDir } from '../shared/tmp-dir.js';

// An admin edit used to rewrite the whole file from the parsed config: every
// schema default appeared, keys moved, the indentation changed and the mode
// dropped to 0600, so a one-line change became a large diff. Edits must touch
// only the profile they change and keep the file's own formatting.

// A config as a person writes it: only the required fields, no defaults.
function handWritten() {
  return {
    signingKey: { kid: 'k1' },
    clients: [
      { clientId: 'my-app', redirectUris: ['http://localhost:5173/cb'], audience: 'my-api' },
    ],
    profiles: [
      { id: 'alice', displayName: 'Alice', email: 'a@x.com' },
      { email: 'b@x.com', id: 'bob', displayName: 'Bob', givenName: 'Bobby' },
    ],
  };
}

async function setup(text: string, mode = 0o644) {
  const dir = makeTmpDir('dev-oidc-admin-raw-');
  const file = path.join(dir, 'dev-oidc.config.json');
  writeFileSync(file, text);
  chmodSync(file, mode);
  const runtime = createRuntimeConfig(await loadConfig(file));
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
  return { app, file, runtime };
}

describe('admin profile edits keep the rest of the file as written', () => {
  it('PUT changes only the edited field, keeping 4-space indentation and key order', async () => {
    const before = handWritten();
    const { app, file } = await setup(JSON.stringify(before, null, 4) + '\n');

    const res = await app.inject({
      method: 'PUT',
      url: '/admin/api/profiles/bob',
      payload: { id: 'bob', displayName: 'Robert', email: 'b@x.com' },
    });

    expect(res.statusCode).toBe(200);
    const expected = handWritten();
    expected.profiles[1]!.displayName = 'Robert';
    expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(expected, null, 4) + '\n');
    await app.close();
  });

  it('POST appends only the fields the caller sent', async () => {
    const { app, file } = await setup(JSON.stringify(handWritten(), null, 2) + '\n');

    const res = await app.inject({
      method: 'POST',
      url: '/admin/api/profiles',
      payload: { id: 'carol', displayName: 'Carol', email: 'c@x.com', avatar: null },
    });

    expect(res.statusCode).toBe(201);
    const expected = handWritten() as { profiles: object[] };
    expected.profiles.push({ id: 'carol', displayName: 'Carol', email: 'c@x.com' });
    expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(expected, null, 2) + '\n');
    await app.close();
  });

  it('DELETE removes only that profile, keeping tabs and a missing trailing newline', async () => {
    const { app, file } = await setup(JSON.stringify(handWritten(), null, '\t'));

    const res = await app.inject({ method: 'DELETE', url: '/admin/api/profiles/alice' });

    expect(res.statusCode).toBe(204);
    const expected = handWritten();
    expected.profiles.shift();
    expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(expected, null, '\t'));
    await app.close();
  });

  it('PUT with null clears an optional field by removing its key', async () => {
    const { app, file } = await setup(JSON.stringify(handWritten(), null, 2) + '\n');

    const res = await app.inject({
      method: 'PUT',
      url: '/admin/api/profiles/bob',
      payload: { id: 'bob', displayName: 'Bob', email: 'b@x.com', givenName: null },
    });

    expect(res.statusCode).toBe(200);
    const bob = (JSON.parse(readFileSync(file, 'utf8')) as ReturnType<typeof handWritten>)
      .profiles[1]!;
    expect(bob).toEqual({ email: 'b@x.com', id: 'bob', displayName: 'Bob' });
    await app.close();
  });

  it('keeps the file mode', async () => {
    const { app, file } = await setup(JSON.stringify(handWritten(), null, 2) + '\n', 0o644);

    const res = await app.inject({
      method: 'PUT',
      url: '/admin/api/profiles/alice',
      payload: { id: 'alice', displayName: 'Alice 2', email: 'a@x.com' },
    });

    expect(res.statusCode).toBe(200);
    expect(statSync(file).mode & 0o777).toBe(0o644);
    await app.close();
  });

  it('publishes the parsed config, with defaults, to the runtime', async () => {
    const { app, runtime } = await setup(JSON.stringify(handWritten(), null, 2) + '\n');

    const res = await app.inject({
      method: 'POST',
      url: '/admin/api/profiles',
      payload: { id: 'carol', displayName: 'Carol', email: 'c@x.com' },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({
      id: 'carol',
      displayName: 'Carol',
      email: 'c@x.com',
      avatar: null,
      claims: {},
    });
    const carol = runtime.get().profiles.find((p) => p.id === 'carol');
    expect(carol).toEqual({
      id: 'carol',
      displayName: 'Carol',
      email: 'c@x.com',
      avatar: null,
      claims: {},
    });
    expect(runtime.get().tokenTtlSeconds).toBe(900);
    await app.close();
  });
});
