import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';

/**
 * Expand a leading `~/` to the user's home directory. Node's `fs` does not
 * interpret tildes (the shell normally does), so a path like
 * `~/certs/dev-oidc.pem` typed into the CLI or hub.json would otherwise be
 * read as a literal `./~/certs/dev-oidc.pem` and fail with ENOENT.
 */
export function expandTildePath(input: string): string {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
  return input;
}

/** Cache location for auto-provisioned mkcert leaf certificates. */
export function defaultCertCacheDir(): string {
  // The XDG spec says a relative value must be ignored. Honouring it would
  // write TLS private keys under whatever directory dev-oidc was started in.
  const xdg = process.env.XDG_CACHE_HOME?.trim();
  const root = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.cache');
  return path.join(root, 'dev-oidc', 'certs');
}

// mkcert's own hostname rule, minus the leading '-' it tolerates. The
// hostnames are passed to mkcert as arguments, and Go's flag parser reads a
// leading-dash argument as a flag: `-cert-file=/some/file` would overwrite
// that file. Restricting the alphabet also keeps whitespace and control
// characters out of the certificate.
const DNS_NAME = /^[0-9a-z_]([0-9a-z._-]*[0-9a-z_-])?$/i;

/**
 * True when `name` is usable as a certificate SAN: an IPv4 or bare IPv6
 * address, or a DNS name, optionally a wildcard such as `*.example.test`.
 */
export function isValidTlsHostname(name: string): boolean {
  if (isIP(name) !== 0) return true;
  const dnsName = name.startsWith('*.') ? name.slice(2) : name;
  return DNS_NAME.test(dnsName);
}

/**
 * True when `host` is usable as a listen host. It also becomes the first
 * default SAN, so it follows the SAN rule, except that a wildcard makes no
 * sense here and an IPv6 address may keep its URL brackets.
 */
export function isValidListenHost(host: string): boolean {
  if (host.startsWith('[') && host.endsWith(']')) return isIP(host.slice(1, -1)) === 6;
  return isIP(host) !== 0 || DNS_NAME.test(host);
}

// URL hostnames keep IPv6 addresses in brackets (`[::1]`), but mkcert only
// accepts the bare address as a SAN.
export function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/** SAN list used when TLS is enabled without explicit hostnames. */
export function defaultTlsHostnames(host: string, publicUrl?: string): string[] {
  const set = new Set<string>([stripIpv6Brackets(host), 'localhost']);
  if (publicUrl) {
    try {
      const url = new URL(publicUrl);
      if (url.hostname) set.add(stripIpv6Brackets(url.hostname));
    } catch {
      // An unparseable publicUrl is reported elsewhere; ignore it here.
    }
  }
  return [...set];
}
