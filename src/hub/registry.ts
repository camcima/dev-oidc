import { EventEmitter } from 'node:events';
import path from 'node:path';
import { loadConfig } from '@/config/loader.js';
import { createRuntimeConfig, restartRequiredChanges } from '@/config/runtime.js';
import { watchConfig, type ConfigWatcher } from '@/config/watcher.js';
import { createCodeStore, DEFAULT_CODE_TTL_MS } from '@/oidc/codes.js';
import { createEvictionReporter } from '@/oidc/expiring-map.js';
import { createPendingAuthStore, DEFAULT_PENDING_TTL_MS } from '@/oidc/pending.js';
import { createKeyMaterial } from '@/oidc/keys.js';
import { buildJwks } from '@/oidc/jwks.js';
import type { HubTenantEntry } from '@/hub/schema.js';
import type { ActiveTenantState, ErrorTenantState, TenantState } from '@/hub/tenant-state.js';
import { computeIssuer } from '@/hub/issuer.js';
import { createLogger, type DevOidcLogger } from '@/logger.js';
import { canonicalPath } from '@/shared/canonical-path.js';
import { createKeyedMutex } from '@/shared/keyed-mutex.js';

export type TenantRegistryEventMap = {
  added: { slug: string };
  removed: { slug: string };
  statusChanged: { slug: string; status: 'active' | 'error' };
  profilesChanged: { slug: string };
};

export type TenantRegistryEventName = keyof TenantRegistryEventMap;

export interface TenantRegistryEvents {
  on<E extends TenantRegistryEventName>(
    event: E,
    listener: (payload: TenantRegistryEventMap[E]) => void,
  ): this;
  off<E extends TenantRegistryEventName>(
    event: E,
    listener: (payload: TenantRegistryEventMap[E]) => void,
  ): this;
  emit<E extends TenantRegistryEventName>(event: E, payload: TenantRegistryEventMap[E]): boolean;
}

export interface TenantRegistry {
  list(): readonly TenantState[];
  get(slug: string): TenantState | undefined;
  add(entry: HubTenantEntry): Promise<void>;
  remove(slug: string): Promise<void>;
  reconcile(entries: readonly HubTenantEntry[]): Promise<void>;
  events: TenantRegistryEvents;
  closeAll(): Promise<void>;
}

export interface CreateTenantRegistryOptions {
  publicUrl: string;
  logger?: DevOidcLogger;
}

export function createTenantRegistry(options: CreateTenantRegistryOptions): TenantRegistry {
  const tenants = new Map<string, TenantState>();
  // Construction note: Node's EventEmitter is structurally compatible with
  // the typed `TenantRegistryEvents` interface — same on/off/emit shape,
  // just looser parameter types. We narrow at the boundary so callers see
  // a fully typed surface.
  const events: TenantRegistryEvents = new EventEmitter();
  const logger = options.logger ?? createLogger();

  // Per-slug mutex: serializes add/remove for the same slug so concurrent
  // reconcile invocations or competing CLI mutations cannot interleave the
  // load → activate → swap → deactivate sequence.
  const slugMutex = createKeyedMutex();
  const withSlugLock = <T>(slug: string, fn: () => Promise<T>): Promise<T> =>
    slugMutex.run(slug, fn);

  // Per-slug locks order operations on one tenant, but a reconcile describes
  // the whole desired state. Two overlapping reconciles each diffed their own
  // snapshot of the map, so a newer "remove app" could run while an older
  // "add app" was still activating, and the older one then mounted it anyway.
  // Reconcile and shutdown run one at a time, in call order.
  let lifecycleTail: Promise<unknown> = Promise.resolve();
  const inLifecycleOrder = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lifecycleTail.then(fn);
    lifecycleTail = run.catch(() => undefined);
    return run;
  };
  let closed = false;

  // Without a watcher here, fixing the file did nothing until hub.json changed
  // or the hub restarted. A reload that validates re-activates the tenant; one
  // that does not updates the error the dashboard shows.
  async function failed(entry: HubTenantEntry, cause: unknown): Promise<ErrorTenantState> {
    const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
    const state: ErrorTenantState = {
      slug: entry.slug,
      configPath: entry.configPath,
      status: 'error',
      lastError: message(cause),
      watcher: null,
    };
    try {
      state.watcher = await watchConfig(entry.configPath, {
        onReload: () => {
          retry(state, entry).catch((err: unknown) =>
            logger.warn({ slug: entry.slug, err }, 'tenant re-activation failed'),
          );
        },
        onError: (err) => {
          if (tenants.get(entry.slug) !== state) return;
          state.lastError = message(err);
          events.emit('statusChanged', { slug: entry.slug, status: 'error' });
        },
      });
    } catch (err) {
      logger.warn(
        { slug: entry.slug, configPath: entry.configPath, err },
        'failed to watch the config of a tenant in error; fix it and restart the hub',
      );
    }
    return state;
  }

  function retry(state: ErrorTenantState, entry: HubTenantEntry): Promise<void> {
    return withSlugLock(entry.slug, async () => {
      // Removed or replaced while this reload was waiting its turn.
      if (closed || tenants.get(entry.slug) !== state) return;
      await mount(entry);
    });
  }

  /** Activates an entry and swaps it in. Callers hold the slug's lock. */
  async function mount(entry: HubTenantEntry): Promise<void> {
    // Activate-then-swap: build the new state fully before touching the
    // map, then swap atomically (a single synchronous .set), then close
    // out the previous state. Requests in flight against the old state
    // continue against their captured reference — its watcher and
    // stores remain valid until deactivate() runs. New requests
    // resolve to the new state from the swap onward.
    const state = await activate(entry);
    if (closed) {
      // Shutdown began while this tenant was activating; never publish it.
      await deactivate(state);
      return;
    }
    const previous = tenants.get(entry.slug);
    tenants.set(entry.slug, state);
    if (previous) {
      await deactivate(previous);
    }
    // `added` means "this slug is new". Re-activating an existing slug is
    // a replacement, which consumers should not read as a fresh mount.
    if (!previous) events.emit('added', { slug: entry.slug });
    events.emit('statusChanged', { slug: entry.slug, status: state.status });
  }

  async function activate(entry: HubTenantEntry): Promise<TenantState> {
    const configDir = path.dirname(entry.configPath);
    let config;
    try {
      config = await loadConfig(entry.configPath);
    } catch (err) {
      return failed(entry, err);
    }

    let keyMaterial;
    try {
      keyMaterial = await createKeyMaterial(config.signingKey, { configDir });
    } catch (err) {
      return failed(entry, err);
    }

    const runtime = createRuntimeConfig(config);
    // One reporter per tenant for both stores, so a flood logs one throttled
    // warning naming the tenant.
    const onEvictLive = createEvictionReporter(logger, { slug: entry.slug });
    const codes = createCodeStore({
      ttlMs: DEFAULT_CODE_TTL_MS,
      refreshTtlMs: () => runtime.get().refreshTokenTtlSeconds * 1_000,
      onEvictLive,
    });
    const pending = createPendingAuthStore({ ttlMs: DEFAULT_PENDING_TTL_MS, onEvictLive });
    const jwks = buildJwks(keyMaterial);
    const issuer = computeIssuer({ publicUrl: options.publicUrl, slug: entry.slug });

    // `runtime.set` fires onChange only when the canonical content actually
    // differs, so this is the single source of profilesChanged: a disk reload
    // that changes nothing stays silent, and one that does change something
    // emits exactly once (an extra emit alongside runtime.set double-fired).
    runtime.onChange(() => events.emit('profilesChanged', { slug: entry.slug }));

    let watcher: ConfigWatcher | null = null;
    try {
      watcher = await watchConfig(entry.configPath, {
        onReload: (newConfig) => {
          const ignored = restartRequiredChanges(runtime.get(), newConfig);
          if (ignored.length > 0) {
            logger.warn(
              { slug: entry.slug, configPath: entry.configPath, fields: ignored },
              `config reloaded, but ${ignored.join(', ')} changes need \`dev-oidc unregister ${entry.slug}\` and \`dev-oidc register\` to take effect`,
            );
          }
          runtime.set(newConfig);
        },
        onError: (err) => {
          logger.warn(
            { slug: entry.slug, configPath: entry.configPath, err },
            'tenant config reload failed; keeping last known good',
          );
        },
      });
    } catch (err) {
      logger.warn(
        { slug: entry.slug, configPath: entry.configPath, err },
        'failed to start tenant config watcher; tenant active but will not hot-reload',
      );
    }

    const active: ActiveTenantState = {
      slug: entry.slug,
      configPath: entry.configPath,
      status: 'active',
      runtime,
      keyMaterial,
      jwks,
      codes,
      pending,
      watcher,
      issuer,
    };
    return active;
  }

  async function deactivate(state: TenantState): Promise<void> {
    await state.watcher?.close();
  }

  const registry: TenantRegistry = {
    list: () => [...tenants.values()],
    get: (slug) => tenants.get(slug),
    events,
    async add(entry) {
      if (!entry.enabled) return;
      return withSlugLock(entry.slug, () => mount(entry));
    },
    async remove(slug) {
      return withSlugLock(slug, async () => {
        const existing = tenants.get(slug);
        if (!existing) return;
        // Remove from the map before awaiting deactivate so new requests
        // don't resolve to a tenant whose watcher is mid-close.
        tenants.delete(slug);
        await deactivate(existing);
        events.emit('removed', { slug });
      });
    },
    reconcile(entries) {
      return inLifecycleOrder(() => reconcileNow(entries));
    },
    async closeAll() {
      closed = true;
      await inLifecycleOrder(async () => {
        for (const state of tenants.values()) {
          await deactivate(state);
        }
        tenants.clear();
      });
    },
  };

  async function reconcileNow(entries: readonly HubTenantEntry[]): Promise<void> {
    if (closed) return;
    const incomingEnabled = entries.filter((e) => e.enabled);
    const incomingSlugs = new Set(incomingEnabled.map((e) => e.slug));

    // Remove tenants no longer in the list (or now disabled).
    for (const slug of Array.from(tenants.keys())) {
      if (!incomingSlugs.has(slug)) {
        await registry.remove(slug);
      }
    }

    // Add or refresh remaining entries. Tenants in the 'error' state are also
    // retried here, besides on edits to their own config: the cause may lie
    // elsewhere, such as a signing-key file.
    // Paths are compared by file identity, as the hub schema does: a respelled
    // path to the same file (a `..` segment, a symlinked directory) is not a
    // change, and re-activating would mint a new generated key and drop
    // pending logins and codes.
    for (const entry of incomingEnabled) {
      const existing = tenants.get(entry.slug);
      if (
        !existing ||
        canonicalPath(existing.configPath) !== canonicalPath(entry.configPath) ||
        existing.status === 'error'
      ) {
        await registry.add(entry);
      }
    }
  }

  return registry;
}
