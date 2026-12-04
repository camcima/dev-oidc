import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { decodeJwt } from 'jose';
import type { Client } from '@/config/schema.js';
import type { ActiveTenantState } from '@/hub/tenant-state.js';
import { renderLogoutPage } from '@/oidc/logout-page.js';
import { invalidParamDescription, readParams } from '@/oidc/params.js';

export interface LogoutDeps {
  getTenant: (req: FastifyRequest) => ActiveTenantState;
  pathPrefix?: string;
}

const LOGOUT_PARAMS = ['post_logout_redirect_uri', 'state', 'client_id', 'id_token_hint'] as const;

type LogoutParam = (typeof LOGOUT_PARAMS)[number];

/**
 * The client id an ID token was issued to: `azp` when present, else a
 * single-valued `aud`. The signature is not checked. The hint only picks
 * which client's registered URIs apply, every candidate still comes from the
 * config, and dev-oidc rotates its key on restart unless it is persisted, so
 * verifying would break logout for any token minted before a restart.
 */
function clientIdFromHint(hint: string): string | undefined {
  let claims: ReturnType<typeof decodeJwt>;
  try {
    claims = decodeJwt(hint);
  } catch {
    return undefined;
  }
  if (typeof claims.azp === 'string') return claims.azp;
  if (typeof claims.aud === 'string') return claims.aud;
  if (Array.isArray(claims.aud) && claims.aud.length === 1) return claims.aud[0];
  return undefined;
}

/**
 * OIDC RP-Initiated Logout §2 allows the parameters to arrive as query string
 * or, for POST, as form-encoded body fields. The query wins when both carry a
 * non-empty value. An empty value is returned as '' so the caller decides
 * whether that means absent: it does for the redirect URI, state and hint, but
 * an empty client_id names no client and must not widen the URI allowlist.
 */
function pickParam(
  query: Partial<Record<LogoutParam, string>>,
  body: Partial<Record<LogoutParam, string>>,
  name: LogoutParam,
): string | undefined {
  const fromQuery = query[name];
  if (fromQuery !== undefined && fromQuery !== '') return fromQuery;
  const fromBody = body[name];
  if (fromBody !== undefined && fromBody !== '') return fromBody;
  return fromQuery ?? fromBody;
}

function invalidParam(reply: FastifyReply, name: LogoutParam): FastifyReply {
  return reply.code(400).send({
    error: 'invalid_request',
    error_description: invalidParamDescription(name),
  });
}

export function registerLogout(app: FastifyInstance, deps: LogoutDeps): void {
  const prefix = deps.pathPrefix ?? '';
  const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    const tenant = deps.getTenant(request);
    // A repeated or non-string parameter is invalid_request, as on the other
    // endpoints. Reading it as absent turned a repeated client_id into "no
    // client named", which accepted every client's registered URIs.
    const fromQuery = readParams(request.query, LOGOUT_PARAMS);
    const fromBody = readParams(request.body, LOGOUT_PARAMS);
    if (!fromQuery.ok) return invalidParam(reply, fromQuery.invalid);
    if (!fromBody.ok) return invalidParam(reply, fromBody.invalid);
    const param = (name: LogoutParam): string | undefined =>
      pickParam(fromQuery.params, fromBody.params, name);
    const requested = param('post_logout_redirect_uri') || undefined;
    const state = param('state') || undefined;
    const config = tenant.runtime.get();

    if (!requested) {
      return reply
        .code(200)
        .type('text/html; charset=utf-8')
        .send(renderLogoutPage({ branding: config.branding }));
    }

    // RP-Initiated Logout 1.0 section 2: the URI must be registered for the
    // client that client_id or id_token_hint names. Without either, any
    // registered URI is accepted, as before.
    const clientId = param('client_id');
    const hint = param('id_token_hint') || undefined;
    // When both are sent, section 2 requires them to agree: a hint issued to
    // another client (or one that cannot be read) means the RP is confused
    // about which session it is ending.
    if (clientId !== undefined && hint !== undefined && clientIdFromHint(hint) !== clientId) {
      return reply.code(400).send({
        error: 'invalid_request',
        error_description: 'id_token_hint was not issued to client_id',
      });
    }
    let candidates: readonly Client[] = config.clients;
    if (clientId !== undefined || hint !== undefined) {
      const named = clientId ?? clientIdFromHint(hint ?? '');
      const client = config.clients.find((c) => c.clientId === named);
      if (!client) {
        return reply.code(400).send({
          error: 'invalid_request',
          error_description:
            clientId !== undefined
              ? 'client_id is not a registered client'
              : 'id_token_hint does not name a registered client',
        });
      }
      candidates = [client];
    }
    const allowedUri = candidates
      .flatMap((c) => c.postLogoutRedirectUris)
      .find((u) => u === requested);

    if (!allowedUri) {
      return reply.code(400).send({
        error: 'invalid_request',
        error_description: 'post_logout_redirect_uri not registered',
      });
    }

    // allowedUri comes from the config allowlist, never from the request.
    // Per OIDC RP-Initiated Logout §3, `state` is echoed back verbatim so the
    // RP's signout callback can correlate the response.
    if (state === undefined) {
      return reply.code(302).header('location', allowedUri).send();
    }
    const url = new URL(allowedUri);
    url.searchParams.set('state', state);
    return reply.code(302).header('location', url.toString()).send();
  };

  app.get(`${prefix}/logout`, handler);
  app.post(`${prefix}/logout`, handler);
}
