import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { startDevServer } from '../shared/dev-server.js';

// The edit form submits every field, so a tab opened before another edit would
// write its old values back over the newer ones.
type App = Awaited<ReturnType<typeof startDevServer>>['app'];

async function openEditForm(app: App): Promise<string> {
  const page = await app.inject('/admin');
  return (
    /data-method="PUT"[^>]*data-revision="([^"]+)"/
      .exec(page.body)?.[1]
      ?.replaceAll('&quot;', '"') ?? ''
  );
}

const save = (app: App, revision: string | undefined, fields: Record<string, unknown>) =>
  app.inject({
    method: 'PUT',
    url: '/admin/api/profiles/alice',
    headers: revision === undefined ? {} : { 'if-match': revision },
    payload: { id: 'alice', displayName: 'Alice', email: 'alice@example.test', ...fields },
  });

describe('editing a profile from the admin page', () => {
  it('refuses a save from a tab opened before another edit', async () => {
    const { app, configFilePath } = await startDevServer();
    const stale = await openEditForm(app);
    expect(stale).not.toBe('');
    expect((await save(app, stale, { locale: 'pt-BR' })).statusCode).toBe(200);

    const res = await save(app, stale, { displayName: 'Alice 2', locale: null });
    expect(res.statusCode).toBe(412);
    expect(res.json()).toMatchObject({ error: 'profile_changed' });
    expect(readFileSync(configFilePath, 'utf8')).toContain('pt-BR');

    const fresh = await openEditForm(app);
    expect((await save(app, fresh, { displayName: 'Alice 2' })).statusCode).toBe(200);
    await app.close();
  });

  it('keeps accepting API calls that send no revision', async () => {
    const { app } = await startDevServer();
    expect((await save(app, undefined, { locale: 'en' })).statusCode).toBe(200);
    await app.close();
  });

  it('sends the revision with the form', async () => {
    const { app } = await startDevServer();
    expect((await app.inject('/admin')).body).toContain(
      "headers['if-match'] = form.dataset.revision",
    );
    await app.close();
  });
});
