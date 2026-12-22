import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as jose from 'jose';
import type { ActiveTenantState } from '@/hub/tenant-state.js';
import type { Client, Profile } from '@/config/schema.js';
import { assembleClaims, CLIENT_CREDENTIALS_GTY } from '@/oidc/claims.js';
import type { RefreshRecord } from '@/oidc/codes.js';
import { invalidParamDescription, readParams } from '@/oidc/params.js';

export interface TokenDeps {
  getTenant: (req: FastifyRequest) => ActiveTenantState;
  pathPrefix?: string;
}

const TOKEN_PARAMS = [
  'grant_type',
  'scope',
  'code',
  'code_verifier',
  'redirect_uri',
  'client_id',
  'client_secret',
  'refresh_token',
] as const;

type TokenBody = Partial<Record<(typeof TOKEN_PARAMS)[number], string>>;

/** RFC 7636 §4.1: 43 to 128 unreserved characters. */
const CODE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

function s256(input: string): string {
  return createHash('sha256').update(input).digest('base64url');
}

function splitScope(scope: string): string[] {
  return scope.split(/\s+/).filter(Boolean);
}

interface ExtractedCreds {
  /**
   * Candidate client ids, in lookup order. A Basic id is offered decoded
   * first, as RFC 6749 §2.3.1 specifies, then raw, because `curl -u` and many
   * HTTP clients do not encode it: decoding alone meant an id containing '+'
   * or '%XX' could never authenticate. A body id was already decoded by the
   * parser and agrees with one of the Basic readings, so it is used alone.
   */
  clientIds: string[];
  /**
   * Candidate secrets to test. RFC 6749 §2.3.1 says Basic-auth credentials are
   * form-urlencoded before base64, and spec-conformant clients encode them —
   * but plenty of tools send the raw bytes. Both readings of the header are
   * offered so a secret containing reserved characters works either way. A
   * body secret was already decoded by the form or JSON parser, so it is the
   * one and only candidate: decoding it again accepted wrong secrets.
   */
  secrets: string[];
  conflict?: boolean;
}

/** Form-urlencoded decode; returns null when the input is not valid encoding. */
function formUrlDecode(value: string): string | null {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return null;
  }
}

function candidates(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const decoded = formUrlDecode(raw);
  return decoded !== null && decoded !== raw ? [raw, decoded] : [raw];
}

function extractClientCredentials(request: FastifyRequest, body: TokenBody): ExtractedCreds {
  const auth = request.headers.authorization;
  let basicId: string | undefined;
  let basicSecret: string | undefined;
  if (auth && /^Basic\s+/i.test(auth)) {
    const decoded = Buffer.from(auth.replace(/^Basic\s+/i, ''), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx > 0) {
      basicId = decoded.slice(0, idx);
      basicSecret = decoded.slice(idx + 1);
    }
  }

  const formId = body.client_id;
  const formSecret = body.client_secret;

  // Compare ids after decoding so an encoded header and a raw body field for
  // the same client are not mistaken for a conflict.
  const basicIdDecoded = basicId === undefined ? undefined : (formUrlDecode(basicId) ?? basicId);
  if (basicId && formId && basicId !== formId && basicIdDecoded !== formId) {
    return { conflict: true, clientIds: [], secrets: [] };
  }
  // Presence, not truthiness: an empty Basic password next to a body secret
  // is still two disagreeing credentials, and reporting it as a bad secret
  // (401) hid the actual mistake.
  if (
    basicSecret !== undefined &&
    formSecret !== undefined &&
    !candidates(basicSecret).includes(formSecret)
  ) {
    return { conflict: true, clientIds: [], secrets: [] };
  }

  let clientIds: string[] = [];
  if (formId) clientIds = [formId];
  else if (basicId !== undefined && basicIdDecoded !== undefined) {
    clientIds = basicIdDecoded === basicId ? [basicId] : [basicIdDecoded, basicId];
  }

  return {
    clientIds,
    secrets:
      basicSecret !== undefined
        ? candidates(basicSecret)
        : formSecret !== undefined
          ? [formSecret]
          : [],
  };
}

function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function secretMatches(expected: string, offered: string[]): boolean {
  let ok = false;
  for (const candidate of offered) {
    if (constantTimeEqual(expected, candidate)) ok = true;
  }
  return ok;
}

export function registerToken(app: FastifyInstance, deps: TokenDeps): void {
  const prefix = deps.pathPrefix ?? '';
  // Fastify rejects a body it cannot parse before the handler runs, in its own
  // error format; clients expect an OAuth error here too.
  const errorHandler = (
    error: FastifyError,
    request: FastifyRequest,
    reply: FastifyReply,
  ): void => {
    void reply.header('cache-control', 'no-store').header('pragma', 'no-cache');
    if ((error.statusCode ?? 500) < 500) {
      void reply.code(400).send({ error: 'invalid_request', error_description: error.message });
      return;
    }
    request.log.error({ err: error }, 'token request failed');
    void reply.code(500).send({ error: 'server_error' });
  };
  app.post(`${prefix}/token`, { errorHandler }, async (request, reply) => {
    // RFC 6749 §5.1/§5.2: token responses, successful or not, must not be
    // stored by browsers or intermediaries.
    void reply.header('cache-control', 'no-store').header('pragma', 'no-cache');
    const tenant = deps.getTenant(request);
    const read = readParams(request.body, TOKEN_PARAMS);
    if (!read.ok) {
      return reply.code(400).send({
        error: 'invalid_request',
        error_description: invalidParamDescription(read.invalid),
      });
    }
    const body: TokenBody = read.params;
    const creds = extractClientCredentials(request, body);
    if (creds.conflict) {
      return reply.code(400).send({
        error: 'invalid_request',
        error_description: 'client credentials disagree between Authorization header and body',
      });
    }
    if (creds.clientIds.length === 0) {
      return reply.code(400).send({
        error: 'invalid_request',
        error_description: 'client_id required',
      });
    }

    const config = tenant.runtime.get();
    const client = creds.clientIds
      .map((id) => config.clients.find((c) => c.clientId === id))
      .find((c) => c !== undefined);
    if (!client) {
      return reply
        .code(401)
        .header('www-authenticate', 'Basic realm="dev-oidc"')
        .send({ error: 'invalid_client' });
    }

    if (client.clientSecret) {
      if (!secretMatches(client.clientSecret, creds.secrets)) {
        return reply
          .code(401)
          .header('www-authenticate', 'Basic realm="dev-oidc"')
          .send({ error: 'invalid_client' });
      }
    }

    // Override body.client_id with the verified id, in case the body field
    // was missing but Basic auth supplied it.
    body.client_id = client.clientId;

    switch (body.grant_type) {
      case 'authorization_code':
        return handleCodeGrant(tenant, body, reply);
      case 'refresh_token':
        return handleRefreshGrant(tenant, body, reply);
      case 'client_credentials':
        return handleClientCredentialsGrant(tenant, client, body, reply);
      default:
        return reply.code(400).send({ error: 'unsupported_grant_type' });
    }
  });
}

async function handleCodeGrant(
  tenant: ActiveTenantState,
  body: TokenBody,
  reply: FastifyReply,
): Promise<unknown> {
  const code = body.code;
  const verifier = body.code_verifier;
  const clientId = body.client_id;
  const redirectUri = body.redirect_uri;
  if (!code || !clientId || !redirectUri) {
    return reply
      .code(400)
      .send({ error: 'invalid_request', error_description: 'missing required fields' });
  }

  const result = tenant.codes.consumeIf(code, (record) => {
    if (record.clientId !== clientId) return 'client_id mismatch';
    // PKCE is verified whenever the authorization request supplied a
    // challenge, whether or not the client was obliged to send one.
    if (record.codeChallenge !== undefined) {
      if (!verifier) return 'code_verifier is required for this authorization code';
      if (!CODE_VERIFIER.test(verifier)) {
        return 'code_verifier must be 43 to 128 characters from A-Z a-z 0-9 - . _ ~';
      }
      if (s256(verifier) !== record.codeChallenge) return 'PKCE verifier mismatch';
    } else if (verifier) {
      // RFC 9700 §2.1.1: a verifier without a challenge means the challenge
      // was lost or stripped on the way to /authorize.
      return 'code_verifier was sent, but the authorization request had no code_challenge';
    }
    if (redirectUri !== record.redirectUri) return 'redirect_uri mismatch';
    return null;
  });
  if (result.status === 'missing') {
    return reply
      .code(400)
      .send({ error: 'invalid_grant', error_description: 'code expired or already consumed' });
  }
  if (result.status === 'rejected') {
    return reply.code(400).send({ error: 'invalid_grant', error_description: result.reason });
  }
  const record = result.record;

  const config = tenant.runtime.get();
  const profile = config.profiles.find((p) => p.id === record.profileId);
  if (!profile) {
    return reply
      .code(400)
      .send({ error: 'invalid_grant', error_description: 'profile no longer exists' });
  }

  return issueTokenSet(
    tenant,
    profile,
    record,
    { nonce: record.nonce, scope: record.scope },
    reply,
  );
}

async function handleRefreshGrant(
  tenant: ActiveTenantState,
  body: TokenBody,
  reply: FastifyReply,
): Promise<unknown> {
  const refreshToken = body.refresh_token;
  const clientId = body.client_id;
  if (!refreshToken || !clientId) {
    return reply.code(400).send({ error: 'invalid_request' });
  }

  // RFC 6749 §6: a refresh may ask for less than was granted, never for more.
  // Omitting scope (or sending it empty) keeps the granted scope.
  const requested = splitScope(body.scope ?? '');
  const result = tenant.codes.consumeRefreshIf(refreshToken, (record) => {
    if (record.clientId !== clientId) return 'invalid_grant';
    const granted = splitScope(record.scope);
    return requested.every((s) => granted.includes(s)) ? null : 'invalid_scope';
  });
  if (result.status === 'rejected' && result.reason === 'invalid_scope') {
    return reply.code(400).send({
      error: 'invalid_scope',
      error_description: 'scope exceeds what was originally granted',
    });
  }
  if (result.status !== 'consumed') {
    return reply.code(400).send({ error: 'invalid_grant' });
  }
  const record = result.record;

  const config = tenant.runtime.get();
  const profile = config.profiles.find((p) => p.id === record.profileId);
  if (!profile) {
    return reply
      .code(400)
      .send({ error: 'invalid_grant', error_description: 'profile no longer exists' });
  }

  // No nonce on purpose: OIDC Core §12.2 says an ID token from a refresh
  // SHOULD NOT carry one. Scanners that flag its absence are mistaken.
  const scope = requested.length > 0 ? requested.join(' ') : record.scope;
  return issueTokenSet(tenant, profile, record, { nonce: '', scope }, reply);
}

/**
 * RFC 6749 §4.4 machine-to-machine grant: no user, so no id_token and no
 * refresh token (§4.4.3), and `openid` is not required. Only confidential
 * clients qualify — a public client has nothing to authenticate with.
 */
async function handleClientCredentialsGrant(
  tenant: ActiveTenantState,
  client: Client,
  body: TokenBody,
  reply: FastifyReply,
): Promise<unknown> {
  if (!client.clientSecret) {
    return reply.code(400).send({
      error: 'unauthorized_client',
      error_description: 'client_credentials requires a client with a clientSecret',
    });
  }

  const scope = body.scope ?? '';
  const scopeTokens = splitScope(scope);
  if (client.allowedScopes) {
    // openid is always allowed, as on /authorize and as the README promises.
    // It is harmless here: this grant never issues an ID token.
    const allowed = new Set(['openid', ...client.allowedScopes]);
    const denied = scopeTokens.filter((s) => !allowed.has(s));
    if (denied.length > 0) {
      return reply.code(400).send({
        error: 'invalid_scope',
        error_description: `scope not allowed for this client: ${denied.join(' ')}`,
      });
    }
  }

  const config = tenant.runtime.get();
  const accessToken = await new jose.SignJWT({
    scope,
    client_id: client.clientId,
    gty: CLIENT_CREDENTIALS_GTY,
  })
    .setProtectedHeader({
      alg: tenant.keyMaterial.alg,
      kid: tenant.keyMaterial.kid,
      typ: 'JWT',
    })
    .setIssuer(tenant.issuer)
    .setAudience(client.audience)
    .setSubject(client.clientId)
    .setIssuedAt()
    .setExpirationTime(`${config.tokenTtlSeconds}s`)
    .sign(tenant.keyMaterial.privateKey);

  return reply.code(200).send({
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: config.tokenTtlSeconds,
    scope,
  });
}

/**
 * Issues the tokens for one grant. `issue.scope` is what these tokens carry;
 * the new refresh token keeps `grant.scope`, so a narrowed refresh does not
 * shrink the grant for the next one.
 */
async function issueTokenSet(
  tenant: ActiveTenantState,
  profile: Profile,
  grant: RefreshRecord,
  issue: { nonce: string; scope: string },
  reply: FastifyReply,
): Promise<unknown> {
  const { clientId, authTime } = grant;
  const { nonce, scope } = issue;
  const config = tenant.runtime.get();
  const client = config.clients.find((c) => c.clientId === clientId);
  if (!client) {
    return reply.code(400).send({ error: 'invalid_client' });
  }
  const subjectClaim = config.subjectClaim;
  const at = authTime ?? Math.floor(Date.now() / 1000);

  const accessClaims = assembleClaims({
    profile,
    subjectClaim,
    scope,
    destination: 'access_token',
  });
  const accessToken = await new jose.SignJWT({ ...accessClaims, scope, client_id: clientId })
    .setProtectedHeader({
      alg: tenant.keyMaterial.alg,
      kid: tenant.keyMaterial.kid,
      typ: 'JWT',
    })
    .setIssuer(tenant.issuer)
    .setAudience(client.audience)
    .setSubject(profile.id)
    .setIssuedAt()
    .setExpirationTime(`${config.tokenTtlSeconds}s`)
    .sign(tenant.keyMaterial.privateKey);

  const refreshToken = tenant.codes.issueRefresh({
    clientId,
    profileId: profile.id,
    scope: grant.scope,
    authTime: at,
  });
  const response = {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: config.tokenTtlSeconds,
    refresh_token: refreshToken,
    scope,
  };
  // Only a refresh can get here without openid, by narrowing the scope.
  if (!splitScope(scope).includes('openid')) return reply.code(200).send(response);

  const atHash = createHash('sha256')
    .update(accessToken)
    .digest()
    .subarray(0, 16)
    .toString('base64url');

  const idClaims = assembleClaims({ profile, subjectClaim, scope, destination: 'id_token' });
  const idToken = await new jose.SignJWT({
    ...idClaims,
    nonce: nonce || undefined,
    azp: clientId,
    at_hash: atHash,
    auth_time: at,
  })
    .setProtectedHeader({
      alg: tenant.keyMaterial.alg,
      kid: tenant.keyMaterial.kid,
      typ: 'JWT',
    })
    .setIssuer(tenant.issuer)
    .setAudience(clientId)
    .setSubject(profile.id)
    .setIssuedAt()
    .setExpirationTime(`${config.tokenTtlSeconds}s`)
    .sign(tenant.keyMaterial.privateKey);

  return reply.code(200).send({ ...response, id_token: idToken });
}
