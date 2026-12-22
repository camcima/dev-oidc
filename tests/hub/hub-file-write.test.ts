import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runRegister } from '@/cli/hub-commands.js';
import { mutateHubConfig } from '@/hub/loader.js';
import { HubConfigSchema } from '@/hub/schema.js';
import { makeTmpDir } from '../shared/tmp-dir.js';
import { writeConfig } from '../shared/dev-server.js';

function linkedHub() {
  const dir = makeTmpDir('dev-oidc-hub-link-');
  mkdirSync(path.join(dir, 'dotfiles'));
  const real = path.join(dir, 'dotfiles', 'hub.json');
  const link = path.join(dir, 'hub.json');
  writeFileSync(real, '{\n    "version": "1",\n    "tenants": []\n}');
  chmodSync(real, 0o644);
  symlinkSync(real, link);
  return { real, link };
}

describe('writing hub.json', () => {
  it('updates the file a symlink points at and keeps the link', async () => {
    const { real, link } = linkedHub();
    const result = await runRegister({
      hubConfigPath: link,
      configPathArg: writeConfig(),
      slug: 'app',
    });
    expect(result.exitCode).toBe(0);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, 'utf8')).toContain('"slug": "app"');
  });

  it('keeps the file mode, indentation and final newline style', async () => {
    const { real } = linkedHub();
    await mutateHubConfig(real, (hub) => hub);
    expect(statSync(real).mode & 0o777).toBe(0o644);
    const text = readFileSync(real, 'utf8');
    expect(text).toMatch(/^\{\n {4}"version"/);
    expect(text.endsWith('\n')).toBe(false);
  });

  it('shares one lock between a link and its target', async () => {
    const { real, link } = linkedHub();
    writeFileSync(real + '.lock', 'held');
    await expect(mutateHubConfig(link, (hub) => hub, { lockTimeoutMs: 100 })).rejects.toThrow(
      /timed out/,
    );
  });
});

describe('hub.json server.port', () => {
  it('rejects a port above 65535', () => {
    expect(HubConfigSchema.safeParse({ server: { port: 65536 } }).success).toBe(false);
    expect(HubConfigSchema.safeParse({ server: { port: 65535 } }).success).toBe(true);
  });
});
