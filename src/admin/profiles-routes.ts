import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { loadConfig } from '@/config/loader.js';
import { withConfigLock } from '@/config/mutex.js';
import { ConfigNotWritableError, writeConfigFile } from '@/config/writer.js';
import { profileDescription, type Config, type Profile } from '@/config/schema.js';
import type { ActiveTenantState } from '@/hub/tenant-state.js';
import { httpUrl } from '@/shared/url-schema.js';

export interface ProfilesRoutesDeps {
  getTenant: (req: FastifyRequest) => ActiveTenantState;
  pathPrefix?: string;
}

// The admin form submits a blank description as null, but an API caller may
// send "" or whitespace for the same intent. Anything that trims to nothing is
// therefore read as null ("no description"); everything else gets the config
// schema's own trim and length rules, so the API cannot store what a config
// file would reject.
const DescriptionInput = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  profileDescription().nullish(),
);

// Optional fields accept null as well as absence: the admin form submits null
// for a field the user left blank, and a create call should treat that the
// same as omitting it.
// Strict like the config schema: an unknown key is a typo to report, not to
// drop silently while the write succeeds.
const ProfileInput = z.strictObject({
  id: z.string().min(1),
  displayName: z.string().min(1),
  email: z.email(),
  description: DescriptionInput,
  avatar: httpUrl().nullish(),
  emailVerified: z.boolean().nullish(),
  givenName: z.string().min(1).nullish(),
  familyName: z.string().min(1).nullish(),
  locale: z.string().min(1).nullish(),
  hostedDomain: z.string().min(1).nullish(),
  claims: z.record(z.string(), z.unknown()).optional(),
});

function toProfile(input: z.infer<typeof ProfileInput>): Profile {
  return {
    id: input.id,
    displayName: input.displayName,
    email: input.email,
    // Spread rather than `description: undefined`, so a profile created
    // without one has no description key at all, matching a parsed config.
    ...(input.description != null && { description: input.description }),
    avatar: input.avatar ?? null,
    emailVerified: input.emailVerified ?? undefined,
    givenName: input.givenName ?? undefined,
    familyName: input.familyName ?? undefined,
    locale: input.locale ?? undefined,
    hostedDomain: input.hostedDomain ?? undefined,
    claims: input.claims ?? {},
  };
}

// PUT is a partial update, not a replacement. The admin edit dialog submits a
// subset of the schema, and an absent field must mean "leave it alone" — the
// replace-everything reading silently deleted givenName/familyName/avatar/
// locale/hostedDomain/emailVerified from the config file on every save.
// Explicit `null` is how a caller asks to clear an optional field.
const ProfilePatch = z.strictObject({
  id: z.string().min(1),
  displayName: z.string().min(1),
  email: z.email(),
  description: DescriptionInput,
  avatar: httpUrl().nullish(),
  emailVerified: z.boolean().nullish(),
  givenName: z.string().min(1).nullish(),
  familyName: z.string().min(1).nullish(),
  locale: z.string().min(1).nullish(),
  hostedDomain: z.string().min(1).nullish(),
  claims: z.record(z.string(), z.unknown()).optional(),
});

function mergeProfile(existing: Profile, patch: z.infer<typeof ProfilePatch>): Profile {
  const next: Profile = {
    ...existing,
    id: patch.id,
    displayName: patch.displayName,
    email: patch.email,
  };
  if (patch.description === null) delete next.description;
  else if (patch.description !== undefined) next.description = patch.description;
  if (patch.avatar !== undefined) next.avatar = patch.avatar;
  if (patch.emailVerified !== undefined) next.emailVerified = patch.emailVerified ?? undefined;
  if (patch.givenName !== undefined) next.givenName = patch.givenName ?? undefined;
  if (patch.familyName !== undefined) next.familyName = patch.familyName ?? undefined;
  if (patch.locale !== undefined) next.locale = patch.locale ?? undefined;
  if (patch.hostedDomain !== undefined) next.hostedDomain = patch.hostedDomain ?? undefined;
  if (patch.claims !== undefined) next.claims = patch.claims;
  return next;
}

export const REDACTED = '[redacted]';

/**
 * Client secrets are never echoed by the admin surfaces. The placeholder is
 * kept (rather than dropping the key) so a reader can still tell which clients
 * are confidential. Only the response is masked; what is persisted on disk and
 * used for client authentication is untouched.
 */
export function redactSecrets(config: Config): Config {
  return {
    ...config,
    clients: config.clients.map((client) =>
      client.clientSecret === undefined ? client : { ...client, clientSecret: REDACTED },
    ),
  };
}

/**
 * Runs a config mutation against the file as it is right now, under the
 * per-path lock. The runtime snapshot lags the file by the watcher's
 * stability wait and debounce, so building on it silently reverted any edit
 * made in that window. A file that does not currently validate is left alone:
 * replacing it with the last good snapshot would discard the user's work.
 */
async function withFreshConfig(
  tenant: ActiveTenantState,
  reply: FastifyReply,
  fn: (current: Config) => Promise<FastifyReply>,
): Promise<FastifyReply> {
  return withConfigLock(tenant.configPath, async () => {
    let current: Config;
    try {
      current = await loadConfig(tenant.configPath);
    } catch (err) {
      return reply.code(409).send({
        error: 'config_invalid',
        error_description: `the config file does not currently validate; fix it before editing here: ${
          err instanceof Error ? err.message : String(err)
        }`,
      });
    }
    try {
      return await fn(current);
    } catch (err) {
      if (!(err instanceof ConfigNotWritableError)) throw err;
      return reply.code(503).send({ error: 'config_not_writable', error_description: err.message });
    }
  });
}

async function commit(tenant: ActiveTenantState, next: Config): Promise<void> {
  await writeConfigFile(tenant.configPath, next);
  tenant.runtime.set(next);
}

export function registerProfilesRoutes(app: FastifyInstance, deps: ProfilesRoutesDeps): void {
  const prefix = deps.pathPrefix ?? '/admin/api';

  app.get(`${prefix}/config`, async (request) => {
    const tenant = deps.getTenant(request);
    return redactSecrets(tenant.runtime.get());
  });

  app.get(`${prefix}/profiles`, async (request) => {
    const tenant = deps.getTenant(request);
    return tenant.runtime.get().profiles;
  });

  app.post(`${prefix}/profiles`, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenant = deps.getTenant(request);
    const parsed = ProfileInput.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_input', details: parsed.error.message });
    }
    const profile = toProfile(parsed.data);
    return withFreshConfig(tenant, reply, async (current) => {
      if (current.profiles.some((p) => p.id === profile.id)) {
        return reply
          .code(409)
          .send({ error: 'conflict', error_description: 'profile id already exists' });
      }
      await commit(tenant, { ...current, profiles: [...current.profiles, profile] });
      return reply.code(201).send(profile);
    });
  });

  app.put(
    `${prefix}/profiles/:id`,
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const tenant = deps.getTenant(request);
      const parsed = ProfilePatch.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_input', details: parsed.error.message });
      }
      return withFreshConfig(tenant, reply, async (current) => {
        const idx = current.profiles.findIndex((p) => p.id === request.params.id);
        if (idx < 0) {
          return reply.code(404).send({ error: 'not_found' });
        }
        const profile = mergeProfile(current.profiles[idx]!, parsed.data);
        // A body.id that differs from the URL :id is a rename. Allow it only
        // when the new id doesn't already belong to another profile —
        // otherwise the write would produce two profiles with identical ids
        // and break the POST handler's uniqueness invariant.
        if (profile.id !== request.params.id) {
          const collides = current.profiles.some((p, i) => i !== idx && p.id === profile.id);
          if (collides) {
            return reply
              .code(409)
              .send({ error: 'conflict', error_description: 'profile id already exists' });
          }
        }
        const nextProfiles = [...current.profiles];
        nextProfiles[idx] = profile;
        await commit(tenant, { ...current, profiles: nextProfiles });
        return reply.code(200).send(profile);
      });
    },
  );

  app.delete(
    `${prefix}/profiles/:id`,
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const tenant = deps.getTenant(request);
      return withFreshConfig(tenant, reply, async (current) => {
        const idx = current.profiles.findIndex((p) => p.id === request.params.id);
        if (idx < 0) {
          return reply.code(404).send({ error: 'not_found' });
        }
        await commit(tenant, {
          ...current,
          profiles: current.profiles.filter((p) => p.id !== request.params.id),
        });
        return reply.code(204).send();
      });
    },
  );
}
