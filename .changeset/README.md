# Changesets

For each user-facing change, run `pnpm changeset`, select the affected packages and write a changelog entry. Commit the generated file with the change.

`@mushinjs/core` and `@mushinjs/cli` share one version (the `fixed` group in `config.json`), which is the Mushin.js version that plugins check against. Every other package has its own independent version: changing one plugin only bumps and publishes that plugin.

The release workflow waits while changesets are pending. When ready to release, run `pnpm changeset version` and `pnpm install` on an up-to-date checkout. Review the versions, changelogs and lockfile, then commit the changes and push to `main`. GitHub Actions publishes missing versions to `latest` on npm and creates a GitHub Release when `@mushinjs/cli` is released.

Publishing goes through `scripts/publish.ts`, which checks that every package being published already exists on npm (Trusted Publishing cannot create a brand-new package: publish a new package's first version once by hand, then add `release.yml` as its trusted publisher on npmjs.com).
