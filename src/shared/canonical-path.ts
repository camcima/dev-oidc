import { realpathSync } from 'node:fs';
import path from 'node:path';

/**
 * The identity of a file, for deciding whether two configured paths are the
 * same config. Comparing the strings as written let a symlinked directory or a
 * `..` segment register one file as two tenants, each writing it under its own
 * lock. A path that does not exist yet falls back to its resolved form.
 */
export function canonicalPath(filePath: string): string {
  try {
    return realpathSync.native(filePath);
  } catch {
    return path.resolve(filePath);
  }
}
