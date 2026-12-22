import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { parseConfig, readConfigDocument, type ConfigDocument } from '@/config/loader.js';
import { withConfigLock } from '@/config/mutex.js';
import {
  ConfigChangedError,
  ConfigNotWritableError,
  detectJsonFormat,
  writeConfigFile,
} from '@/config/writer.js';
import { canonicalize } from '@/config/runtime.js';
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

// A profile object as it appears in the user's file, before schema defaults.
type RawProfile = Record<string, unknown>;

// The optional profile fields, in the order a new profile lists them.
const OPTIONAL_FIELDS = [
  'description',
  'avatar',
  'emailVerified',
  'givenName',
  'familyName',
  'locale',
  'hostedDomain',
  'claims',
] as const;

// Only what the caller sent goes into the file. Defaults such as `avatar: null`
// and `claims: {}` are the schema's to fill in on load, not lines to add.
function toRawProfile(input: z.infer<typeof ProfileInput>): RawProfile {
  const profile: RawProfile = {
    id: input.id,
    displayName: input.displayName,
    email: input.email,
  };
  for (const field of OPTIONAL_FIELDS) {
    if (input[field] != null) profile[field] = input[field];
  }
  return profile;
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

// The patch lands on the profile as the user wrote it, so its other keys keep
// their order and nothing the user left out appears. Clearing a field removes
// its key, which reads back as the schema default.
function mergeRawProfile(existing: RawProfile, patch: z.infer<typeof ProfilePatch>): RawProfile {
  const next: RawProfile = {
    ...existing,
    id: patch.id,
    displayName: patch.displayName,
    email: patch.email,
  };
  for (const field of OPTIONAL_FIELDS) {
    const value = patch[field];
    if (value === null) delete next[field];
    else if (value !== undefined) next[field] = value;
  }
  return next;
}

/**
 * Identifies one version of a profile. The edit form submits every field, so
 * it sends the revision it was rendered from as `If-Match`; a save from a tab
 * opened before another edit is then refused instead of undoing that edit.
 */
export function profileRevision(profile: Profile): string {
  return `"${createHash('sha256').update(canonicalize(profile)).digest('base64url')}"`;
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

// The edited document no longer validates. The input schemas mirror the
// config schema, so this is a safety net, answered like any other bad input.
class EditRejectedError extends Error {}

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
  fn: (current: ConfigDocument) => Promise<FastifyReply>,
): Promise<FastifyReply> {
  return withConfigLock(tenant.configPath, async () => {
    let current: ConfigDocument;
    try {
      current = await readConfigDocument(tenant.configPath);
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
      if (err instanceof EditRejectedError) {
        return reply.code(400).send({ error: 'invalid_input', details: err.message });
      }
      if (err instanceof ConfigChangedError) {
        return reply.code(409).send({ error: 'config_changed', error_description: err.message });
      }
      if (!(err instanceof ConfigNotWritableError)) throw err;
      return reply.code(503).send({ error: 'config_not_writable', error_description: err.message });
    }
  });
}

/**
 * Writes `profiles` into the user's own JSON and saves it in the file's own
 * layout. Rewriting the parsed config instead filled in every default and
 * reformatted the file, so a one-line edit became a large diff. Returns the
 * parsed result, which is what the runtime serves.
 */
async function commit(
  tenant: ActiveTenantState,
  current: ConfigDocument,
  profiles: RawProfile[],
): Promise<Config> {
  const document = { ...(current.document as Record<string, unknown>), profiles };
  let next: Config;
  try {
    next = parseConfig(document);
  } catch (err) {
    throw new EditRejectedError(err instanceof Error ? err.message : String(err));
  }
  // Saved only if the file still holds what was read: another process may
  // have written it since, and its edit must not be silently replaced.
  await writeConfigFile(tenant.configPath, document, detectJsonFormat(current.text), {
    expectedText: current.text,
  });
  // The file may carry a signingKey edited on disk, but the key material is
  // fixed when the tenant starts. Publishing the key in use keeps the runtime
  // truthful, so the watcher's reload still sees the change and warns that it
  // needs a restart.
  tenant.runtime.set({ ...next, signingKey: tenant.runtime.get().signingKey });
  return next;
}

// The file validated, so `profiles` is either absent or an array of objects,
// in the same order as the parsed config's profiles.
function rawProfiles(current: ConfigDocument): RawProfile[] {
  const profiles = (current.document as { profiles?: RawProfile[] }).profiles;
  return [...(profiles ?? [])];
}

export function registerProfilesRoutes(app: FastifyInstance, deps: ProfilesRoutesDeps): void {
  const prefix = deps.pathPrefix ?? '/admin/api';

  // oxlint-disable-next-line typescript/require-await -- Fastify handlers and hooks must stay async
  app.get(`${prefix}/config`, async (request) => {
    const tenant = deps.getTenant(request);
    return redactSecrets(tenant.runtime.get());
  });

  // oxlint-disable-next-line typescript/require-await -- Fastify handlers and hooks must stay async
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
    const profile = toRawProfile(parsed.data);
    return withFreshConfig(tenant, reply, async (current) => {
      if (current.config.profiles.some((p) => p.id === profile.id)) {
        return reply
          .code(409)
          .send({ error: 'conflict', error_description: 'profile id already exists' });
      }
      const next = await commit(tenant, current, [...rawProfiles(current), profile]);
      return reply.code(201).send(next.profiles.at(-1));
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
        const idx = current.config.profiles.findIndex((p) => p.id === request.params.id);
        if (idx < 0) {
          return reply.code(404).send({ error: 'not_found' });
        }
        const expected = request.headers['if-match'];
        if (expected !== undefined && expected !== '*') {
          if (expected !== profileRevision(current.config.profiles[idx]!)) {
            return reply.code(412).send({
              error: 'profile_changed',
              error_description:
                'this profile was changed after the form was opened; reload and apply the edit again',
            });
          }
        }
        // A body.id that differs from the URL :id is a rename. Allow it only
        // when the new id doesn't already belong to another profile —
        // otherwise the write would produce two profiles with identical ids
        // and break the POST handler's uniqueness invariant.
        if (parsed.data.id !== request.params.id) {
          const collides = current.config.profiles.some(
            (p, i) => i !== idx && p.id === parsed.data.id,
          );
          if (collides) {
            return reply
              .code(409)
              .send({ error: 'conflict', error_description: 'profile id already exists' });
          }
        }
        const profiles = rawProfiles(current);
        profiles[idx] = mergeRawProfile(profiles[idx]!, parsed.data);
        const next = await commit(tenant, current, profiles);
        return reply.code(200).send(next.profiles[idx]);
      });
    },
  );

  app.delete(
    `${prefix}/profiles/:id`,
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const tenant = deps.getTenant(request);
      return withFreshConfig(tenant, reply, async (current) => {
        const idx = current.config.profiles.findIndex((p) => p.id === request.params.id);
        if (idx < 0) {
          return reply.code(404).send({ error: 'not_found' });
        }
        await commit(
          tenant,
          current,
          rawProfiles(current).filter((_profile, i) => i !== idx),
        );
        return reply.code(204).send();
      });
    },
  );
}
