import { describe, expect, it } from 'vitest';
import {
  computeIssuer,
  deriveDefaultPublicUrl,
  formatHostPort,
  isBindAllHost,
  pickRedirectHost,
  publicUrlPathPrefix,
  requirePublicUrlOrSafeHost,
} from '@/hub/issuer.js';

describe('computeIssuer', () => {
  it('joins publicUrl and slug with a single slash', () => {
    expect(computeIssuer({ publicUrl: 'http://localhost:8095', slug: 'app' })).toBe(
      'http://localhost:8095/app',
    );
  });

  it('strips a trailing slash on publicUrl', () => {
    expect(computeIssuer({ publicUrl: 'http://localhost:8095/', slug: 'app' })).toBe(
      'http://localhost:8095/app',
    );
  });

  it('strips multiple trailing slashes', () => {
    expect(computeIssuer({ publicUrl: 'http://localhost:8095///', slug: 'app' })).toBe(
      'http://localhost:8095/app',
    );
  });

  it('preserves a path component on publicUrl', () => {
    expect(computeIssuer({ publicUrl: 'https://idp.example.com/oidc', slug: 'app' })).toBe(
      'https://idp.example.com/oidc/app',
    );
  });
});

describe('deriveDefaultPublicUrl', () => {
  it('returns http://host:port when tls is not enabled', () => {
    expect(deriveDefaultPublicUrl({ host: '127.0.0.1', port: 8095 })).toBe('http://127.0.0.1:8095');
  });

  it('returns http://host:port when tlsEnabled is explicitly false', () => {
    expect(deriveDefaultPublicUrl({ host: '127.0.0.1', port: 8095, tlsEnabled: false })).toBe(
      'http://127.0.0.1:8095',
    );
  });

  it('returns https://host:port when tlsEnabled is true', () => {
    expect(deriveDefaultPublicUrl({ host: '127.0.0.1', port: 8095, tlsEnabled: true })).toBe(
      'https://127.0.0.1:8095',
    );
  });

  it('brackets an IPv6 loopback host', () => {
    expect(deriveDefaultPublicUrl({ host: '::1', port: 8095 })).toBe('http://[::1]:8095');
  });
});

describe('formatHostPort', () => {
  it('joins an IPv4/hostname host with its port directly', () => {
    expect(formatHostPort('127.0.0.1', 8095)).toBe('127.0.0.1:8095');
    expect(formatHostPort('localhost', 8095)).toBe('localhost:8095');
  });

  it('wraps a bare IPv6 host in brackets', () => {
    expect(formatHostPort('::1', 8095)).toBe('[::1]:8095');
    expect(formatHostPort('fe80::1', 3000)).toBe('[fe80::1]:3000');
  });

  it('does not double-bracket an already-bracketed IPv6 host', () => {
    expect(formatHostPort('[::1]', 8095)).toBe('[::1]:8095');
  });
});

describe('isBindAllHost', () => {
  it.each(['0.0.0.0', '::', '0::', '[::]', '[::0]', '0:0:0:0:0:0:0:0'])('flags %s', (host) => {
    expect(isBindAllHost(host)).toBe(true);
  });

  it.each(['127.0.0.1', 'localhost', '::1', '192.168.1.10'])('does not flag %s', (host) => {
    expect(isBindAllHost(host)).toBe(false);
  });

  // Each of these binds every interface: Node treats an empty host as "any",
  // the resolver reads inet_aton forms like "0" as 0.0.0.0, and
  // ::ffff:0.0.0.0 is the IPv4-mapped any-address.
  it.each(['', '0', '0x0', '0.0', '00', '::0', '::ffff:0.0.0.0', '[::ffff:0.0.0.0]'])(
    'flags the any-address spelled %j',
    (host) => {
      expect(isBindAllHost(host)).toBe(true);
    },
  );

  it.each(['127.1', 'example.com', '10.0.0.1', '::ffff:127.0.0.1', 'not a host'])(
    'does not flag %j',
    (host) => {
      expect(isBindAllHost(host)).toBe(false);
    },
  );
});

describe('pickRedirectHost', () => {
  it('echoes the request Host when it matches the listen host:port', () => {
    expect(
      pickRedirectHost({
        requestHost: '127.0.0.1:8095',
        publicUrl: undefined,
        listenHost: '127.0.0.1',
        listenPort: 8095,
      }),
    ).toBe('127.0.0.1:8095');
  });

  it('echoes the request Host when it matches the publicUrl host', () => {
    expect(
      pickRedirectHost({
        requestHost: 'idp.example.test:8095',
        publicUrl: 'https://idp.example.test:8095',
        listenHost: '0.0.0.0',
        listenPort: 8095,
      }),
    ).toBe('idp.example.test:8095');
  });

  it('rejects an attacker-controlled Host header and falls back to publicUrl host', () => {
    expect(
      pickRedirectHost({
        requestHost: 'evil.example.com',
        publicUrl: 'https://idp.example.test:8095',
        listenHost: '127.0.0.1',
        listenPort: 8095,
      }),
    ).toBe('idp.example.test:8095');
  });

  it('falls back to listenHost:listenPort when no publicUrl and Host is not allowlisted', () => {
    expect(
      pickRedirectHost({
        requestHost: 'evil.example.com',
        publicUrl: undefined,
        listenHost: '127.0.0.1',
        listenPort: 8095,
      }),
    ).toBe('127.0.0.1:8095');
  });

  it('substitutes 127.0.0.1 when bound to 0.0.0.0 with no publicUrl', () => {
    expect(
      pickRedirectHost({
        requestHost: 'evil.example.com',
        publicUrl: undefined,
        listenHost: '0.0.0.0',
        listenPort: 8095,
      }),
    ).toBe('127.0.0.1:8095');
  });

  it('handles an undefined Host header by falling back', () => {
    expect(
      pickRedirectHost({
        requestHost: undefined,
        publicUrl: 'https://idp.example.test:8095',
        listenHost: '127.0.0.1',
        listenPort: 8095,
      }),
    ).toBe('idp.example.test:8095');
  });

  // A Host header without a port means port 80 to the client, but the
  // redirect target is https://, so echoing it sent the client to 443
  // instead of the port dev-oidc listens on.
  it('adds the listen port when the Host header matches the listen host without one', () => {
    expect(
      pickRedirectHost({
        requestHost: '127.0.0.1',
        publicUrl: undefined,
        listenHost: '127.0.0.1',
        listenPort: 8095,
      }),
    ).toBe('127.0.0.1:8095');
    expect(
      pickRedirectHost({
        requestHost: '[::1]',
        publicUrl: undefined,
        listenHost: '::1',
        listenPort: 8095,
      }),
    ).toBe('[::1]:8095');
  });

  it('uses the publicUrl authority when the Host header names its host without the port', () => {
    expect(
      pickRedirectHost({
        requestHost: 'idp.example.test',
        publicUrl: 'https://idp.example.test:8443',
        listenHost: '0.0.0.0',
        listenPort: 8095,
      }),
    ).toBe('idp.example.test:8443');
  });

  it('keeps a port-less publicUrl authority, which is on the default https port', () => {
    // Behind a TLS-terminating proxy the public authority has no port.
    expect(
      pickRedirectHost({
        requestHost: 'idp.example.test',
        publicUrl: 'https://idp.example.test',
        listenHost: '127.0.0.1',
        listenPort: 8095,
      }),
    ).toBe('idp.example.test');
  });

  it('ignores an unparseable publicUrl gracefully', () => {
    expect(
      pickRedirectHost({
        requestHost: 'evil.example.com',
        publicUrl: 'not a url',
        listenHost: '127.0.0.1',
        listenPort: 8095,
      }),
    ).toBe('127.0.0.1:8095');
  });
});

describe('requirePublicUrlOrSafeHost', () => {
  it('throws when binding bind-all without an explicit publicUrl', () => {
    expect(() => requirePublicUrlOrSafeHost({ host: '0.0.0.0' })).toThrow(/refusing to start/i);
    expect(() => requirePublicUrlOrSafeHost({ host: '::' })).toThrow(/refusing to start/i);
  });

  it('passes when binding bind-all but publicUrl is configured', () => {
    expect(() =>
      requirePublicUrlOrSafeHost({ host: '0.0.0.0', publicUrl: 'http://idp.dev:8095' }),
    ).not.toThrow();
  });

  it('passes for loopback hosts even without publicUrl', () => {
    expect(() => requirePublicUrlOrSafeHost({ host: '127.0.0.1' })).not.toThrow();
    expect(() => requirePublicUrlOrSafeHost({ host: 'localhost' })).not.toThrow();
  });
});

describe('publicUrlPathPrefix', () => {
  it('returns null for a root publicUrl, with or without a trailing slash', () => {
    expect(publicUrlPathPrefix('http://localhost:8095')).toBeNull();
    expect(publicUrlPathPrefix('http://localhost:8095/')).toBeNull();
  });

  it('returns the path when the publicUrl has a prefix', () => {
    expect(publicUrlPathPrefix('https://host.test/idp')).toBe('/idp');
    expect(publicUrlPathPrefix('https://host.test/idp/')).toBe('/idp/');
  });

  it('returns null for an unparseable publicUrl', () => {
    expect(publicUrlPathPrefix('not a url')).toBeNull();
  });
});
