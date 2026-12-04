import { z } from 'zod';
import { RESERVED_CLAIM_NAMES } from '@/oidc/claims.js';
import { httpUrl } from '@/shared/url-schema.js';

// Nested objects are strict so a misspelled field fails validation instead of
// being stripped: `allowedScope` for `allowedScopes` used to parse cleanly and
// leave the client with unrestricted scopes. `profile.claims` stays an open
// record because arbitrary claim names are its purpose.
const SigningKeySchema = z.strictObject({
  kid: z.string().min(1),
  alg: z.enum(['RS256', 'ES256']).default('RS256'),
  source: z.union([z.literal('generate'), z.string().regex(/^file:.+/)]).default('generate'),
});

const ClientSchema = z.strictObject({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1).optional(),
  redirectUris: z.array(httpUrl()).min(1),
  postLogoutRedirectUris: z.array(httpUrl()).default([]),
  audience: z.string().min(1),
  // Opt-in scope policy. Absent = passthrough (the default; scopes are test
  // data, not authorization grants). 'openid' is always implicitly allowed.
  allowedScopes: z.array(z.string().min(1)).optional(),
  // Whether /authorize demands PKCE. Absent means "public clients yes,
  // confidential clients no", matching Entra and Auth0 — server-side clients
  // (Spring Security, older Passport strategies) commonly omit PKCE, and
  // hard-requiring it turned their first redirect into a 400. A supplied
  // code_challenge is always verified regardless of this setting.
  requirePkce: z.boolean().optional(),
});

/**
 * accentColor is written into a style attribute and CSS on the login, index
 * and logout pages with only HTML escaping, so a free-form string could add
 * arbitrary declarations (a `;` and a background url, say). Only plain color
 * syntaxes are accepted: hex, a bare color name, or rgb/rgba/hsl/hsla with
 * numeric, percentage or degree arguments.
 */
const CSS_NUMBER = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:%|deg)?`;
const CSS_COLOR_PATTERNS: readonly RegExp[] = [
  /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i,
  /^[a-z]+$/i,
  new RegExp(
    String.raw`^(?:rgba?|hsla?)\(\s*${CSS_NUMBER}(?:(?:\s*[,/]\s*|\s+)${CSS_NUMBER}){2,3}\s*\)$`,
    'i',
  ),
];
const cssColor = (): z.ZodString =>
  z.string().refine((v) => CSS_COLOR_PATTERNS.some((re) => re.test(v)), {
    message:
      'accentColor must be a CSS color: #rgb/#rrggbb (optionally with alpha), a color name, or rgb()/rgba()/hsl()/hsla() with numeric arguments',
  });

const BrandingInner = z.strictObject({
  title: z.string().default('Dev OIDC Login'),
  accentColor: cssColor().default('#1f6feb'),
  logoUrl: httpUrl().nullable().default(null),
});
const BrandingSchema = BrandingInner.default(BrandingInner.parse({}));

/**
 * Longest profile description, after trimming. It is a one-line hint on a
 * login card (minimum 240px wide), not documentation: 200 characters is room
 * for "Passenger Journey leader · line manager · can approve refunds" several
 * times over while keeping a card from turning into a paragraph.
 */
export const PROFILE_DESCRIPTION_MAX_LENGTH = 200;

/**
 * Free-text hint shown on the login card so a tester knows whom to pick. It is
 * not identity data: claims are built field by field in oidc/claims.ts, which
 * never reads it, so it cannot reach a token or the userinfo response.
 */
export const profileDescription = (): z.ZodString =>
  z.string().trim().min(1).max(PROFILE_DESCRIPTION_MAX_LENGTH);

const ProfileSchema = z.strictObject({
  id: z.string().min(1),
  displayName: z.string().min(1),
  email: z.email(),
  description: profileDescription().optional(),
  avatar: httpUrl().nullable().default(null),
  emailVerified: z.boolean().optional(),
  givenName: z.string().min(1).optional(),
  familyName: z.string().min(1).optional(),
  locale: z.string().min(1).optional(),
  hostedDomain: z.string().min(1).optional(),
  claims: z.record(z.string(), z.unknown()).default({}),
});

const ConfigBodySchema = z.object({
  signingKey: SigningKeySchema,
  clients: z.array(ClientSchema).min(1),
  subjectClaim: z
    .string()
    .regex(
      /^[a-zA-Z_][a-zA-Z0-9_]*$/,
      'subjectClaim must be a simple identifier (letters, digits, underscore; not starting with a digit)',
    )
    .refine((v) => v === 'sub' || !RESERVED_CLAIM_NAMES.includes(v), {
      message: 'subjectClaim must not be a reserved JWT/OIDC claim name (only "sub" is allowed)',
    })
    .default('sub'),
  tokenTtlSeconds: z.number().int().positive().default(900),
  refreshTokenTtlSeconds: z.number().int().positive().default(28800),
  branding: BrandingSchema,
  profiles: z.array(ProfileSchema).default([]),
});

const KNOWN_KEYS = new Set(Object.keys(ConfigBodySchema.shape));

export type Config = z.infer<typeof ConfigBodySchema>;

/**
 * Validation entry point. It is a *loose* object so unknown keys survive
 * parsing long enough for the refinement below to reject them by name; the
 * refinement rejects every one, so a successful parse never actually carries
 * extras. Declaring the exported type as `ZodType<Config>` states that
 * directly, replacing an `as unknown as typeof ConfigBodySchema` cast that
 * claimed this was a plain object schema when it is not.
 */
export const ConfigSchema: z.ZodType<Config, unknown> = z
  .looseObject(ConfigBodySchema.shape)
  .superRefine((value, ctx) => {
    const raw = value as Record<string, unknown>;

    // Tailored error messages for fields that USED to live here in v0.1.x.
    if ('issuer' in raw) {
      ctx.addIssue({
        code: 'custom',
        path: ['issuer'],
        message:
          'issuer no longer belongs in project config; the Hub computes it from publicUrl + slug, or pass `--public-url` for legacy mode',
      });
    }
    if ('port' in raw) {
      ctx.addIssue({
        code: 'custom',
        path: ['port'],
        message:
          'port no longer belongs in project config; set hub.server.port in hub.json (or pass `--port` for legacy mode)',
      });
    }
    if ('host' in raw) {
      ctx.addIssue({
        code: 'custom',
        path: ['host'],
        message:
          'host no longer belongs in project config; set hub.server.host in hub.json (or pass `--host` for legacy mode)',
      });
    }
    if ('tls' in raw) {
      ctx.addIssue({
        code: 'custom',
        path: ['tls'],
        message:
          'tls no longer belongs in project config; set hub.server.tls in hub.json (or pass `--tls`/`--tls-cert` for legacy mode)',
      });
    }

    // Reject any other unrecognized keys (strict-like behaviour for all other unknown fields).
    for (const key of Object.keys(raw)) {
      if (
        !KNOWN_KEYS.has(key) &&
        key !== 'issuer' &&
        key !== 'port' &&
        key !== 'host' &&
        key !== 'tls'
      ) {
        ctx.addIssue({
          code: 'unrecognized_keys',
          keys: [key],
          path: [],
          message: `Unrecognized key: "${key}"`,
        });
      }
    }

    // Identity uniqueness: handlers select clients/profiles with Array.find,
    // so a duplicate id silently shadows every later entry.
    const seenClientIds = new Set<string>();
    for (const [i, client] of value.clients.entries()) {
      if (seenClientIds.has(client.clientId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['clients', i, 'clientId'],
          message: `duplicate clientId "${client.clientId}"`,
        });
      }
      seenClientIds.add(client.clientId);

      for (const [listName, uris] of [
        ['redirectUris', client.redirectUris],
        ['postLogoutRedirectUris', client.postLogoutRedirectUris],
      ] as const) {
        const seenUris = new Set<string>();
        for (const [j, uri] of uris.entries()) {
          if (seenUris.has(uri)) {
            ctx.addIssue({
              code: 'custom',
              path: ['clients', i, listName, j],
              message: `duplicate ${listName} entry "${uri}"`,
            });
          }
          seenUris.add(uri);
        }
      }
    }

    const seenProfileIds = new Set<string>();
    for (const [i, profile] of value.profiles.entries()) {
      if (seenProfileIds.has(profile.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['profiles', i, 'id'],
          message: `duplicate profile id "${profile.id}"`,
        });
      }
      seenProfileIds.add(profile.id);
    }

    // A client_credentials access token's sub is the client id, so a client
    // id equal to a profile id makes a machine token and that user's tokens
    // indistinguishable to a resource server keyed on sub.
    for (const [i, client] of value.clients.entries()) {
      if (seenProfileIds.has(client.clientId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['clients', i, 'clientId'],
          message: `clientId "${client.clientId}" equals profile id "${client.clientId}"; client_credentials tokens use the client id as sub, so they would collide with that profile's tokens`,
        });
      }
    }
  });

export type Client = z.infer<typeof ClientSchema>;
export type Profile = z.infer<typeof ProfileSchema>;
export type SigningKey = z.infer<typeof SigningKeySchema>;
export type Branding = z.infer<typeof BrandingSchema>;
