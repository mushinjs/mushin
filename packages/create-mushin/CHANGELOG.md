# create-mushin

## 0.4.0

### Minor Changes

- 7cedd9d: `create-mushin` asks which coding agents to write a guide for, as a list you tick with Space: `AGENTS.md` (Codex, Cursor, Amp, OpenCode and others), `CLAUDE.md`, `GEMINI.md`, `.github/copilot-instructions.md`, `.cursor/rules/mushin.mdc` and `.aiassistant/rules/mushin.md`. `--agents agents,claude` (or `none`) answers without asking; without a terminal it writes `AGENTS.md` and `CLAUDE.md`, and `CLAUDE.md` then only imports `AGENTS.md`.
  
  The guide is short. It says what Mushin.js is, where this app, its data and the Mushin.js packages are, its version and dashboard address, how plugins, actions, flows and the MCP server fit, and which skill to read for which job (writing a plugin, flows, troubleshooting, operations), with the path to each `SKILL.md`. The new `mushin agents` command writes it again. Mushin.js keeps it between `<!-- mushin:start -->` and `<!-- mushin:end -->` and leaves your own text around it alone. A start updates it after the folder moved, and `mushin upgrade` (through `mushin skills`) after the version changed; the `AGENTS.md` of an older app is replaced on upgrade.

### Patch Changes

- d1813cb: `npm create mushin` and `pnpm create mushin` only write a Mushin.js version that the registry really has. When `@mushinjs/cli` or `@mushinjs/core` is missing at create-mushin's own version (a release published only in part), the app gets the newest of `next` and `latest` that both have, and a line says so. If the registry cannot be reached, create-mushin's own version is used as before.
- a1328a6: The OneBot adapter, the dashboard, Fairy and the docs talk about OneBot 11 instead of NapCat alone: any implementation works, and NapCat, Lagrange and LLOneBot are named as examples. The adapter is shown as "OneBot v11", its address field is "OneBot address", connection logs and errors say "OneBot client" (reverse) or "OneBot server" (forward and http), and the non-standard APIs in the "Call OneBot API" node are marked "(extension)".

## 0.3.0

### Minor Changes

- 70a7af1: Mushin.js serves its actions over MCP at `/mcp`, for AI tools such as Claude Code. Requests need the admin token, and the tools follow the Agent's tool policy: tools turned off are not offered, and dangerous ones run only after the user approves them in the dashboard. A short list of tools is listed directly; `search_tools` and `call_tool` reach the rest. `mushin mcp` is a stdio bridge to it that reads the token from `.env`, and new apps (and `mushin upgrade`) get a `.mcp.json` that starts it.
- 51f6ffe: Four official skills for AI tools ship with the CLI: writing a plugin (starting with the questions to ask the user), building and testing flows, troubleshooting from logs and run records, and running the app (upgrades, backups, moving machines). New apps get them in `.claude/skills/`, `mushin upgrade` replaces them with the new version's, `mushin start` adds any that are missing, and `mushin skills` installs them on demand.

## 0.2.0

### Minor Changes

- 297dcae: `npm create mushin@next my-bot` (or `pnpm create mushin`) creates a Mushin.js app: a `package.json` with the Mushin.js packages, `AGENTS.md` for the AI you open in the folder, a `.gitignore` that keeps `.env`, `data/`, `cache/` and `logs/` out of git, and a `tsconfig.json` for local plugins. With pnpm it also writes the install-script settings pnpm needs.
  
  `mushin new plugin <name>` creates a TypeScript plugin in `plugins/<name>/` and turns it on. `mushin upgrade` updates the app's `@mushinjs` packages with its package manager (following `next` for a preview, `latest` otherwise, or `--tag`) and then moves the data to the new version's layout.
