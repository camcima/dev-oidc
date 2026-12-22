import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHubServer } from '@/hub/server.js';
import { makeTmpDir } from '../shared/tmp-dir.js';
import { captureLogger } from '../shared/dev-server.js';

const fixtures = path.resolve(import.meta.dirname, '../fixtures/tls');

describe('hub with TLS', () => {
  it.each([
    ['http://localhost:8095', 1],
    ['https://localhost:8095', 0],
  ])('and publicUrl %s logs %i mismatch warning(s)', async (publicUrl, count) => {
    const hubConfigPath = path.join(makeTmpDir('dev-oidc-hub-tls-'), 'hub.json');
    const tls = { cert: path.join(fixtures, 'cert.pem'), key: path.join(fixtures, 'key.pem') };
    writeFileSync(hubConfigPath, JSON.stringify({ version: '1', server: { publicUrl, tls } }));
    const { logger, lines } = captureLogger();
    const server = await createHubServer({ hubConfigPath, logger });
    const warnings = lines.filter((l) => l.level === 40 && l.msg.includes('TLS is enabled'));
    expect(warnings).toHaveLength(count);
    await server.close();
  });
});
