import { randomBytes } from 'node:crypto';
import { chmod, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { writeTargetPath } from '@/shared/canonical-path.js';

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

/**
 * The config file changed between the caller's read and this write: an editor
 * save, or another dev-oidc process serving the same file. The write is
 * abandoned so the newer content survives; admin routes answer 409.
 */
export class ConfigChangedError extends Error {
  constructor(readonly filePath: string) {
    super(
      `the config file ${filePath} changed on disk while this edit was being saved; ` +
        'reload and apply the edit again',
    );
    this.name = 'ConfigChangedError';
  }
}

export interface WriteConfigOptions {
  /**
   * The text the caller read and based its edit on. When given, the write
   * goes ahead only if the file still holds exactly this text. The per-path
   * lock covers one process; this catches writers outside it. Content, not
   * mtime, is compared, because mtime resolution can hide a quick edit. A
   * write landing between this check and the rename is not caught, but that
   * window is the length of one rename.
   */
  expectedText?: string;
}

async function assertUnchanged(
  filePath: string,
  target: string,
  expectedText: string | undefined,
): Promise<void> {
  if (expectedText === undefined) return;
  const now = await readFile(target, 'utf8').catch(() => undefined);
  if (now !== expectedText) throw new ConfigChangedError(filePath);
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

/** How a JSON file is laid out, so a rewrite can keep the user's style. */
export interface JsonFormat {
  indent: string;
  trailingNewline: boolean;
}

const DEFAULT_FORMAT: JsonFormat = { indent: '  ', trailingNewline: true };

/**
 * Reads the indentation and final newline from a JSON file's text. The first
 * indented line sits one level deep, so its leading whitespace is the unit. A
 * file with no indented line (minified, or `{}`) gets two spaces.
 */
export function detectJsonFormat(text: string): JsonFormat {
  const indent = /\n([ \t]+)\S/.exec(text)?.[1] ?? DEFAULT_FORMAT.indent;
  return { indent, trailingNewline: text.endsWith('\n') };
}

// A new file may hold client secrets, so only its owner may read it. An
// existing file keeps whatever mode its owner gave it.
const NEW_FILE_MODE = 0o600;

async function currentMode(filePath: string): Promise<number> {
  try {
    return (await stat(filePath)).mode & 0o7777;
  } catch {
    return NEW_FILE_MODE;
  }
}

export async function writeConfigFile(
  filePath: string,
  document: unknown,
  format: JsonFormat = DEFAULT_FORMAT,
  options: WriteConfigOptions = {},
): Promise<void> {
  // Serialize first, so a bad config fails before anything touches the disk.
  const body = JSON.stringify(document, null, format.indent) + (format.trailingNewline ? '\n' : '');
  // Write to the file a symlink points at, not the link itself: renaming onto
  // the link would replace it with a regular file and leave the real config,
  // the one the write lock is keyed on, unchanged.
  const target = await writeTargetPath(filePath);
  // The rename swaps in a new inode, so the temp file has to carry the mode.
  const mode = await currentMode(target);
  // Unique suffix so concurrent writers never share a temp file.
  const tmpPath = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmpPath, body, { encoding: 'utf8', mode: NEW_FILE_MODE });
    // Set after writing: the umask can narrow the mode given at creation.
    await chmod(tmpPath, mode);
    await assertUnchanged(filePath, target, options.expectedText);
    await rename(tmpPath, target);
    return;
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    if (!REPLACE_BLOCKED.has(errorCode(error) ?? '')) throw error;
  }
  await assertUnchanged(filePath, target, options.expectedText);
  // Rewriting in place is not atomic, but it keeps the inode, which is the
  // only way to update a bind-mounted file. Callers already hold the per-path
  // lock, and the watcher waits for writes to settle before reloading.
  try {
    await writeFile(target, body, 'utf8');
  } catch (error) {
    throw new ConfigNotWritableError(filePath, error);
  }
}
