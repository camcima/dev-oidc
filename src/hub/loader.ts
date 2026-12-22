import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { detectJsonFormat, writeConfigFile } from '@/config/writer.js';
import { writeTargetPath } from '@/shared/canonical-path.js';
import { HubConfigSchema, type HubConfig } from '@/hub/schema.js';

export function defaultHubConfigPath(): string {
  // The XDG spec says a relative value must be ignored. Honouring it put
  // hub.json under whatever directory dev-oidc was started in.
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, 'dev-oidc', 'hub.json');
  return path.join(homedir(), '.config', 'dev-oidc', 'hub.json');
}

const BOOTSTRAP: HubConfig = {
  version: '1',
  server: { port: 8095, host: '127.0.0.1' },
  tenants: [],
};

export interface LoadHubConfigOptions {
  /**
   * Write and return an empty bootstrap config when the file is missing.
   * Defaults to true for startup and CLI paths. The watcher passes false: a
   * hub.json deleted mid-reload must not be recreated empty, which would
   * unmount every tenant.
   */
  createIfMissing?: boolean;
}

export async function loadHubConfig(
  filePath: string,
  options: LoadHubConfigOptions = {},
): Promise<HubConfig> {
  const createIfMissing = options.createIfMissing ?? true;
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code === 'ENOENT' && createIfMissing) {
      await saveHubConfig(filePath, BOOTSTRAP);
      // A copy, so a caller that edits the result can't change what the
      // next bootstrap looks like.
      return structuredClone(BOOTSTRAP);
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`dev-oidc: invalid JSON in hub config ${filePath}: ${message}`, {
      cause: err,
    });
  }

  const result = HubConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`dev-oidc: hub config validation failed:\n${result.error.message}`);
  }
  return result.data;
}

export async function saveHubConfig(filePath: string, config: HubConfig): Promise<void> {
  const target = await writeTargetPath(filePath);
  await mkdir(path.dirname(target), { recursive: true });
  const existing = await readFile(target, 'utf8').catch(() => undefined);
  await writeConfigFile(
    target,
    config,
    existing === undefined ? undefined : detectJsonFormat(existing),
  );
}

const LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_MS = 50;
const LOCK_STALE_MS = 30_000;

export interface MutateHubConfigOptions {
  /** How long to wait for another writer's lock before giving up. */
  lockTimeoutMs?: number;
}

/**
 * Acquire an exclusive lock on hub.json for the duration of `fn`, then
 * release it. Used to serialize concurrent `dev-oidc register`/`unregister`
 * invocations so a load-modify-save sequence cannot interleave with
 * another writer.
 *
 * Lock implementation: best-effort via `O_CREAT|O_EXCL` lockfile (`hub.json.lock`).
 * Stale locks (mtime older than 30s) are reclaimed automatically — this is
 * a single-user developer tool, not a distributed system. The lockfile holds
 * a per-acquisition token, and release deletes it only while it still holds
 * ours.
 */
export async function mutateHubConfig(
  filePath: string,
  fn: (current: HubConfig) => HubConfig | Promise<HubConfig>,
  options: MutateHubConfigOptions = {},
): Promise<HubConfig> {
  // Locked next to the real file, so a symlink and its target share one lock.
  const target = await writeTargetPath(filePath);
  await mkdir(path.dirname(target), { recursive: true });
  const lockPath = `${target}.lock`;
  const deadline = Date.now() + (options.lockTimeoutMs ?? LOCK_TIMEOUT_MS);

  while (true) {
    let handle: FileHandle;
    // Only the lock-file open belongs in this try: an EEXIST thrown by the
    // mutator or the save must surface, not be mistaken for lock contention.
    try {
      handle = await open(lockPath, 'wx', 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;

      // Checked before every retry, including the immediate ones below, so a
      // stale lock that unlink can't remove (a directory, a permission
      // error) still ends in a timeout instead of spinning forever.
      if (Date.now() > deadline) {
        throw new Error(
          `dev-oidc: timed out waiting for ${lockPath}; another process may be editing the hub config. ` +
            `If you're sure no other process is running, delete the lock file manually.`,
          { cause: err },
        );
      }

      try {
        const st = await stat(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          await unlink(lockPath).catch(() => undefined);
          continue;
        }
      } catch {
        // Lock disappeared between EEXIST and stat — retry immediately.
        continue;
      }

      await delay(LOCK_RETRY_MS);
      continue;
    }

    // A holder that outlives LOCK_STALE_MS has its lock reclaimed by a waiter,
    // which then writes its own. The token tells the two apart, so release
    // removes only a lock this call still owns, never the waiter's.
    const token = `${process.pid.toString()}:${randomBytes(8).toString('hex')}`;
    try {
      await handle.writeFile(token, 'utf8');
    } catch (err) {
      await handle.close();
      await unlink(lockPath).catch(() => undefined);
      throw err;
    }

    try {
      const current = await loadHubConfig(filePath);
      const next = await fn(current);
      await saveHubConfig(filePath, next);
      return next;
    } finally {
      await handle.close();
      await releaseLock(lockPath, token);
    }
  }
}

async function releaseLock(lockPath: string, token: string): Promise<void> {
  const owner = await readFile(lockPath, 'utf8').catch(() => undefined);
  if (owner === token) await unlink(lockPath).catch(() => undefined);
}
