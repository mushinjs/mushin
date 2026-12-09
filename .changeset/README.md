# Changesets

Every pull request that changes what users get adds a changeset: run `pnpm changeset`, pick the bump, and write one line for the changelog.

All `@mushinjs/*` packages share one version (the `fixed` group in `config.json`), because the version of `@mushinjs/core` is the Mushin.js version that plugins check against.

When a pull request with a changeset merges into `main`, the release workflow:

- publishes a snapshot of every package to the `next` tag on npm, such as `0.2.0-next.20261111120000`, so `npm i @mushinjs/cli@next` gets it right away;
- opens or updates the "Version Packages" pull request. Merging that one publishes the release to the `latest` tag.

Publishing goes through `scripts/publish.ts`, which publishes `create-mushin` last, only once npm has every other package at the same version, because `create-mushin` writes its own version into the apps it makes. It also stops before publishing anything when a package is not on npm yet: Trusted Publishing cannot create a package, so a new package's first version is published by hand, and the package then names `release.yml` as its trusted publisher on npmjs.com.
