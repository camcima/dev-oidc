import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { decodeJwt } from 'jose';
import type { Client } from '@/config/schema.js';
import type { ActiveTenantState } from '@/hub/tenant-state.js';
import { renderLogoutPage } from '@/oidc/logout-page.js';

export interface LogoutDeps {
  getTenant: (req: FastifyRequest) => ActiveTenantState;
  pathPrefix?: string;
}

interface LogoutParams {
  post_logout_redirect_uri?: unknown;
  state?: unknown;
  client_id?: unknown;
  id_token_hint?: unknown;
}

type LogoutParam = keyof LogoutParams;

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

function readParam(
  query: LogoutParams,
  body: LogoutParams | undefined,
  name: LogoutParam,
): string | undefined {
  // OIDC RP-Initiated Logout §2 allows the parameters to arrive as query
  // string or, for POST, as form-encoded body fields.
  const fromQuery = query[name];
  if (typeof fromQuery === 'string' && fromQuery !== '') return fromQuery;
  const fromBody = body?.[name];
  if (typeof fromBody === 'string' && fromBody !== '') return fromBody;
  return undefined;
}

export function registerLogout(app: FastifyInstance, deps: LogoutDeps): void {
  const prefix = deps.pathPrefix ?? '';
  const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    const tenant = deps.getTenant(request);
    const query = (request.query ?? {}) as LogoutParams;
    const body = request.body as LogoutParams | undefined;
    const requested = readParam(query, body, 'post_logout_redirect_uri');
    const state = readParam(query, body, 'state');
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
    const clientId = readParam(query, body, 'client_id');
    const hint = readParam(query, body, 'id_token_hint');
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
