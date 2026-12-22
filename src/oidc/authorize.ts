import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Client } from '@/config/schema.js';
import type { ActiveTenantState } from '@/hub/tenant-state.js';
import { renderLoginPage } from '@/login/page.js';
import { invalidParamDescription, readParams } from '@/oidc/params.js';
import {
  deliverAuthorizationResponse,
  parseResponseMode,
  type ResponseMode,
} from '@/oidc/response-mode.js';

/** RFC 7636 4.2: BASE64URL(SHA256(verifier)) without padding is 43 characters. */
const S256_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/**
 * Longest state, nonce or scope accepted. These are kept in the pending store
 * until the login page is submitted or expires, and a POST body may be up to
 * the route's bodyLimit, so without a cap a burst of requests within the
 * pending TTL could hold gigabytes. Real values are far shorter than this.
 */
export const MAX_STORED_PARAM_LENGTH = 4096;
const STORED_PARAMS = ['state', 'nonce', 'scope'] as const;

/**
 * Cap on a POST /authorize or /authorize/complete body. The forms are a few
 * hundred bytes; Fastify's 1 MiB default only gave an attacker more to send.
 */
export const AUTHORIZE_BODY_LIMIT = 64 * 1024;

export interface AuthorizeDeps {
  getTenant: (req: FastifyRequest) => ActiveTenantState;
  pathPrefix?: string;
  /**
   * Maps a tenant slug to its admin page URL. Defaults to the legacy '/admin';
   * null when no admin UI is registered, so the login page shows no link.
   */
  adminPath?: ((slug: string) => string) | null;
}

const AUTHORIZE_PARAMS = [
  'client_id',
  'redirect_uri',
  'response_type',
  'scope',
  'state',
  'nonce',
  'prompt',
  'response_mode',
  'code_challenge',
  'code_challenge_method',
  'request',
  'request_uri',
] as const;

/**
 * Delivers an authorization error the way RFC 6749 §4.1.2.1 requires: back to
 * the client's registered redirect_uri with `error` (plus `state`) rather than
 * answering JSON, in the response mode the client asked for. Returning JSON
 * meant the relying party's own error-callback path was never exercised
 * against dev-oidc, and a browser user saw a raw error object instead of
 * their app's error page.
 *
 * `redirectUri` is always the value matched against client.redirectUris, so
 * nothing request-controlled reaches the Location header or form action.
 */
function errorRedirect(
  reply: FastifyReply,
  redirectUri: string,
  mode: ResponseMode,
  error: string,
  description: string | undefined,
  state: string | undefined,
): FastifyReply {
  const params: Record<string, string> = { error };
  if (description !== undefined) params.error_description = description;
  if (state !== undefined && state !== '') params.state = state;
  return deliverAuthorizationResponse(reply, redirectUri, params, mode);
}

/**
 * Public clients must use PKCE; confidential clients (those holding a
 * clientSecret) may skip it, matching how Entra and Auth0 behave. An explicit
 * `requirePkce` on the client overrides both defaults.
 */
function pkceRequired(client: Client): boolean {
  return client.requirePkce ?? client.clientSecret === undefined;
}

export function registerAuthorize(app: FastifyInstance, deps: AuthorizeDeps): void {
  const prefix = deps.pathPrefix ?? '';
  // OIDC Core §3.1.2.1: the same request may arrive as a GET query string or
  // a form-encoded POST body.
  const handle = async (
    request: FastifyRequest,
    reply: FastifyReply,
    source: unknown,
  ): Promise<FastifyReply> => {
    const tenant = deps.getTenant(request);
    const config = tenant.runtime.get();

    // Until client_id and redirect_uri are both validated there is nowhere
    // safe to send the user, so these two stay direct 400s per the RFC.
    const target = readParams(source, ['client_id', 'redirect_uri']);
    if (!target.ok) {
      return reply.code(400).send({
        error: 'invalid_request',
        error_description: invalidParamDescription(target.invalid),
      });
    }
    const { client_id: clientId, redirect_uri: requestedRedirect } = target.params;
    if (!clientId) {
      return reply
        .code(400)
        .send({ error: 'invalid_request', error_description: 'client_id is required' });
    }
    const client = config.clients.find((c) => c.clientId === clientId);
    if (!client) {
      return reply
        .code(400)
        .send({ error: 'invalid_client', error_description: 'unknown client_id' });
    }

    if (!requestedRedirect || !client.redirectUris.includes(requestedRedirect)) {
      return reply.code(400).send({
        error: 'invalid_request',
        error_description: 'redirect_uri does not match a registered value',
      });
    }

    // Resolve from the config allowlist rather than reusing the request value,
    // so only config-sourced data reaches the Location header.
    const redirectUri = client.redirectUris.find((u) => u === requestedRedirect)!;
    // A repeated state cannot be echoed faithfully, so it is dropped from the
    // error redirect rather than guessed at. An oversized one is dropped too,
    // since it is about to be rejected and would only bloat the Location.
    const stateRead = readParams(source, ['state']);
    const readState = stateRead.ok ? stateRead.params.state : undefined;
    const state =
      readState !== undefined && readState.length <= MAX_STORED_PARAM_LENGTH
        ? readState
        : undefined;

    // Resolve the response mode before any other check so every later error
    // reaches the client where it is listening (MSAL reads only the fragment).
    // A mode that cannot be resolved is itself reported in the default mode.
    const modeRead = readParams(source, ['response_mode']);
    if (!modeRead.ok) {
      return errorRedirect(
        reply,
        redirectUri,
        'query',
        'invalid_request',
        invalidParamDescription(modeRead.invalid),
        state,
      );
    }
    const responseMode: ResponseMode | null = parseResponseMode(modeRead.params.response_mode);
    if (responseMode === null) {
      return errorRedirect(
        reply,
        redirectUri,
        'query',
        'invalid_request',
        'response_mode must be one of query, fragment, form_post',
        state,
      );
    }
    const fail = (error: string, description?: string): FastifyReply =>
      errorRedirect(reply, redirectUri, responseMode, error, description, state);

    const all = readParams(source, AUTHORIZE_PARAMS);
    if (!all.ok) {
      return fail('invalid_request', invalidParamDescription(all.invalid));
    }
    const query = all.params;
    for (const name of STORED_PARAMS) {
      const value = query[name];
      if (value !== undefined && value.length > MAX_STORED_PARAM_LENGTH) {
        return fail(
          'invalid_request',
          `${name} must be at most ${MAX_STORED_PARAM_LENGTH} characters`,
        );
      }
    }

    // OIDC Core §6: a provider without request objects must say so. Ignoring
    // them would drop the parameters they carry without a word.
    if (query.request !== undefined) {
      return fail('request_not_supported', 'the request parameter is not supported');
    }
    if (query.request_uri !== undefined) {
      return fail('request_uri_not_supported', 'the request_uri parameter is not supported');
    }

    if (!query.response_type) {
      return fail('invalid_request', 'response_type is required');
    }
    if (query.response_type !== 'code') {
      return fail('unsupported_response_type', 'only the authorization code flow is supported');
    }

    // Presence, not truthiness: an empty challenge is a malformed one, not an
    // absent one. Stored as-is it yields a code no verifier can redeem.
    if (query.code_challenge !== undefined) {
      if (query.code_challenge_method !== 'S256') {
        return fail('invalid_request', 'code_challenge_method must be S256');
      }
      if (!S256_CHALLENGE.test(query.code_challenge)) {
        return fail(
          'invalid_request',
          'code_challenge must be the 43-character base64url SHA-256 of the code_verifier',
        );
      }
    } else if (pkceRequired(client)) {
      return fail('invalid_request', 'code_challenge is required for this client');
    }

    const requestedScope = query.scope ?? 'openid';
    const scopeTokens = requestedScope.split(/\s+/).filter(Boolean);
    if (!scopeTokens.includes('openid')) {
      return fail('invalid_scope', 'scope must contain "openid"');
    }

    if (client.allowedScopes) {
      const allowed = new Set(['openid', ...client.allowedScopes]);
      const denied = scopeTokens.filter((s) => !allowed.has(s));
      if (denied.length > 0) {
        return fail('invalid_scope', `scope not allowed for this client: ${denied.join(' ')}`);
      }
    }

    // dev-oidc holds no browser session, so it can never satisfy a silent
    // re-authentication. Answering login_required lets the relying party fall
    // back to an interactive redirect immediately; rendering the login page
    // into a hidden silent-renew iframe just hung until the RP timed out.
    const prompts = (query.prompt ?? '').split(/\s+/).filter(Boolean);
    if (prompts.includes('none')) {
      return fail('login_required', 'dev-oidc keeps no session; interactive login is required');
    }

    const pendingAuthId = tenant.pending.create({
      clientId: client.clientId,
      redirectUri,
      codeChallenge: query.code_challenge,
      nonce: query.nonce ?? '',
      state: state ?? '',
      scope: requestedScope,
      responseMode,
    });

    // Resolve the concrete action URL: if the prefix contains a :slug param,
    // substitute the actual tenant slug so the form posts to the right path.
    const concretePrefix = prefix.replace(':slug', tenant.slug);
    const html = renderLoginPage({
      pendingAuthId,
      profiles: config.profiles,
      branding: config.branding,
      actionUrl: `${concretePrefix}/authorize/complete`,
      adminUrl:
        deps.adminPath === null ? null : deps.adminPath ? deps.adminPath(tenant.slug) : '/admin',
    });

    // The page signs a user in with one click, so no other site may frame it
    // (clickjacking), and its single-use pendingAuthId must not be cached.
    // Only this response gets the headers: prompt=none returned a redirect
    // above, so silent renew in a hidden iframe is unaffected.
    return reply
      .code(200)
      .header('x-frame-options', 'DENY')
      .header('content-security-policy', "frame-ancestors 'none'")
      .header('cache-control', 'no-store')
      .type('text/html; charset=utf-8')
      .send(html);
  };

  // A browser navigates here; no script needs to read the response. CORS on
  // it let an allowed origin's script read the login page, and from there
  // drive /authorize/complete without the user.
  const navigation = { config: { cors: false } };
  app.get(`${prefix}/authorize`, navigation, (request, reply) =>
    handle(request, reply, request.query),
  );
  app.post(
    `${prefix}/authorize`,
    { ...navigation, bodyLimit: AUTHORIZE_BODY_LIMIT },
    (request, reply) => handle(request, reply, request.body),
  );
}
