# Security Policy

## Supported versions

Security fixes are released against the latest published minor (currently 0.12.x), on npm and as the `ghcr.io/camcima/dev-oidc` image; there are no long-term support branches.

dev-oidc is a **development tool**. It is not suitable for production use. Signing keys are generated at startup unless `signingKey.source` points at a key file. Client secrets are optional and exist so applications can exercise client authentication; they are stored in plain text in the config file and protect nothing of value.

The admin UI and API (`/admin`) have no login. They answer only clients connecting from loopback (or from an address of the same machine listed in `DEV_OIDC_ADMIN_ALLOWED_HOSTS`), whatever address dev-oidc listens on, and refuse requests relayed by a proxy or tunnel that adds forwarding headers or uses a non-local `publicUrl` host name. A proxy that rewrites `Host` and adds no such header cannot be told from a local client, so it must block `/admin` itself. `DEV_OIDC_ADMIN_ALLOW_REMOTE=1` lifts that restriction; the Docker image sets it, so there the protection is publishing the port as `127.0.0.1:8095:8095`. A way to reach the admin API from another machine without that opt-in is a security issue worth reporting.

Nevertheless, if you find a security issue that could affect development workflows (e.g., a way to inject executable code via a malformed config file), please report it privately.

## Reporting a vulnerability

Please report security issues via **private disclosure**:

1. Open a [security advisory](https://github.com/camcima/dev-oidc/security/advisories/new) on GitHub.
2. Or email the maintainers (see `MAINTAINERS` in the repo, if present).

Do **not** open a public issue for security matters.

We aim to:

- Acknowledge reports within 5 business days.
- Publish a fix within 90 days of the report, or explain why longer is needed.
- Credit reporters in the changelog unless they prefer anonymity.
