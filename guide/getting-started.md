# Getting Started

[Mushin.js](../README.md) · [简体中文](../README.zh-CN.md)

Mushin.js requires Node.js 22.13 or later. You can run the local `/score` sandbox flow before connecting a chat platform or a model API key.

`npm create mushin@0.4.0` pins the scaffolder version, while the scaffolder queries the registry separately to pick compatible package versions. By default, it installs CLI, core, storage, console, and market.

With the default peer settings, npm installs the dependencies of `@mushinjs/plugin-demo` automatically. The [short setup](../README.md#quick-start) was tested with npm 11.19.0. If you disable automatic peer installs, use the full list below. In both cases, install the plugins before starting the app for the first time.

## Create a project with npm

```bash
npm create mushin@0.4.0 my-bot
cd my-bot
npm install @mushinjs/plugin-bots@0.4.0 @mushinjs/plugin-providers@0.4.0 @mushinjs/plugin-flows@0.4.0
npm install @mushinjs/bot-plugin-flows@0.4.0 @mushinjs/plugin-demo@0.4.0
npm start
```

## Create a project with pnpm

With pnpm’s isolated layout, install `@cordisjs/plugin-server@1.7.0` explicitly so the local server can start.

```bash
pnpm create mushin@0.4.0 my-bot
cd my-bot
pnpm add @cordisjs/plugin-server@1.7.0 @mushinjs/plugin-bots@0.4.0 @mushinjs/plugin-providers@0.4.0
pnpm add @mushinjs/plugin-flows@0.4.0 @mushinjs/bot-plugin-flows@0.4.0 @mushinjs/plugin-demo@0.4.0
pnpm start
```

For an app without the example, omit the five sandbox packages. Keep `@cordisjs/plugin-server@1.7.0` if you use pnpm.

## Scripts, configuration, and private login

The generated `package.json` includes `start`, `typecheck`, and `upgrade` scripts. Local settings and runtime state live in `.env`, the generated config files, and `data/`.

By default, the terminal prints a private login link that grants admin access. If you set `MUSHIN_ADMIN_TOKEN` in the environment, open the console address and enter the token manually. If Quick setup opens, go straight to **Plugins** in the sidebar.

## Enable and use the Demo plugin

Open **Plugins** → **Installed**, find `@mushinjs/plugin-demo` (**Demo**), turn on the toggle, and open its gear settings. Enable **Create the demo bot** and **Condition branch (/score)**, then click **Save and reload**.

Go to **Bots**, open the demo bot, and switch to **Live conversation** → **Sandbox**. Send `/score 85`, `/score 30`, and `/score abc`. Demo replies are in Chinese. For the first two inputs, open **Runs** on the demo bot and click each record to see which branch ran on the canvas. The third run stops at the command node and returns a usage hint.

Disabling `@mushinjs/plugin-demo` cleans up the demo bot and sample flows it created. The [source repository demo](development.md#run-the-source-demo) uses mock services.

### Other samples

The Demo plugin adds a *Demo (offline)* provider type that answers without an API key, a *Demo sandbox* bot adapter that is always online, and a sandbox bot to try flows on. Nothing is created until you tick it in the plugin's settings.

- **Create the demo provider**: a provider of the offline type.
- **Create the demo bot**: a sandbox bot. In its live conversation view you play the test user: what you send is received by the bot as the test user's message (start with `@` to mention the bot). Fairy can do the same with the `demo.say` action.
- **Sample flows**: command reply (`/ping`, `/echo`), keyword trigger, condition branch (`/score 85`), cooldown and counter (`/checkin`), wait for a reply with a timeout (`/quiz`), LLM reply (`/ai`) and intent classification (`/客服`). They run on the demo bot when it exists, and the bot's built-in `/help` lists their commands.

To remove a sample flow, uncheck it in the Demo settings.

## Managing an instance

- The token is kept in `.env` as `MUSHIN_ADMIN_TOKEN`, so it stays the same across restarts.
- To replace it, run `npx mushin token reset`. Restart the instance and sign in with the new token. If you set the token in the environment, update that value as well.
- `MUSHIN_ADMIN_TOKEN` in the environment takes precedence over `.env`.
- The server listens on `127.0.0.1:5160`. Change host and port in `mushin.config.json` (the `server` entry).

### Plugins and local development

- `npx mushin new plugin <name>` creates a TypeScript plugin in `plugins/<name>/`, turned on and ready to edit; `npm run typecheck` checks it.
- Plugins can also live in folders outside the app: add them on the Plugins page (**Plugin folders**) or as `"pluginDirs": ["../shared-plugins"]` in `mushin.config.json`. Point a development copy and an instance at the same folder and a plugin written once runs in both. Code in these folders runs as part of Mushin.js, and imports `@mushinjs/*` from the app, so the folder needs no install of its own. After you edit a local plugin, its reload button (or `plugins.reload`) runs the new code without a restart.
- After installing, `create-mushin` asks which coding agents to write a guide for: `AGENTS.md` (Codex, Cursor, Amp, OpenCode and others), `CLAUDE.md`, `GEMINI.md`, `.github/copilot-instructions.md`, `.cursor/rules/mushin.mdc` or `.aiassistant/rules/mushin.md`. The guide is short: what Mushin.js is, this app's folder, version and dashboard address, how the parts fit, and which skill to read for which job, so the agent does not have to search. `npx mushin agents` asks again; `--agents agents,claude` (or `none`) answers without asking.
- Plugins that answer in chats have two switches. A bot plugin is turned on for each bot on the bot's **Plugins** tab, and the Plugins page has a switch that turns it off for every bot at once. An app plugin's chat commands (`ctx.bots.defineCommand`) answer only on the bots it is turned on for, on the same **Plugins** tab of each bot; turning the app plugin off on the Plugins page stops them everywhere. A plugin that picks its bots from its own per-bot settings (personas, knowledge bases, chat permissions) passes `bots` to `defineCommand` and has no switch on the bot's tab.
- A plugin that knows a domain (game rules, a catalog) does not need its own LLM fallback: it registers rules, reference material and tools with `ctx.flows.useChatContext()`, and the **LLM chat** plugin on the same bot answers free questions with them, images in the message included. The plugin-writing skill has an example.
- On the Plugins page, the small counts next to a running plugin say how many chat commands, flow nodes, tools (actions Fairy and the API can call) and bot adapters it adds; hover them for the names.

### Where things are kept

```
my-bot/
  package.json         the Mushin.js packages and plugins this app uses
  mushin.config.json   which plugins run, and their settings
  .env                 secrets: the admin token, provider keys, bot tokens, MCP headers
  AGENTS.md            what this folder is, for your coding agent (or CLAUDE.md, GEMINI.md… as chosen)
  .mcp.json            optional administrator connection for a local MCP client
  plugins/             your own plugins
  skills/              official and custom guides, each in <name>/SKILL.md
  data/                runtime state (back up the whole instance)
    mushin.db          SQLite database, if enabled
    core/              bots, providers, permissions
    bots/<id>/         one bot's message log
    fairy/             Fairy sessions, skills and settings
    plugins/<name>/    each plugin's own files
    backups/           copies Mushin.js makes before changing the folder
  logs/                bot logs, rotate as needed
  cache/               safe to delete
```

Settings marked as secret (`field(…, { secret: true })`) move to `.env` when saved. The configuration stores a reference such as `${DEEPSEEK_API_KEY}`. Environment variables override `.env`.

Keep `.env`, `data/` and backups private. Plugin data may contain login sessions, browser profiles and message history.

An instance from an older version is moved to this layout when it starts, after a copy of its `data/` folder goes to `data/backups/`, and the keys it kept in plain text move to `.env`. That copy still holds the old keys, so keep it private and follow your backup retention policy. To see the moves first, run `npx mushin migrate --dry-run`; `mushin migrate` makes them without starting.

## Moving from 1.x to 0.4

Mushin.js 0.4.0 continues from the 1.1.0 codebase. The project is back on 0.x while the plugin API evolves. Minor releases may break compatibility. Official plugins keep their own version numbers.

New apps follow the npm `latest` tag. Existing 1.x releases remain available. To stay on 1.x, keep your version ranges and lockfile and avoid `mushin upgrade`, which explicitly installs `latest`.

To switch, stop the app and back up its directory, including `.env`, `data/`, configuration and lockfile. Check that third-party and local plugins support 0.4, including their `mushin.requires.mushin` and `@mushinjs/core` peer ranges. Check the current npm `latest` tags for all installed official packages. If they match your target versions, run `npm run upgrade` or `pnpm run upgrade` to move the CLI, core and installed official plugins together. If you have local TypeScript plugins, run `npm run typecheck` or `pnpm run typecheck`. An empty `plugins/` folder can give `TS18003` because there are no files to check. Start the app and verify your bots and flows before resuming traffic.

[0.4.0 release notes and rollback instructions](https://github.com/mushinjs/mushin/releases/tag/v0.4.0)

---

[Adapters](adapters.md) · [Flows](flows.md) · [Fairy & MCP](fairy.md) · [Development](development.md)
