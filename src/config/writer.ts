import { randomBytes } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import type { Config } from '@/config/schema.js';

/**
 * The config file could be read but not written. Admin routes turn this into
 * a 503 whose message names the file, instead of a bare 500.
 */
export class ConfigNotWritableError extends Error {
  constructor(
    readonly filePath: string,
    cause: unknown,
  ) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `the config file ${filePath} is not writable (${reason}). ` +
        'Admin edits need a writable file: in Docker, drop `:ro` from the config mount.',
      { cause },
    );
    this.name = 'ConfigNotWritableError';
  }
}

// Errors that mean "this file cannot be replaced by rename", not "this write
// is broken". EACCES/EPERM/EROFS come from a directory the process cannot
// create files in (the Docker image's /config); EBUSY/EXDEV from renaming onto
// a single-file bind mount, which is a mount point.
const REPLACE_BLOCKED = new Set(['EACCES', 'EPERM', 'EROFS', 'EBUSY', 'EXDEV']);

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

export async function writeConfigFile(filePath: string, config: Config): Promise<void> {
  // Serialize first, so a bad config fails before anything touches the disk.
  const body = JSON.stringify(config, null, 2) + '\n';
  // Unique suffix so concurrent writers never share a temp file.
  const tmpPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmpPath, body, { encoding: 'utf8', mode: 0o600 });
    await rename(tmpPath, filePath);
    return;
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    if (!REPLACE_BLOCKED.has(errorCode(error) ?? '')) throw error;
  }
  // Rewriting in place is not atomic, but it keeps the inode, which is the
  // only way to update a bind-mounted file. Callers already hold the per-path
  // lock, and the watcher waits for writes to settle before reloading.
  try {
    await writeFile(filePath, body, 'utf8');
  } catch (error) {
    throw new ConfigNotWritableError(filePath, error);
  }
}
