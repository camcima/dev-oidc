import { realpathSync } from 'node:fs';
import { lstat, readlink, realpath } from 'node:fs/promises';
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

// More links than this in one chain is a loop; the OS gives up at a similar depth.
const MAX_LINK_DEPTH = 40;

/**
 * The file a write to `filePath` should land on. An atomic write renames a
 * temp file onto its target, and renaming onto a symlink replaces the link
 * with a regular file, so writers resolve the link first and write next to
 * the real file. A link whose target does not exist yet resolves to that
 * target; a path that is not a link comes back as given.
 */
export async function writeTargetPath(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch {
    // Missing file, or a link to one: follow the links by hand below.
  }
  let current = filePath;
  for (let depth = 0; depth < MAX_LINK_DEPTH; depth++) {
    let isLink: boolean;
    try {
      isLink = (await lstat(current)).isSymbolicLink();
    } catch {
      return current;
    }
    if (!isLink) return current;
    current = path.resolve(path.dirname(current), await readlink(current));
  }
  return current;
}
