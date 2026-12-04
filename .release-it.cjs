// release-it configuration. JavaScript rather than JSON so the changelog
// parser can take a regular expression: by default any `#word` in a commit
// body is read as an issue reference, so the hex color formats in one commit
// (#rgb, #rrggbb) became links to issues that do not exist. Only `#`
// followed by a digit counts now.
/** @type {import("release-it").Config} */
module.exports = {
  git: {
    requireBranch: 'main',
    requireCleanWorkingDir: true,
    requireUpstream: true,
    commitMessage: 'chore(release): v${version}',
    tagName: 'v${version}',
    tagAnnotation: 'v${version}',
    push: true,
  },
  github: {
    release: true,
  },
  npm: {
    publish: true,
  },
  hooks: {
    'before:init': [
      'node scripts/release-preflight.mjs',
      'npm run typecheck',
      'npm run lint',
      'npm run format:check',
      'npm test',
    ],
    'after:bump': ['npm run build', 'npm pack --dry-run'],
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
          {
            type: 'feat',
            section: 'Features',
          },
          {
            type: 'fix',
            section: 'Bug Fixes',
          },
          {
            type: 'perf',
            section: 'Performance',
          },
          {
            type: 'revert',
            section: 'Reverts',
          },
          {
            type: 'docs',
            section: 'Documentation',
            effect: 'changelog',
          },
          {
            type: 'refactor',
            section: 'Refactoring',
            effect: 'changelog',
          },
          {
            type: 'build',
            effect: 'hidden',
          },
          {
            type: 'chore',
            effect: 'hidden',
          },
          {
            type: 'ci',
            effect: 'hidden',
          },
          {
            type: 'style',
            effect: 'hidden',
          },
          {
            type: 'test',
            effect: 'hidden',
          },
        ],
      },
      parserOpts: {
        issuePrefixes: [/#(?=\d)/],
      },
    },
  },
};
