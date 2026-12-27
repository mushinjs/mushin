# Development

[Mushin.js](../README.md) · [简体中文](../README.zh-CN.md)

## Write a plugin

[Plugin authoring guide](../packages/core/cli/skills/mushin-plugin-dev/SKILL.md) · [Flow authoring guide](../packages/core/cli/skills/mushin-flows/SKILL.md)

Run these commands in your app folder.

```sh
npx mushin new plugin weather --no-enable
npm run typecheck
```

The [plugin template](../packages/core/cli/src/scaffold.ts) creates `plugins/weather/`. Review the source before you enable it. Omitting `--no-enable` enables the plugin immediately. The app also keeps a copy of the authoring guide in `skills/mushin-plugin-dev/SKILL.md`.

## Work on Mushin.js

To work on Mushin.js itself, run these commands from the root of the cloned repository.

```sh
pnpm install --frozen-lockfile
pnpm build        # builds the packages and the dashboard
pnpm start        # starts Mushin.js in ./instance
pnpm dev          # backend on :5160 and the dashboard dev server on :5173 (proxying /api); restarts on source changes, not on plugin folder changes
pnpm test         # unit and end-to-end tests (mock OneBot server and mock LLM)
pnpm typecheck    # TypeScript for all packages, vue-tsc for the dashboard
pnpm test:flows   # the saved test cases of every flow in ./instance, offline (mushin test)
pnpm test:pack    # after pnpm build: packs every package, installs the tarballs with npm, creates apps with create-mushin for npm and pnpm, and starts Mushin.js from each
```

Inside the repository the packages run from their TypeScript sources through tsx, so a change needs no build. Published packages are JavaScript: `pnpm build` compiles each package's `src/` into `dist/` with type declarations (`tsdown.config.ts`), and `publishConfig.exports` points the published package there. An install from npm loads tsx only when the instance's `plugins/` folder holds a TypeScript plugin.

## Run the source demo

From the repository root, after `pnpm install --frozen-lockfile` and `pnpm build`, run `pnpm demo`.

This starts an instance wired to a mock OneBot 11 server and a mock LLM, with a provider, two bots, some chat traffic and a Fairy conversation already in place. The default login token is `demo` unless you override `MUSHIN_ADMIN_TOKEN`.

## Packages

| Package | Role |
| --- | --- |
| `create-mushin` | `npm create mushin` / `pnpm create mushin`: writes a new app folder and installs it |
| `@mushinjs/core` | Action registry, plugin manager, message and provenance types |
| `@mushinjs/cli` | `mushin start`, `test`, `token reset`, `migrate`, `new plugin` and `upgrade` |
| `@mushinjs/plugin-storage` | JSON documents in the data directory |
| `@mushinjs/plugin-database` | The database service (minato; SQLite in `data/mushin.db` by default) and the actions behind the Database page |
| `@mushinjs/plugin-providers` | Provider records and the `llm` service |
| `@mushinjs/plugin-provider-openai` | OpenAI-compatible and Azure OpenAI provider types |
| `@mushinjs/plugin-provider-anthropic` | Anthropic provider type, with presets for Anthropic-compatible endpoints |
| `@mushinjs/plugin-provider-gemini` | Native Google Gemini provider type (chat, tools, images, embeddings) |
| `@mushinjs/plugin-provider-typesafe` | TypeSafe Jev decision provider type (noul, choice, score and box questions) |
| `@mushinjs/plugin-bots` | Bot records, per-bot runtimes, sessions, message records |
| [Platform adapters](adapters.md) | OneBot 11, QQ Official Bot, Discord, Telegram and KOOK |
| `@mushinjs/plugin-fairy` | Fairy's tool loop, skills, page profiles, tool policy and token budget |
| `@mushinjs/plugin-mcp` | MCP client (stdio and Streamable HTTP); each MCP tool becomes an action |
| `@mushinjs/plugin-console` | HTTP API, WebSocket, admin token, dashboard hosting, and the MCP server at `/mcp` |
| `@mushinjs/plugin-flows` | Flow documents, node types, validation and the execution engine |
| `@mushinjs/plugin-terminal` | Lets Fairy run commands and edit files on this machine, and flow nodes that run commands locally or over SSH (opt-in) |
| `@mushinjs/plugin-browser` | Lets Fairy use Chrome, Edge or Chromium on this machine, shown live in the Fairy workspace (opt-in) |
| `@mushinjs/plugin-stats` | Hourly counts of messages, commands, flow runs and model usage (kept hourly for 30 days, daily for a year, in `data/plugins/stats/`) and process samples for the overview |
| `@mushinjs/bot-plugin-companion`, `@mushinjs/bot-plugin-echo`, `@mushinjs/bot-plugin-llm-chat`, `@mushinjs/bot-plugin-flows` | Bot plugins |
| `@mushinjs/plugin-demo` | Offline demo provider, sandbox bot adapter and sample flows (opt-in) |
| `@mushinjs/plugin-market` | Plugin marketplace and update checks |
| `@mushinjs/plugin-permissions`, `@mushinjs/plugin-personas`, `@mushinjs/plugin-knowledge` | Permissions, personas and knowledge bases |
| `@mushinjs/plugin-agent-sessions`, `@mushinjs/plugin-agent-antigravity` | External agent sessions and Antigravity CLI |
| `@mushinjs/plugin-provider-chatgpt` | Sign in with ChatGPT |
| `@mushinjs/ui` | Shared UI components |
| `@mushinjs/dashboard` | The Vue 3 dashboard |

## Dashboard and bots

| Area | What you get |
| --- | --- |
| Plugin architecture | Every feature is a Cordis plugin. App plugins extend Mushin.js; bot plugins run per bot, each bot in its own isolated context. |
| Overview | The start page: bots online, today's messages and model tokens, flows with errors, commands, providers and plugins; a message chart for 24 hours or 7 days per bot; the busiest chats, users, commands, flows and models; live CPU, memory and event loop delay; versions, uptime and data directory size. |
| Bots | Create, start, stop and configure bots; enable bot plugins per bot; each bot's commands and `/help`. |
| OneBot adapter | OneBot v11 over WebSocket, in forward mode (Mushin dials the OneBot implementation) or reverse mode (the implementation dials Mushin), or over HTTP (API calls plus signed event reports). |
| Platform adapters | QQ official bots (WebSocket gateway or signed webhook), Discord (gateway), Telegram (long polling or webhook) and KOOK (WebSocket or webhook), each a plugin of its own. |
| Conversation flows | A visual editor for bot behavior: wire triggers, conditions, variables, LLM calls and replies into a graph, test it with a made-up message, and watch live runs light up the path. Fairy can build flows too. |
| Live conversation view | Messages appear as they arrive. Hover a message to see its type, supported platforms and what generated it (an LLM with provider and model, a plugin, or a flow). |
| Dashboard | Vue 3 + Reka UI + UnoCSS, English and Simplified Chinese, light and dark themes, works on phones. |

## Releasing

Run `pnpm changeset` for user-facing changes. To release, run `pnpm changeset version` and `pnpm install` locally, review the changes, then commit and push to `main`. The Release workflow publishes missing versions to `latest` once all changesets have been consumed. `@mushinjs/core` and `@mushinjs/cli` share one version. Plugins and other packages version independently. See [the release guide](../.changeset/README.md) for the npm Trusted Publishing setup.

---

[Getting started](getting-started.md) · [Adapters](adapters.md) · [Flows](flows.md) · [Fairy & MCP](fairy.md)
