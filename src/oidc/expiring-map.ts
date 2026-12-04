import type { DevOidcLogger } from '@/logger.js';

export interface Entry<T> {
  value: T;
  expiresAt: number;
}

export const DEFAULT_MAX_ENTRIES = 10_000;

/**
 * Opportunistic maintenance run before each insert into a TTL-keyed Map: drop
 * every expired entry, then evict oldest entries (Maps preserve insertion
 * order) until there is room for one more. Entries are normally removed when
 * consumed; this reclaims the ones whose exact key is never presented again,
 * bounding memory in a long-running hub. Each map holds one kind of record
 * with one lifetime, so the oldest entry is also the one expiring soonest.
 *
 * Returns how many live (unexpired) entries had to go. Those are logins or
 * codes still in use, so callers report them.
 */
export function evictForInsert<T>(map: Map<string, Entry<T>>, maxEntries: number): number {
  const now = Date.now();
  for (const [key, entry] of map) {
    if (now > entry.expiresAt) map.delete(key);
  }
  let evictedLive = 0;
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
    evictedLive++;
  }
  return evictedLive;
}

export type EvictingStore = 'pending' | 'code' | 'refresh';

/** Called when a full store had to evict records that had not expired. */
export type OnEvictLive = (store: EvictingStore, count: number) => void;

const EVICTION_WARNING_INTERVAL_MS = 60_000;

/**
 * Logs live evictions as a warning: the first one at once, then at most one
 * line a minute carrying the counts since the last line. A full store usually
 * means a flood of /authorize requests, which would otherwise turn into one
 * log line per request, while the user whose login was evicted only sees
 * "pending auth expired".
 */
export function createEvictionReporter(
  logger: DevOidcLogger,
  fields: Record<string, unknown> = {},
): OnEvictLive {
  let lastWarnAt: number | undefined;
  let counts: Partial<Record<EvictingStore, number>> = {};
  return (store, count) => {
    counts[store] = (counts[store] ?? 0) + count;
    const now = Date.now();
    if (lastWarnAt !== undefined && now - lastWarnAt < EVICTION_WARNING_INTERVAL_MS) return;
    logger.warn(
      { ...fields, evicted: counts },
      'store full: evicted records that had not expired yet (logins or codes in progress may fail)',
    );
    lastWarnAt = now;
    counts = {};
  };
}
