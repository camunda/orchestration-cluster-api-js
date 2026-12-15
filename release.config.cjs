const base = require('@camunda8/sdk-infra/configs/release.config.base.cjs');

// Tag-only releases (camunda/sdk-infra#157): nothing is committed to the release branch.
// semantic-release tags the commit the workflow tested and pushes only the tag and its
// note; package.json and src/runtime/version.ts are stamped in the release workspace.
// Release notes live in GitHub Releases, so CHANGELOG.md is no longer updated.
module.exports = base._helpers.tagOnly({
  ...base,
  plugins: [
    ...base._helpers.plugins({ changelog: false }),
    ['@semantic-release/npm', { npmPublish: true }],
    [
      '@semantic-release/github',
      {
        // GitHub release assets must have unique names. Uploading folders directly (e.g. `src/gen/**`)
        // causes collisions (multiple `index.ts`, etc). The release workflow generates a single,
        // versioned tarball under `release-assets/` for upload.
        assets: ['release-assets/*.tgz'],

        // Leave a trace on referenced issues/PRs when a release succeeds.
        // NOTE: automatic issue closing still depends on merges into the default branch.
        successComment:
          'Released in `${nextRelease.gitTag}` (npm: `@camunda8/orchestration-cluster-api@${nextRelease.version}`).',
      },
    ],
  ],
});
