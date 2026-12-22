<div align="center">

<picture>
  <img alt="dev-oidc" src="assets/logo.svg" width="520">
</picture>

<br>

[![CI](https://github.com/camcima/dev-oidc/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/camcima/dev-oidc/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/camcima/dev-oidc/graph/badge.svg)](https://codecov.io/gh/camcima/dev-oidc)
[![npm version](https://img.shields.io/npm/v/dev-oidc)](https://www.npmjs.com/package/dev-oidc)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7%2B-blue.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-green.svg)](https://nodejs.org/)

</div>

A minimal, config-driven OIDC provider for local development.

## Why

When you build an app that integrates with an OIDC provider (Azure AD / Entra, Auth0, Keycloak, Okta), local iteration is painful: you either bypass auth in dev (drift between dev and prod) or stand up a full IdP (slow). `dev-oidc` sits where the real IdP would — your app runs its real auth code path (redirect, token exchange, JWT verify, refresh) against a mock that you configure via a JSON file.

- **Full auth-code + PKCE** flow with redirect + login page + token exchange. PKCE is required of public clients and optional for confidential ones, matching Entra and Auth0.
- **Refresh tokens** with single-use rotation — each `/token` response carries a fresh `refresh_token`.
- **`/userinfo` endpoint** — standard OIDC userinfo, so libraries that hydrate the user from userinfo (Passport, Spring Security) work locally.
- **Profile tiles** on the login page — pick a user with one click, no password.
- **Hot reload** of the config file — edit the JSON on disk or from another tool, no restart.
- **Admin UI** at `/admin` for profile CRUD.
- **Persistent signing keys** (optional) so JWTs survive server restarts.
- **RS256 and ES256** signing algorithms, configurable per deployment.
- **Optional `clientSecret`** — public clients require no secret; confidential clients can use `client_secret_post` or `client_secret_basic`.
- **End-to-end scope propagation** — `scope` is reflected in the token response and as a claim in the access token.
- **`client_credentials` grant** for machine-to-machine callers (confidential clients only).
- **Spec-shaped authorization errors** — failures after `client_id`/`redirect_uri` validation redirect back to the client with `error`/`state`, so your app's error path runs in dev exactly as in production.
- **Root landing page** at `GET /` listing discovery, JWKS, and (when admin is enabled) the admin link.
- **CORS for local browser apps** — any loopback origin (`localhost`, `127.0.0.0/8`, `*.localhost`), plus every origin already registered in `redirectUris`/`postLogoutRedirectUris` and the advertised public URL.
- **OIDC-conformant enough** for `oidc-client-ts`, MSAL, and standard JWT libraries to work against it.

---

## Using dev-oidc in your project

This is a five-minute walkthrough to point an existing app's OIDC integration at dev-oidc instead of a real IdP during development.

### 1. Run dev-oidc

Pick one of the run modes below (Hub, Docker, CLI, programmatic). All modes read the same project JSON config.

In **Hub mode** (the default — `dev-oidc start`), each registered project is served under a URL slug derived from its directory name. This walkthrough assumes a slug of `my-app`. In **legacy mode** (`dev-oidc start --config <path>`) and **Docker**, drop the `/<slug>` segment from every URL below.

### 2. Point your app at it

Wherever your app reads its OIDC settings (usually env vars), swap the provider URLs for dev-oidc's:

| Your app's config key       | Production value                                  | Dev value (Hub mode)                                  | Dev value (legacy / Docker)                           |
| --------------------------- | ------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------- |
| `OIDC_ISSUER` / `authority` | `https://login.microsoftonline.com/<tenant>/v2.0` | `http://localhost:8095/my-app`                        | `http://localhost:8095`                               |
| `OIDC_CLIENT_ID`            | your app registration ID                          | matches `clients[].clientId` in dev-oidc config       | matches `clients[].clientId` in dev-oidc config       |
| `OIDC_AUDIENCE`             | your API's audience                               | matches `clients[].audience` in dev-oidc config       | matches `clients[].audience` in dev-oidc config       |
| Redirect URI                | your prod callback URL                            | matches `clients[].redirectUris[]` in dev-oidc config | matches `clients[].redirectUris[]` in dev-oidc config |

### 3. Use the login flow

URLs below show Hub mode; in legacy/Docker mode drop the `/my-app` segment.

1. Your app redirects to `http://localhost:8095/my-app/authorize?client_id=...&redirect_uri=...&response_type=code&scope=openid&code_challenge=...&code_challenge_method=S256`.
2. dev-oidc renders a tile per `profile` in the config.
3. User clicks a tile → dev-oidc redirects to your app's `redirect_uri` with a `code`.
4. Your app exchanges the code for tokens at `http://localhost:8095/my-app/token`.
5. Your app verifies the JWT using the JWKS at `http://localhost:8095/my-app/.well-known/jwks.json`.

The same code path runs in production — only the URLs change.

---

## Run mode 1 — Hub (recommended for many projects)

Run a single dev-oidc process that serves multiple project tenants concurrently. Each project keeps its own `dev-oidc.config.json` in its repo; a registry at `~/.config/dev-oidc/hub.json` tracks which projects are mounted.

**Setup:**

```bash
npm install -g dev-oidc                                # or run via npx
dev-oidc register /path/to/your/project                # accepts a project dir or a path to dev-oidc.config.json
# (optional) dev-oidc register /path/to/your/project --slug my-app
dev-oidc start                                         # listens on 127.0.0.1:8095
```

When given a directory, `register` looks for `dev-oidc.config.json` inside it. The slug defaults to a hyphenated form of the directory name; pass `--slug` to override.

Each tenant gets its own URL namespace:

- Discovery: `http://localhost:8095/<slug>/.well-known/openid-configuration`
- Authorize: `http://localhost:8095/<slug>/authorize`
- Token: `http://localhost:8095/<slug>/token`
- Admin: `http://localhost:8095/admin/<slug>`

The Hub's dashboard at `http://localhost:8095/admin` lists all registered tenants.

**Commands:**

| Command                      | What it does                              |
| ---------------------------- | ----------------------------------------- |
| `dev-oidc start`             | Start the Hub.                            |
| `dev-oidc register <path>`   | Mount a project's `dev-oidc.config.json`. |
| `dev-oidc unregister <slug>` | Remove a tenant from the registry.        |
| `dev-oidc list`              | List registered tenants.                  |

The Hub watches `hub.json` — `register`/`unregister` take effect within ~200 ms with no restart.

---

## TLS / HTTPS

dev-oidc serves HTTPS automatically when you enable it. The Docker image bundles `mkcert` so leaves are signed by your existing host CA — browsers trust them automatically once you've run `mkcert -install` once on your host.

Minimal `hub.json`:

```json
{
  "server": {
    "port": 8095,
    "host": "0.0.0.0",
    "publicUrl": "https://dev-oidc.localhost:8095",
    "tls": {
      "hostnames": ["dev-oidc.localhost", "localhost"]
    }
  },
  "tenants": []
}
```

`"host": "0.0.0.0"` is for the container, where the port mapping below decides who can connect. For a native Hub, use `"host": "127.0.0.1"`.

Compose snippet (Linux/WSL):

```yaml
services:
  dev-oidc:
    image: ghcr.io/camcima/dev-oidc:0.12.0
    ports:
      - '127.0.0.1:8095:8095'
    volumes:
      - ./hub.json:/config/hub.json:ro
      - dev-oidc-data:/data
      - ${HOME}/.local/share/mkcert:/home/node/.local/share/mkcert:ro
    command: [start, --hub-config, /config/hub.json]

volumes:
  dev-oidc-data:
```

Same-port HTTP→HTTPS redirect via [`@httptoolkit/httpolyglot`](https://github.com/httptoolkit/httpolyglot): plain `http://...` requests get `301`'d to `https://...` automatically. See [docs/tls.md](https://github.com/camcima/dev-oidc/blob/main/docs/tls.md) for the full feature reference, BYO mode, troubleshooting, and per-OS volume mount paths.

---

## Run mode 2 — Docker (recommended for teams)

> **Where the image lives:** the container image is published to the **GitHub Container Registry (GHCR)** at `ghcr.io/camcima/dev-oidc` — **not** Docker Hub. Always use the fully-qualified `ghcr.io/camcima/dev-oidc:<version>` reference. A bare name like `dev-oidc` or `camcima2/dev-oidc` resolves to Docker Hub, where no image is published, and the pull will fail. Browse tags at <https://github.com/camcima/dev-oidc/pkgs/container/dev-oidc>.

```bash
docker run --rm -p 127.0.0.1:8095:8095 \
  -v "$(pwd)/dev-oidc.config.json:/config/config.json:ro" \
  -v dev-oidc-data:/data \
  ghcr.io/camcima/dev-oidc:0.12.0
```

- `/config/config.json` — your config file (see [Config reference](#config-reference)). With `:ro`, the admin UI can show profiles but every edit answers `503 config_not_writable`. To edit profiles from the admin UI, drop `:ro`; the container's `node` user (uid 1000) needs write access to the file.
- `-p 127.0.0.1:8095:8095` publishes the port on your machine only. Keep the `127.0.0.1:` prefix: the admin API has no login, and the image sets `DEV_OIDC_ADMIN_ALLOW_REMOTE=1` because Docker traffic never arrives from loopback, so the port mapping is what keeps other machines out. Containers on the same compose network reach dev-oidc by service name either way.
- `/data` — optional persistent volume for the signing key (see [Signing-key persistence](#signing-key-persistence)).

The image listens on port `8095` inside the container. If you map it to a different host port (e.g. `-p 127.0.0.1:9000:8095`), pass `-e DEV_OIDC_PUBLIC_URL=http://localhost:9000` so the issuer dev-oidc advertises in discovery matches the URL relying parties actually call. The image's default `DEV_OIDC_PUBLIC_URL=http://localhost:8095` only fits the `8095:8095` mapping. With TLS enabled (`--tls` or `--tls-cert`/`--tls-key` in `command:`), an `http://` value from `DEV_OIDC_PUBLIC_URL` is advertised as `https://` with the same host and port, and a warning is logged. An explicit `--public-url http://…` is kept as given, with a warning.

---

## Run mode 2b — docker-compose (recommended for projects)

```yaml
# docker-compose.yml
services:
  dev-oidc:
    image: ghcr.io/camcima/dev-oidc:0.12.0
    volumes:
      - ./dev-oidc.config.json:/config/config.json:ro
      - dev-oidc-data:/data
    ports:
      - '127.0.0.1:8095:8095'
    environment:
      # Override the image's default `http://localhost:8095` so the issuer
      # advertised in discovery matches the URL `your-api` actually calls
      # over the compose network. Without this, your-api validates JWTs
      # against `http://dev-oidc:8095` but the `iss` claim is
      # `http://localhost:8095` — issuer mismatch, every request fails.
      DEV_OIDC_PUBLIC_URL: http://dev-oidc:8095
    healthcheck:
      test:
        - CMD-SHELL
        - 'wget -q -O- http://127.0.0.1:8095/.well-known/openid-configuration > /dev/null || exit 1'
      interval: 5s
      timeout: 2s
      retries: 10

  your-api:
    build: .
    depends_on:
      dev-oidc:
        condition: service_healthy
    environment:
      OIDC_ISSUER: http://dev-oidc:8095
      OIDC_CLIENT_ID: my-app
      OIDC_AUDIENCE: my-api

volumes:
  dev-oidc-data:
```

**Important notes:**

- Use `http://dev-oidc:8095` (the compose service name) for **server-to-server** calls between containers on the shared Docker network — for example, your API validating JWTs by fetching JWKS. The `DEV_OIDC_PUBLIC_URL` env on the dev-oidc service ensures the issuer claim in the discovery doc and JWTs matches that.
- Use `http://localhost:8095` for **browser-side** redirects and token calls — the user's browser doesn't resolve Docker service names. Pick whichever URL the majority of clients use as the issuer; for SPA + browser flows, set `DEV_OIDC_PUBLIC_URL: http://localhost:8095` (the image default) and have your-api validate against that same URL.
- The image's default `CMD` already passes `--host 0.0.0.0` so the published port is reachable from the host. The project config no longer accepts `host`/`port` fields — both are CLI/Hub concerns now.
- Publish the port as `127.0.0.1:8095:8095`, not `8095:8095`. The bare form listens on every interface of your machine, and the admin API has no login.
- `--public-url` on the CLI overrides `DEV_OIDC_PUBLIC_URL` if you'd rather pass it explicitly via `command:`.

---

## Run mode 3 — Legacy single-tenant CLI

Use this mode when you want a single isolated OIDC server for one project, without the Hub registry.

```bash
npm install --save-dev dev-oidc
npx dev-oidc start --config ./dev-oidc.config.json
```

Optional flags:

| Flag                 | Default     | Purpose                                           |
| -------------------- | ----------- | ------------------------------------------------- |
| `--port <number>`    | `8095`      | TCP port to listen on.                            |
| `--host <address>`   | `127.0.0.1` | Address to bind.                                  |
| `--public-url <url>` | derived     | Issuer base URL reported in discovery and tokens. |

These flags need `--config`. Without it `start` runs the Hub, which reads its settings from `hub.json`, so passing them is an error. `dev-oidc --version` prints the installed version.

Or programmatically, e.g. in a Vitest `globalSetup`:

```ts
import { createDevOidcServer, loadConfig } from 'dev-oidc';
// import { readFileSync } from 'node:fs';

const config = await loadConfig('./dev-oidc.config.json');
const server = await createDevOidcServer({
  config,
  // Optional. Defaults to `publicUrl` or `http://${listenHost}:${listenPort}`.
  // Pass explicitly when relying parties resolve dev-oidc through a
  // different name than the listen address.
  // issuer: 'http://localhost:8095',
  listenHost: '127.0.0.1',
  listenPort: 8095,
  // v0.3+: Optional. When set, serves HTTPS via @httptoolkit/httpolyglot
  // multiplex (same-port HTTP→HTTPS redirect included). Both Buffers must
  // be PEM-formatted.
  // tls: {
  //   cert: readFileSync('./certs/cert.pem'),
  //   key:  readFileSync('./certs/key.pem'),
  // },
});
await server.app.listen({ port: 8095, host: '127.0.0.1' });
```

---

## Config reference

Every field in `dev-oidc.config.json`:

> **Hub mode vs Legacy mode:** In Hub mode, the listener address, port, and issuer base URL are owned by the Hub process (configured in `~/.config/dev-oidc/hub.json`). In Legacy single-tenant mode, pass `--port`, `--host`, and `--public-url` to `dev-oidc start --config <path>`. The project config file no longer accepts `issuer`, `port`, or `host` fields — configs that include them fail validation with a tailored error.

```jsonc
{
  "signingKey": {
    "kid": "dev-key-1", // Required. Key ID surfaced in JWKS + JWT header.
    "alg": "RS256", // Default "RS256". Also supports "ES256" — see Signing algorithm below.
    "source": "generate", // Default "generate" (ephemeral) or "file:<path>" (persistent).
  },
  "clients": [
    // Required. One or more registered clients.
    {
      "clientId": "my-app", // What your app sends as `client_id`. Must not equal a profile id.
      "clientSecret": "s3cr3t", // Optional. Omit for public clients (no secret required).
      "redirectUris": [
        // Exact-match allowlist. Must be http(s) URLs — no custom app
        // schemes (e.g. "com.example.app://callback"), fragments, or
        // embedded credentials.
        "http://localhost:5173/auth/callback",
      ],
      "postLogoutRedirectUris": [
        // Optional. Default [].
        "http://localhost:5173/",
      ],
      "audience": "my-api", // Required. Populates the JWT `aud` claim.
      "allowedScopes": ["profile", "email"], // Optional. Opt-in scope allowlist — see "Scope propagation" below.
      "requirePkce": true, // Optional. Default: true for public clients, false for confidential ones.
    },
  ],
  "subjectClaim": "sub", // Default "sub". Use "oid" for Azure AD / Entra compat.
  "tokenTtlSeconds": 900, // Default 900. Access-token lifetime.
  "refreshTokenTtlSeconds": 28800, // Default 28800. Refresh-token lifetime.
  "branding": {
    "title": "Dev OIDC Login", // Default "Dev OIDC Login".
    "accentColor": "#1f6feb", // Default #1f6feb. Hex, a color name, or rgb()/rgba()/hsl()/hsla().
    "logoUrl": null, // Default null.
  },
  "profiles": [
    // The users offered on the login page.
    {
      "id": "alice", // Goes into the `sub` (or `oid`) claim.
      "displayName": "Alice Developer",
      "email": "alice@example.com",
      "description": "Portal admin", // Optional. Shown on the login card only — see below.
      "avatar": null, // Optional URL, default null.
      "claims": {
        // Optional. Merged into every JWT for this profile.
        "department": "Engineering",
        "platformRole": "admin",
      },
    },
  ],
}
```

`profiles[].description` is a short free-text hint (1–200 characters after trimming) shown on the person's login card under their email, so whoever is testing knows whom to pick: `"Portal admin"`, `"Passenger Journey leader · line manager"`, `"Outside the company, cannot sign in"`. It is **not** identity data: it never appears in the ID token, the access token, a refreshed token or the userinfo response, whatever the claim mapping. Profiles without it look exactly as before. If you do want a claim named `description` in your tokens, put it in `claims` like any other custom claim.

The canonical schema lives in [`src/config/schema.ts`](https://github.com/camcima/dev-oidc/blob/main/src/config/schema.ts) — it validates every config file on load and on hot reload, so typos fail fast with a zod error pointing at the bad field.

### Signing-key persistence

By default (`signingKey.source: "generate"`) a fresh RSA keypair is created at every boot. That's fine for one-shot tests but disruptive during interactive development: every container restart rotates the key, which invalidates any JWTs your app had in browser storage **and** breaks your API's cached JWKS until it refetches.

To persist the key across restarts, set `source` to `"file:<path>"`:

```jsonc
{
  "signingKey": { "kid": "dev-key-1", "source": "file:/data/signing-key.json" },
}
```

On first boot, dev-oidc generates a keypair and writes it to the path as JSON (with `0600` permissions). On subsequent boots it loads the same key. Mount a Docker volume at `/data` (or your chosen path) to persist it across container rebuilds:

```yaml
services:
  dev-oidc:
    volumes:
      - dev-oidc-data:/data
    # ...
volumes:
  dev-oidc-data:
```

Rotate the key by either changing the `kid` (dev-oidc will refuse to load a file with a mismatched kid, forcing you to delete and regenerate) or just deleting the file.

### Claim mapping

`subjectClaim` controls which JWT claim carries the user's ID. Three choices in practice:

- `"sub"` (default) — standard OIDC. Most libraries (`oidc-client-ts`, Auth0, Keycloak) read this.
- `"oid"` — Entra / Azure AD convention. If your backend expects `oid`, set this.
- Anything else — for custom integrations. The profile's `id` still lands in `sub` too; `subjectClaim` just adds an alias.

Everything in `profile.claims` is merged into the issued JWT verbatim, except these reserved names, which dev-oidc manages itself: `sub`, `name`, `given_name`, `family_name`, `picture`, `locale`, `email`, `email_verified`, `hd`, `iat`, `exp`, `nbf`, `jti`, `iss`, `aud`, `nonce`, `azp`, `at_hash`, `auth_time`, `scope`, `gty`, and the configured `subjectClaim`.

### Confidential clients

When a client entry includes `clientSecret`, dev-oidc requires the secret at the `/token` endpoint. Public clients (no `clientSecret`) continue to work without any secret, as before.

Two auth methods are accepted:

- **`client_secret_post`** — include `client_secret` as a form field in the `POST /token` body.
- **`client_secret_basic`** — HTTP Basic auth: `Authorization: Basic <base64(clientId:clientSecret)>`.

A body `client_secret` is compared exactly as the form or JSON parser decoded it. The Basic header accepts the credentials either form-urlencoded, as RFC 6749 §2.3.1 specifies, or raw, since many tools skip the encoding.

When the secret is missing or wrong, dev-oidc returns `401` with `WWW-Authenticate: Basic realm="dev-oidc"`.

Example config entry:

```json
{
  "clients": [
    {
      "clientId": "confidential-app",
      "clientSecret": "s3cr3t-value",
      "redirectUris": ["http://localhost:5173/auth/callback"],
      "audience": "my-api"
    }
  ]
}
```

### Signing algorithm

The `signingKey.alg` field accepts `"RS256"` (default) or `"ES256"`:

```json
{
  "signingKey": { "kid": "k1", "alg": "ES256", "source": "generate" }
}
```

File-backed key files written with `RS256` load unchanged when `alg` is `"RS256"`. ES256 key files written by this version are not loadable by alpha.2 — only forward-compatible within the same algorithm.

### Scope propagation

The `scope` parameter is propagated end-to-end:

- `/authorize` rejects requests whose `scope` does not include `openid` by redirecting to the `redirect_uri` with `error=invalid_scope`. The `client_credentials` grant does not require `openid`.
- The `/token` response `scope` field reflects the scope the client actually requested, not a hardcoded string.
- Access tokens carry a `scope` claim with the same value.

> **Scopes are test data, not authorization grants.** dev-oidc signs whatever
> scopes the client requests into the access token so you can exercise any
> scope your real IdP would issue. A resource server must never treat a
> dev-oidc scope as a granted permission. To simulate an IdP that enforces a
> scope policy, set `allowedScopes` on the client: requests containing any
> other scope are rejected with `invalid_scope` (`openid` is always allowed).

### Refresh token rotation

dev-oidc rotates refresh tokens on every use. The consumed token becomes invalid as soon as `/token` returns the new one. Apps that previously cached a single refresh token must capture and store the new `refresh_token` from each `/token` response.

A refresh may send `scope` to ask for less than was originally granted; the next refresh can still ask for the full grant. Asking for more is answered with `invalid_scope`. Leaving out `openid` returns no ID token.

---

## Endpoints

In **Hub mode**, every OIDC route is namespaced under the tenant slug; replace `:slug` with the slug you registered. In **legacy/Docker mode** drop the `:slug/` segment.

| Path (Hub)                                    | Path (Legacy/Docker)                    | Purpose                                                  |
| --------------------------------------------- | --------------------------------------- | -------------------------------------------------------- |
| `GET /`                                       | `GET /`                                 | Hub landing page (lists tenants).                        |
| `GET /:slug/.well-known/openid-configuration` | `GET /.well-known/openid-configuration` | Discovery doc.                                           |
| `GET /:slug/.well-known/jwks.json`            | `GET /.well-known/jwks.json`            | Public keys.                                             |
| `GET` / `POST /:slug/authorize`               | `GET` / `POST /authorize`               | Renders the login page (tiles).                          |
| `POST /:slug/authorize/complete`              | `POST /authorize/complete`              | Issues an auth code.                                     |
| `POST /:slug/token`                           | `POST /token`                           | Code exchange, refresh, and `client_credentials`.        |
| `GET` / `POST /:slug/userinfo`                | `GET` / `POST /userinfo`                | Claims of the signed-in user.                            |
| `GET` / `POST /:slug/logout`                  | `GET` / `POST /logout`                  | Ends the session.                                        |
| `GET /admin`                                  | `GET /admin`                            | Hub dashboard (Hub) / single admin page (Legacy/Docker). |
| `GET /admin/:slug`                            | —                                       | Per-tenant admin UI (profile CRUD).                      |

The authorization-code flow uses **PKCE with S256**. No implicit flow. Client secrets are optional — see [Confidential clients](#confidential-clients) below.

**When is PKCE required?** By default, public clients (no `clientSecret`) must send `code_challenge`; confidential clients may omit it, which is how Entra and Auth0 behave and what server-side stacks such as Spring Security expect. Set `clients[].requirePkce` to `true` or `false` to override per client. Whenever a `code_challenge` _is_ supplied, it is always verified at the token endpoint. The `code_verifier` must be 43 to 128 characters (RFC 7636 §4.1), and sending one for a request that had no `code_challenge` is refused with `invalid_grant`.

**Authorization errors.** Once `client_id` and `redirect_uri` are validated, errors are delivered by redirecting to the registered `redirect_uri` with `error`, `error_description` and the original `state` (RFC 6749 §4.1.2.1). An unknown `client_id` or an unregistered `redirect_uri` still returns `400` — there is nowhere safe to redirect. A failed code exchange revokes the code, as production IdPs do.

**Response modes.** `/authorize` honours the `response_mode` parameter for both the authorization code and authorization errors: `query` (the default when `response_mode` is absent or empty), `fragment` (parameters in the redirect URI's `#fragment`, as MSAL requests by default), and `form_post` (an auto-submitting HTML form that POSTs the parameters to the redirect URI). Any other value, or a repeated `response_mode`, is answered with `invalid_request` in the query. Discovery advertises `response_modes_supported: ["query", "fragment", "form_post"]`.

**Malformed requests.** A missing, repeated, or non-string parameter is answered with `invalid_request`, following the same redirect rule as other authorization errors. `/authorize` accepts its parameters as a GET query string or a form-encoded POST body (OIDC Core §3.1.2.1).

**Token responses** carry `Cache-Control: no-store` and `Pragma: no-cache`, including errors (RFC 6749 §5.1).

**UserInfo** serves only tokens issued to a person. `client_credentials` access tokens carry `gty: "client-credentials"` and are rejected with `invalid_token`. Their `sub` is the client id, which is why config validation rejects a `clientId` equal to a profile id.

**Request objects.** The `request` and `request_uri` parameters are not supported; they are answered with `request_not_supported` and `request_uri_not_supported`, and discovery says so.

**Access token claims.** User access tokens carry the `client_id` they were issued to (RFC 9068 §2.2).

**Logout.** When `client_id` or `id_token_hint` is sent, `post_logout_redirect_uri` must be registered for that client. When both are sent, the hint must have been issued to that `client_id` (RP-Initiated Logout 1.0 §2), or the request is answered with `400 invalid_request`. A repeated or empty `client_id` is rejected the same way.

**Size limits.** `state`, `nonce` and `scope` on `/authorize` are limited to 4096 characters each (`invalid_request` beyond that), and `POST /authorize` and `POST /authorize/complete` bodies to 64 KiB.

**Silent renew.** dev-oidc keeps no browser session, so `prompt=none` answers `error=login_required` immediately rather than rendering a login page into a hidden iframe. Relying parties fall back to an interactive redirect.

CORS allows loopback origins (`localhost`, `*.localhost`, `127.0.0.0/8`, `[::1]`), every origin that appears in a client's `redirectUris` or `postLogoutRedirectUris`, and the advertised public URL. Browser-based OIDC clients registered in the config can fetch the discovery doc, JWKS, and token endpoint without additional setup. Requests without an `Origin` header are unaffected.

---

## Admin UI

Visit `http://localhost:8095/admin` to:

- View all configured profiles.
- Add, edit, or delete profiles, including the optional **Description** shown on the login card (it is never sent in tokens). Leaving it blank removes it. Each change is applied to the config file as it currently is on disk, so an edit you saved a moment earlier is kept. The file is replaced atomically when its directory is writable; a bind-mounted file (the Docker setup) is rewritten in place instead. If the file does not validate at that moment, the admin API answers `409 config_invalid` and leaves it untouched. If it cannot be written at all (for example a `:ro` mount), the API answers `503 config_not_writable` and names the file. If something else writes the file between the read and the save (your editor, or a second dev-oidc serving the same file), the edit is abandoned with `409 config_changed` so the other change survives; reload and apply it again. A save from an edit form opened before the profile last changed is refused with `412 profile_changed`; API callers can get the same protection by sending the profile's revision as `If-Match`.
- View the full raw config.

The admin UI subscribes to a Server-Sent Events stream at `/admin/events`. When the JSON config file is edited externally (by another tool, another human, or a coding agent), a "Config changed on disk" banner appears so you can reload.

**No authentication on `/admin`.** Admin routes reject requests whose `Host`, `Origin`, or `Sec-Fetch-Site` header points to another site, which stops DNS-rebinding and cross-site form attacks from a browser. Those headers are chosen by the client, so they do not stop a script on another machine. That is the job of the peer-address check: admin routes answer only clients connecting from loopback, even when dev-oidc listens on `0.0.0.0`. Other clients get `403`.

**Proxies and tunnels.** A reverse proxy or tunnel (nginx, ngrok, cloudflared) on the same machine makes remote clients look local. Admin routes therefore refuse requests that carry a forwarding header such as `X-Forwarded-For`, and requests for a `publicUrl` host name that is not local. If your `publicUrl` uses a custom name that only points at your own machine (an `/etc/hosts` entry, say), list it in `DEV_OIDC_ADMIN_ALLOWED_HOSTS` (comma-separated); `localhost` and `*.localhost` need no entry. To open the admin UI from this machine through its own network address (such as `192.168.1.5`), list that address too; other machines are still refused. Do not list a name or address that a tunnel or proxy on this machine uses to serve others.

A proxy that rewrites `Host` to the address it connects to and adds no forwarding header, which is what a bare nginx `proxy_pass` does, looks exactly like a local client and cannot be detected. Always have a proxy that others can reach block `/admin`.

**Unknown host names.** The OIDC routes still answer any `Host`, but dev-oidc logs a warning the first time it sees a name that is neither local nor the `publicUrl`. A container name is expected there; a name you do not recognise may be a DNS-rebinding attempt.

`DEV_OIDC_ADMIN_ALLOW_REMOTE=1` turns these peer, proxy and `publicUrl` checks off. The Docker image sets it, because published-port traffic reaches the container from the Docker bridge, not from loopback; there, publishing the port as `127.0.0.1:8095:8095` is what keeps the admin API on your machine. If you deliberately expose dev-oidc on a network, put it behind a firewall, reverse-proxy auth, or a VPN. dev-oidc is a development tool, not a production service.

From the login page itself, a small "Manage profiles →" link jumps to `/admin` for quick iteration.

---

## Emulating Google Sign-In

dev-oidc works as a local stand-in for Google SSO. Start from [`examples/google.config.json`](examples/google.config.json) and point your app's issuer/authority at dev-oidc in dev.

1. **Issuer:** make it config-driven. In prod it's `https://accounts.google.com`; in dev it's your dev-oidc discovery URL (`http://localhost:8095/<slug>` in Hub mode, `http://localhost:8095` in legacy/Docker).
2. **Audience / client_id:** Google sets the ID token `aud` to your OAuth client ID — dev-oidc does the same (`aud` = `clientId`). Use the same value for `clients[].clientId`.
3. **Scopes:** request `openid profile email`. Identity claims are scope-gated: `profile` → `name`/`given_name`/`family_name`/`picture`/`locale`; `email` → `email`/`email_verified`. `hd` (Workspace hosted domain) is emitted whenever a profile sets `hostedDomain`.
4. **userinfo:** `GET`/`POST /userinfo` with the access token returns the same scope-gated claims, so Passport's Google strategy and Spring's `oidcUserService` work unchanged.

Caveat: Google access tokens are opaque; dev-oidc's are signed JWTs (more useful in dev). Don't write logic that depends on the access token being unparseable — read identity from the ID token or `/userinfo`.

---

## Limitations

- **Development only.** Not suitable for production use under any circumstances.
- **Single tenant per Docker container.** The Docker image runs in legacy single-tenant mode. Use Hub mode (CLI) for multi-tenant local development.
- **In-memory session state.** Authorization codes (60 s TTL) and refresh tokens (8 h default) are held in memory. A server restart invalidates all active codes and refresh tokens. Persistent session storage is intentionally out of scope. Signing keys can be persisted across restarts via `signingKey.source: "file:<path>"` (see [Signing-key persistence](#signing-key-persistence)).
- **Partial config hot-reload.** In Hub mode, a tenant whose config failed to load comes back as soon as the file is fixed. Edits to `clients`, `profiles`, `branding`, `subjectClaim`, `tokenTtlSeconds`, and `refreshTokenTtlSeconds` apply on the next request after the file watcher fires. A changed `refreshTokenTtlSeconds` applies to refresh tokens issued after the change; tokens already issued keep their expiry. Edits to `signingKey` (kid/alg/source) require a process restart — or, in Hub mode, `dev-oidc unregister <slug> && dev-oidc register <path>` — because they're baked into the per-tenant key material at activation time. Live-rotating a signing key would invalidate every JWT minted before the rotation; that's not a hot-reload behavior we want.
- **Signing key rotates on every restart** unless `source: "file:<path>"` is set.
- **No authentication on `/admin`.**
- **Logout without redirect.** When `/logout` is called without a `post_logout_redirect_uri`, the server returns a 200 HTML "Signed out" page with a link back to `/`. If a registered `post_logout_redirect_uri` is provided, the normal 302 redirect applies.

### What a refresh re-reads

Refreshing a token re-resolves the profile from the **current** config: the
profile's identity fields, custom `claims`, `subjectClaim`, and the access/ID-token
TTL (`tokenTtlSeconds`) are all read live, so editing a profile changes the claims
of already-authorized sessions on their next refresh (deleting the profile
invalidates them). Each refresh also issues a new refresh token whose lifetime
comes from the current `refreshTokenTtlSeconds`; a token already issued keeps the
expiry it was given. The **scope** is fixed: it was set at the original
`/authorize` request and is carried through refreshes unchanged. This
is deliberate test-double behavior, not how a production IdP treats an existing
grant.

---

## Library comparisons

- [`@navikt/mock-oauth2-server`](https://github.com/navikt/mock-oauth2-server) — JVM-based, highest protocol fidelity, generic login form UI. Use if you want JVM + stricter spec conformance.
- [`oauth2-mock-server`](https://github.com/axa-group/oauth2-mock-server) — Node, lighter footprint, programmatic hooks. Use if you don't need a login UI and want to drive auth programmatically in tests.
- [`node-oidc-provider`](https://github.com/panva/node-oidc-provider) — production-grade OIDC provider. Use if you want to build a real IdP, not a dev tool.
- **dev-oidc (this)** — Node, minimal, config-driven, login UI that lets you pick a profile with one click, admin UI, persistent keys. Use if that's what you want.

---

## Troubleshooting

**Browser shows `CORS error` when calling `/.well-known/openid-configuration`:**
dev-oidc allows loopback origins and every origin registered in a client's `redirectUris` or `postLogoutRedirectUris`. If your app runs anywhere else, such as a LAN address or a custom domain, register its URL there.

**API returns 401 "JWT verification failed" right after dev-oidc restarts:**
Your API's JWKS cache still has the old public key, but dev-oidc rotated it. Either restart your API, or enable [signing-key persistence](#signing-key-persistence).

**Inside Docker: `wget: can't connect to remote host: Connection refused` on healthcheck:**
Node binds IPv4-only when `host: "0.0.0.0"` but `localhost` can resolve to IPv6 inside Alpine. Use `127.0.0.1` in your healthcheck URL.

**`/authorize` returns 400 "redirect_uri does not match a registered value":**
The `redirect_uri` query param must exactly match one of `clients[].redirectUris[]` — no trailing slash tolerance, no path normalization.

**Config edits in the mounted file don't reload:**
Bind-mount file watching is unreliable on Docker Desktop for macOS/WSL2. `docker compose restart dev-oidc` after editing the config file is the simplest workaround. Edits made through the admin UI apply immediately, because the server reloads its own writes without waiting for the watcher; they need a mount without `:ro` (see [Run mode 2](#run-mode-2--docker-recommended-for-teams)).

---

## Coding-agent skill

This repo ships a [Claude Code](https://claude.com/claude-code) skill that walks an agent through wiring dev-oidc into your app — detect the existing OIDC integration, generate a matching `dev-oidc.config.json`, pick a run mode, update env vars or compose files. Source: [`skills/dev-oidc-setup/`](https://github.com/camcima/dev-oidc/tree/main/skills/dev-oidc-setup).

Install with the [`skills`](https://github.com/vercel-labs/skills) CLI from Vercel Labs:

```bash
# Claude Code
npx skills add camcima/dev-oidc --skill dev-oidc-setup -a claude-code

# Other supported agents (Cursor, Codex, Cline, etc. — see `npx skills agents`)
npx skills add camcima/dev-oidc --skill dev-oidc-setup -a <agent>
```

Once installed, ask the agent to "set up dev-oidc in this project" (or any equivalent phrasing) and it picks up from there. The skill handles both first-time wire-ups (Hub mode, Docker compose, or legacy CLI) and edits to an existing `dev-oidc.config.json`.

To uninstall: `npx skills remove dev-oidc-setup -a claude-code`.

---

## Contributing

Contributions welcome. See [CONTRIBUTING.md](https://github.com/camcima/dev-oidc/blob/main/CONTRIBUTING.md) for setup, style, and commit conventions. Security issues: please read [SECURITY.md](https://github.com/camcima/dev-oidc/blob/main/SECURITY.md) first.

## Releasing

dev-oidc ships to two registries: **npm** (the `dev-oidc` package) and **GHCR** (`ghcr.io/camcima/dev-oidc`). Both are published by CI from a `v*` tag; nothing is published from a laptop.

1. On a `chore/release-*` branch, `pnpm release <version>` (or `pnpm release:alpha`) bumps the version, writes the `CHANGELOG.md` section, builds, verifies the package and commits `chore(release): v<version>`. Open a PR and merge it.
2. From an up-to-date `main`, `pnpm release:tag` creates and pushes the tag `v<version>`.
3. The tag starts `release.yml`, which publishes the npm package with provenance and creates the GitHub Release, and `release-docker.yml`, which builds `linux/amd64` and `linux/arm64` and pushes `ghcr.io/camcima/dev-oidc:<version>`. The highest stable version also moves `:latest`; a prerelease (any version with a `-`, such as `0.13.0-alpha.0`) or an older line never does.

See [RELEASING.md](https://github.com/camcima/dev-oidc/blob/main/RELEASING.md) for the details, including re-publishing an image for an existing tag.

## Changelog

See [CHANGELOG.md](https://github.com/camcima/dev-oidc/blob/main/CHANGELOG.md).

## License

MIT.
