---
'create-mushin': patch
---

`npm create mushin` and `pnpm create mushin` only write a Mushin.js version that the registry really has. When `@mushinjs/cli` or `@mushinjs/core` is missing at create-mushin's own version (a release published only in part), the app gets the newest of `next` and `latest` that both have, and a line says so. If the registry cannot be reached, create-mushin's own version is used as before.
