import { canonicalPath } from '@/shared/canonical-path.js';
import { createKeyedMutex } from '@/shared/keyed-mutex.js';

// Admin CRUD handlers do read-modify-write across an await (writeConfigFile),
// so two concurrent requests can derive from the same runtime snapshot and
// lose an update. Serializing per config path closes that window in-process.
const mutex = createKeyedMutex();

export function withConfigLock<T>(configPath: string, fn: () => Promise<T>): Promise<T> {
  // Keyed on the file, not the spelling, so aliases of one file serialize.
  return mutex.run(canonicalPath(configPath), fn);
}
