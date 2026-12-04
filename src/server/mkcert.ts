import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface MkcertHandle {
  binary: string;
  caroot: string;
}

/**
 * Discriminated result of locating a usable mkcert installation. Returning
 * a tagged union (vs. `null`) lets the tls-loader emit a precise error code:
 *   - `not-found` → mkcert binary not on PATH (suggest install).
 *   - `caroot-uninitialized` → mkcert is installed but `mkcert -install` has
 *     not been run yet (suggest `mkcert -install`). Includes the resolved
 *     CAROOT for the error message.
 *   - `ok` → handle ready to use.
 */
export type FindMkcertResult =
  | { ok: true; handle: MkcertHandle }
  | { ok: false; kind: 'not-found' }
  | { ok: false; kind: 'caroot-uninitialized'; caroot: string };

export interface EnsureCertPairArgs {
  mkcert: MkcertHandle;
  cacheDir: string;
  hostnames: string[];
}

export interface CertPair {
  certPath: string;
  keyPath: string;
}

export interface PathLookupOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  isExecutableFile?: (candidate: string) => Promise<boolean>;
}

async function defaultIsExecutableFile(candidate: string, isWindows: boolean): Promise<boolean> {
  try {
    if (!(await stat(candidate)).isFile()) return false;
    // Windows has no execute bit; PATHEXT already limits what we try.
    if (!isWindows) await access(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Windows environment names are case-insensitive (`Path` is common), but a
// plain object handed in for tests is not.
function envValue(env: NodeJS.ProcessEnv, name: string, isWindows: boolean): string | undefined {
  if (!isWindows) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/**
 * Finds `name` on PATH without asking the shell. `where.exe` searches the
 * current directory before PATH, so a repository that ships its own
 * mkcert.exe would have it run. This walk skips empty and relative entries
 * (which also mean "the current directory") and any entry that is the
 * current directory, and tries each PATHEXT extension on Windows.
 */
export async function findExecutableOnPath(
  name: string,
  options: PathLookupOptions = {},
): Promise<string | null> {
  const isWindows = (options.platform ?? process.platform) === 'win32';
  const env = options.env ?? process.env;
  const pathApi = isWindows ? path.win32 : path.posix;
  const isExecutableFile =
    options.isExecutableFile ??
    ((candidate: string) => defaultIsExecutableFile(candidate, isWindows));
  const normalize = (p: string): string => {
    const resolved = pathApi.resolve(p);
    return isWindows ? resolved.toLowerCase() : resolved;
  };
  const cwd = normalize(options.cwd ?? process.cwd());
  const extensions = isWindows
    ? (envValue(env, 'PATHEXT', true) ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];

  const entries = (envValue(env, 'PATH', isWindows) ?? '').split(pathApi.delimiter);
  for (const raw of entries) {
    // Windows allows quoted entries such as "C:\Program Files\mkcert".
    const dir = isWindows ? raw.trim().replace(/^"(.*)"$/, '$1') : raw;
    if (dir === '' || !pathApi.isAbsolute(dir) || normalize(dir) === cwd) continue;
    for (const ext of extensions) {
      const candidate = pathApi.join(dir, name + ext);
      if (await isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

async function resolveCAROOT(binary: string): Promise<string> {
  if (process.env.CAROOT && process.env.CAROOT.trim().length > 0) {
    return process.env.CAROOT.trim();
  }
  const { stdout } = await execFileAsync(binary, ['-CAROOT']);
  return stdout.trim();
}

export async function findMkcert(lookup: PathLookupOptions = {}): Promise<FindMkcertResult> {
  const binary = await findExecutableOnPath('mkcert', lookup);
  if (!binary) return { ok: false, kind: 'not-found' };
  const caroot = await resolveCAROOT(binary);
  try {
    await access(path.join(caroot, 'rootCA.pem'));
  } catch {
    return { ok: false, kind: 'caroot-uninitialized', caroot };
  }
  return { ok: true, handle: { binary, caroot } };
}

// The key covers the root CA as well as the hostnames. Keyed on hostnames
// alone, a leaf signed by an earlier CA (a container's throwaway CAROOT
// before the host's was mounted, say) kept being served until it expired,
// and browsers that trust only the current CA rejected it.
function cacheKeyFor(hostnames: string[], rootCa: Buffer): string {
  const sorted = [...hostnames].sort();
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(sorted))
    .update(rootCa)
    .digest('hex')
    .slice(0, 16);
}

async function existsAndValid(certPath: string, minDaysRemaining: number): Promise<boolean> {
  try {
    const buf = await readFile(certPath);
    const x509 = new crypto.X509Certificate(buf);
    const notAfter = new Date(x509.validTo).getTime();
    const minMs = Date.now() + minDaysRemaining * 24 * 60 * 60 * 1000;
    return notAfter > minMs;
  } catch {
    return false;
  }
}

export async function ensureCertPair(args: EnsureCertPairArgs): Promise<CertPair> {
  if (args.hostnames.length === 0) {
    throw new Error('ensureCertPair: hostnames must be non-empty');
  }
  await mkdir(args.cacheDir, { recursive: true });
  const rootCa = await readFile(path.join(args.mkcert.caroot, 'rootCA.pem'));
  const key = cacheKeyFor(args.hostnames, rootCa);
  const certPath = path.join(args.cacheDir, `${key}.pem`);
  const keyPath = path.join(args.cacheDir, `${key}-key.pem`);

  const certValid = await existsAndValid(certPath, 30);
  let keyExists: boolean;
  try {
    await stat(keyPath);
    keyExists = true;
  } catch {
    keyExists = false;
  }

  if (!(certValid && keyExists)) {
    // `--` ends flag parsing. Without it, Go's flag parser reads a first
    // hostname such as `-cert-file=/some/file` as a flag. Callers validate
    // hostnames too; this keeps one bad value from becoming a mkcert option.
    await execFileAsync(args.mkcert.binary, [
      '-cert-file',
      certPath,
      '-key-file',
      keyPath,
      '--',
      ...args.hostnames,
    ]);
  }

  return { certPath, keyPath };
}
