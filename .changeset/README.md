# Changesets

Every pull request that changes what users get adds a changeset: run `pnpm changeset`, pick the packages that changed, and write one line for the changelog.

`@mushinjs/core` and `@mushinjs/cli` share one version (the `fixed` group in `config.json`), which is the Mushin.js version that plugins check against. Every other package has its own independent version: changing one plugin only bumps and publishes that plugin.

When a pull request with a changeset merges into `main`, the release workflow opens or updates the "Version Packages" pull request. Merging that PR publishes only the bumped packages to `latest` on npm and creates a GitHub Release when `@mushinjs/cli` is released.

Publishing goes through `scripts/publish.ts`, which checks that every package being published already exists on npm (Trusted Publishing cannot create a brand-new package: publish a new package's first version once by hand, then add `release.yml` as its trusted publisher on npmjs.com).
