import net from 'node:net';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { startLegacy } from '@/cli/legacy.js';
import { createLogger } from '@/logger.js';
import { makeTmpDir } from '../shared/tmp-dir.js';

// startLegacy is what `dev-oidc start --config` actually runs, but every test
// touching it previously mocked it out, leaving the real boot path — config
// load, issuer derivation, listen — with no coverage at all.

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function projectConfig(): string {
  const dir = makeTmpDir('dev-oidc-startlegacy-');
  const file = path.join(dir, 'dev-oidc.config.json');
  writeFileSync(
    file,
    JSON.stringify({
      signingKey: { kid: 'k1' },
      clients: [{ clientId: 'app', redirectUris: ['http://localhost:5173/cb'], audience: 'api' }],
      profiles: [{ id: 'alice', displayName: 'Alice', email: 'alice@example.com' }],
    }),
  );
  return file;
}

describe('startLegacy', () => {
  it('boots a listening server whose discovery matches the derived issuer', async () => {
    const port = await freePort();
    const result = await startLegacy({ configPath: projectConfig(), port, host: '127.0.0.1' });
    try {
      expect(result.issuer).toBe(`http://127.0.0.1:${port}`);

      const res = await fetch(`http://127.0.0.1:${port}/.well-known/openid-configuration`);
      expect(res.status).toBe(200);
      const doc = (await res.json()) as Record<string, string>;
      expect(doc.issuer).toBe(`http://127.0.0.1:${port}`);
      expect(doc.token_endpoint).toBe(`http://127.0.0.1:${port}/token`);
    } finally {
      await result.server.close();
    }
  });

  it('prefers an explicit publicUrl over the listen address for the issuer', async () => {
    const port = await freePort();
    const result = await startLegacy({
      configPath: projectConfig(),
      port,
      host: '127.0.0.1',
      publicUrl: 'https://idp.example.test:8443/',
    });
    try {
      // Trailing slash is stripped so the issuer matches what tokens carry.
      expect(result.issuer).toBe('https://idp.example.test:8443');
      const res = await fetch(`http://127.0.0.1:${port}/.well-known/openid-configuration`);
      const doc = (await res.json()) as Record<string, string>;
      expect(doc.issuer).toBe('https://idp.example.test:8443');
    } finally {
      await result.server.close();
    }
  });

  it('warns when the publicUrl has a path prefix the server itself does not serve', async () => {
    // Routes are mounted at the root, so `/idp/token` only works behind a
    // proxy that strips the prefix. That setup is legitimate, so warn only.
    const port = await freePort();
    const logger = createLogger({ level: 'silent' });
    const warn = vi.spyOn(logger, 'warn');
    const result = await startLegacy({
      configPath: projectConfig(),
      port,
      host: '127.0.0.1',
      publicUrl: 'https://idp.example.test/idp',
      logger,
    });
    try {
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ publicUrl: 'https://idp.example.test/idp', path: '/idp' }),
        expect.stringContaining('path'),
      );
    } finally {
      await result.server.close();
    }
  });

  it('does not warn for a publicUrl without a path', async () => {
    const port = await freePort();
    const logger = createLogger({ level: 'silent' });
    const warn = vi.spyOn(logger, 'warn');
    const result = await startLegacy({
      configPath: projectConfig(),
      port,
      host: '127.0.0.1',
      publicUrl: 'https://idp.example.test/',
      logger,
    });
    try {
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await result.server.close();
    }
  });

  it('serves the tenant admin API, proving the config path was threaded through', async () => {
    const port = await freePort();
    const result = await startLegacy({ configPath: projectConfig(), port, host: '127.0.0.1' });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/admin/api/profiles`, {
        headers: { host: `127.0.0.1:${port}` },
      });
      expect(res.status).toBe(200);
      expect((await res.json()) as unknown[]).toHaveLength(1);
    } finally {
      await result.server.close();
    }
  });

  it('refuses to bind all interfaces without a publicUrl', async () => {
    const port = await freePort();
    await expect(
      startLegacy({ configPath: projectConfig(), port, host: '0.0.0.0' }),
    ).rejects.toThrow(/publicUrl/);
  });

  it('surfaces a config-load failure instead of starting', async () => {
    const dir = makeTmpDir('dev-oidc-startlegacy-bad-');
    const bad = path.join(dir, 'dev-oidc.config.json');
    writeFileSync(bad, '{ not json');
    const port = await freePort();
    await expect(startLegacy({ configPath: bad, port, host: '127.0.0.1' })).rejects.toThrow(
      /invalid JSON/,
    );
  });
});

const fixtureDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/tls');

function byoTls(): { mode: 'byo'; cert: string; key: string } {
  return {
    mode: 'byo',
    cert: path.join(fixtureDir, 'cert.pem'),
    key: path.join(fixtureDir, 'key.pem'),
  };
}

describe('startLegacy with BYO TLS', () => {
  it('serves HTTPS from the supplied cert/key and advertises an https issuer', async () => {
    const port = await freePort();
    const result = await startLegacy({
      configPath: projectConfig(),
      port,
      host: '127.0.0.1',
      tls: {
        mode: 'byo',
        cert: path.join(fixtureDir, 'cert.pem'),
        key: path.join(fixtureDir, 'key.pem'),
      },
    });
    try {
      // TLS flips the derived issuer's scheme; getting this wrong breaks
      // token verification with an issuer mismatch.
      expect(result.issuer).toBe(`https://127.0.0.1:${port}`);

      // The same port also speaks plain HTTP and redirects it upward.
      const res = await fetch(`http://127.0.0.1:${port}/.well-known/jwks.json`, {
        redirect: 'manual',
      });
      expect(res.status).toBe(308);
      expect(res.headers.get('location')).toBe(`https://127.0.0.1:${port}/.well-known/jwks.json`);
    } finally {
      await result.server.close();
    }
  });

  it('resolves relative BYO cert paths against the working directory', async () => {
    const port = await freePort();
    const cwd = process.cwd();
    const rel = (abs: string): string => path.relative(cwd, abs);
    const result = await startLegacy({
      configPath: projectConfig(),
      port,
      host: '127.0.0.1',
      tls: {
        mode: 'byo',
        cert: rel(path.join(fixtureDir, 'cert.pem')),
        key: rel(path.join(fixtureDir, 'key.pem')),
      },
    });
    try {
      expect(result.issuer).toBe(`https://127.0.0.1:${port}`);
    } finally {
      await result.server.close();
    }
  });

  // The Docker image sets DEV_OIDC_PUBLIC_URL=http://localhost:8095. With
  // --tls that value used to win, so discovery advertised an http:// issuer
  // for an HTTPS listener and relying parties rejected every token.
  it('advertises https when DEV_OIDC_PUBLIC_URL is http but TLS is on, and warns', async () => {
    const port = await freePort();
    const logger = createLogger({ level: 'silent' });
    const warn = vi.spyOn(logger, 'warn');
    const result = await startLegacy({
      configPath: projectConfig(),
      port,
      host: '127.0.0.1',
      publicUrl: `http://localhost:${port}`,
      publicUrlFromEnv: true,
      logger,
      tls: byoTls(),
    });
    try {
      expect(result.issuer).toBe(`https://localhost:${port}`);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ publicUrl: `https://localhost:${port}` }),
        expect.stringContaining('DEV_OIDC_PUBLIC_URL'),
      );
    } finally {
      await result.server.close();
    }
  });

  it('keeps an explicit http --public-url with TLS on, but warns', async () => {
    // An explicit flag is the operator's call (a proxy may rewrite the
    // scheme), so it is honoured; the warning flags the likely mistake.
    const port = await freePort();
    const logger = createLogger({ level: 'silent' });
    const warn = vi.spyOn(logger, 'warn');
    const result = await startLegacy({
      configPath: projectConfig(),
      port,
      host: '127.0.0.1',
      publicUrl: `http://localhost:${port}`,
      logger,
      tls: byoTls(),
    });
    try {
      expect(result.issuer).toBe(`http://localhost:${port}`);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ publicUrl: `http://localhost:${port}` }),
        expect.stringContaining('--public-url'),
      );
    } finally {
      await result.server.close();
    }
  });

  it('uses an https DEV_OIDC_PUBLIC_URL with TLS on as is, without a warning', async () => {
    const port = await freePort();
    const logger = createLogger({ level: 'silent' });
    const warn = vi.spyOn(logger, 'warn');
    const result = await startLegacy({
      configPath: projectConfig(),
      port,
      host: '127.0.0.1',
      publicUrl: `https://localhost:${port}`,
      publicUrlFromEnv: true,
      logger,
      tls: byoTls(),
    });
    try {
      expect(result.issuer).toBe(`https://localhost:${port}`);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await result.server.close();
    }
  });

  it('fails with a clear TLS error when the cert file is missing', async () => {
    const port = await freePort();
    await expect(
      startLegacy({
        configPath: projectConfig(),
        port,
        host: '127.0.0.1',
        tls: { mode: 'byo', cert: '/nonexistent/cert.pem', key: '/nonexistent/key.pem' },
      }),
    ).rejects.toThrow(/cannot read TLS cert/);
  });
});
