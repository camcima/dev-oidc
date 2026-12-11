// release-it configuration: the standard `.release-it.json` from the camcima
// lib-standards templates, with two repo-specific changes.
//
// The header is CHANGELOG.md's existing preamble: the plugin strips exactly
// this text before prepending the new section, so a shorter header would push
// the preamble below the new release.
//
// It stays in JavaScript for `parserOpts`. The changelog
// parser reads any `#word` in a commit body as an issue reference, so the hex
// color formats in one commit (#rgb, #rrggbb) became links to issues that do
// not exist. A regular expression limits issue references to `#` followed by
// a digit, and JSON cannot hold one (see "Known limitations" in RELEASING.md).
/** @type {import("release-it").Config} */
module.exports = {
  git: {
    commitMessage: 'chore(release): v${version}',
    tag: false,
    push: false,
    requireUpstream: false,
    requireCleanWorkingDir: true,
  },
  github: {
    release: false,
  },
  npm: {
    publish: false,
  },
  hooks: {
    'before:init': ['node scripts/release-guard.mjs prepare', 'pnpm run lint', 'pnpm test'],
    'after:bump': ['pnpm run build', 'pnpm run verify:pack'],
  },
  plugins: {
    '@release-it/conventional-changelog': {
      infile: 'CHANGELOG.md',
      header:
        '# Changelog\n\nAll notable changes to this project will be documented in this file.\n\nThe format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).',
      ignoreRecommendedBump: true,
      preset: {
        name: 'conventionalcommits',
        types: [
          { type: 'feat', section: 'Features' },
          { type: 'fix', section: 'Bug Fixes' },
          { type: 'perf', section: 'Performance' },
          { type: 'revert', section: 'Reverts' },
          { type: 'docs', section: 'Documentation', effect: 'changelog' },
          { type: 'refactor', section: 'Refactoring', effect: 'changelog' },
          { type: 'build', effect: 'hidden' },
          { type: 'chore', effect: 'hidden' },
          { type: 'ci', effect: 'hidden' },
          { type: 'style', effect: 'hidden' },
          { type: 'test', effect: 'hidden' },
        ],
      },
      parserOpts: {
        issuePrefixes: [/#(?=\d)/],
      },
    },
  },
};
