# Contributing

Thanks for considering contributing to dev-oidc.

## Prerequisites

- Node.js 22 or 24 for development, tests and builds; CI covers both
- Node.js 24 to cut a release
- pnpm (the version is pinned by `packageManager`; use [Corepack](https://nodejs.org/api/corepack.html) or `npm i -g pnpm`)
- Docker, only to build or run the image locally
- On Windows, use [WSL](https://learn.microsoft.com/windows/wsl/): the release scripts spawn
  `pnpm` and `npm` without a shell, and the git hooks run multi-line `sh` commands

## Setup

```bash
git clone https://github.com/camcima/dev-oidc.git
cd dev-oidc
pnpm install
```

`pnpm install` also installs the git hooks (`prepare` runs `lefthook install`).

## Running checks

```bash
pnpm run lint          # type check, then oxlint
pnpm run format        # format with oxfmt
pnpm run format:check  # check formatting without writing
pnpm test              # run the tests (pnpm run test:watch for watch mode)
pnpm run build         # build dist/ with tsup
pnpm run verify:pack   # pack the tarball and check it as a consumer would
```

CI and the release tooling rely on these scripts plus `test:coverage`, `release`, `release:tag`
and `prepare`; [RELEASING.md](./RELEASING.md#package-setup) lists all of them and the
devDependencies they need.

## Git hooks

[Lefthook](https://github.com/evilmartians/lefthook) runs these checks:

- **pre-commit** (in parallel): `oxlint --deny-warnings` and `oxfmt --check` on staged files, plus
  `gitleaks git --pre-commit --staged --redact` when [gitleaks](https://github.com/gitleaks/gitleaks) is installed
- **commit-msg**: commitlint validates the message against Conventional Commits
- **pre-push**: gitleaks over the commits being pushed (`@{u}..HEAD`, or `origin/main..HEAD` on a
  branch with no upstream), when installed

The type check is not a hook; `pnpm run lint` runs it, and CI does too. Please don't bypass the
hooks (`--no-verify`): if a check fails, fix the root cause.

## Commit style

Commit messages and **pull request titles** follow
[Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `test:`,
`chore:`). Pull requests are squash-merged and the squash title is what feeds `CHANGELOG.md`, so
the `pr-title` check enforces it. Examples:

- `feat(admin): add bulk-delete endpoint`
- `fix(oidc): reject mismatched redirect_uri earlier`
- `docs: document admin UI`

`feat`, `fix`, `perf`, `revert`, `docs` and `refactor` appear in the changelog; the rest are hidden.

## Coding style

- TypeScript strict mode. Explicit types on every exported symbol and every variable in `src/`.
- ESM source (`"type": "module"`); the package ships ESM and CommonJS builds.
- Lint and format: [oxlint](https://oxc.rs/docs/guide/usage/linter) (shared rules in `.oxlint/standard.json`, type-aware) and [oxfmt](https://oxc.rs/docs/guide/usage/formatter) (shared style in `.oxfmtrc.json`). Both files are copied from the camcima library standard, so change neither here. Repo-specific lint settings go in `.oxlintrc.json`: turn a rule off only as narrowly as possible, with the reason in a comment. Format ignores go in `.prettierignore`. Run `pnpm run format` if in doubt.
- Tests: Vitest with TDD preferred. Each public function should have unit tests; integration tests live under `tests/integration/`.

## Pull requests

- Keep PRs focused. If you're changing multiple unrelated things, split into separate PRs.
- Include tests for new behavior.
- CI must pass (`ci-ok` is the required check, plus `pr-title`).
- `CHANGELOG.md` sections are generated at release time from the Conventional Commit subjects, so a well-written PR title is the changelog entry. The maintainer can hand-edit the generated section in the release PR; existing entries are never rewritten.
- Don't bump the version in PRs: the release PR does that (see [RELEASING.md](./RELEASING.md)).

## Local development with Docker

```bash
docker build -t dev-oidc:local .
docker run --rm -p 127.0.0.1:8095:8095 -v "$(pwd)/examples:/config:ro" dev-oidc:local
```

The image builds with pnpm through Corepack, so the version in `packageManager` applies there too.

## Dependencies

- pnpm refuses packages published less than 7 days ago (`minimumReleaseAge`); Dependabot waits
  the same 7 days before opening a PR.
- Install scripts are denied by default. Allowing one means an `allowBuilds` entry in
  `pnpm-workspace.yaml` with a reason.
- Security advisories are scanned by OSV-Scanner and the scan blocks CI. Ignoring one needs a
  per-advisory `[[IgnoredVulns]]` entry in `osv-scanner.toml` with an `ignoreUntil` date at most
  90 days out and a reason.

## Releasing

Maintainers: see [RELEASING.md](./RELEASING.md). A release is prepared through a pull request
(`pnpm release` on a `chore/release-*` branch) and tagged from `main` (`pnpm release:tag`). The
tag starts two workflows: `release.yml` publishes the npm package from CI with provenance, and
`release-docker.yml` publishes the image to `ghcr.io/camcima/dev-oidc`. Nothing is published
from a laptop.

## Questions

Open a GitHub issue with the "question" label.
