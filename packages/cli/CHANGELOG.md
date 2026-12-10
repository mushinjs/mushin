# @mushinjs/cli

## 0.4.0

### Minor Changes

- 4c4bf31: New Discord adapter (`@mushinjs/plugin-adapter-discord`). It connects through the gateway with heartbeats and session resumes, and explains in the bot's status when Discord refuses the token or a privileged intent. Guild channels are group chats and DMs are private chats with the person; mentions, replies, pictures (as embeds) and uploaded files go both ways, long text is split at 2000 characters, the server owner and Administrator roles count as group owner and admin, and the bot's text channels are its contacts. Other gateway events reach flows by name, such as `guild_member_add`. New instances load it by default.
- 32dbb16: New KOOK adapter (`@mushinjs/plugin-adapter-kook`). It connects over WebSocket (pinging, and resuming from the last event after a drop) or takes webhook events, answering KOOK's address check, checking the Verify Token, and reading compressed and encrypted bodies. Channel messages are group chats and direct messages private chats; KMarkdown mentions and quotes go both ways, pictures, video, voice and files are uploaded as KOOK assets, server owners and administrator roles count as group owner and admin, the bot's text channels are its contacts, and system events such as `joined_guild` reach flows by name. New instances load it by default.
- 397c7ad: New QQ official bot adapter (`@mushinjs/plugin-adapter-qq`) for bots registered on the QQ Open Platform. It connects over the WebSocket gateway (resuming dropped sessions) or receives Ed25519-signed webhook events, and covers group and C2C chats, guild channels and guild DMs. Replies name the message they answer within QQ's five-minute window, pictures, voice, video and files are uploaded before sending, and non-message events such as `group_add_robot` reach flows by name. New instances load it by default.
- 92584e1: New Telegram adapter (`@mushinjs/plugin-adapter-telegram`). It receives updates by long polling or through a webhook it registers itself (checked with a secret token derived from the bot token), and takes a custom API address for a self-hosted Bot API server or a reverse proxy. Mentions of the bot and `/command@Bot` are read as Mushin mentions and commands, answers stay in the forum topic they answer, pictures, voice, video and files go by address, `file_id` or upload, group roles come from `getChatMember`, and member changes, join requests and button presses reach flows as events. New instances load it by default.
- 7cedd9d: `create-mushin` asks which coding agents to write a guide for, as a list you tick with Space: `AGENTS.md` (Codex, Cursor, Amp, OpenCode and others), `CLAUDE.md`, `GEMINI.md`, `.github/copilot-instructions.md`, `.cursor/rules/mushin.mdc` and `.aiassistant/rules/mushin.md`. `--agents agents,claude` (or `none`) answers without asking; without a terminal it writes `AGENTS.md` and `CLAUDE.md`, and `CLAUDE.md` then only imports `AGENTS.md`.
  
  The guide is short. It says what Mushin.js is, where this app, its data and the Mushin.js packages are, its version and dashboard address, how plugins, actions, flows and the MCP server fit, and which skill to read for which job (writing a plugin, flows, troubleshooting, operations), with the path to each `SKILL.md`. The new `mushin agents` command writes it again. Mushin.js keeps it between `<!-- mushin:start -->` and `<!-- mushin:end -->` and leaves your own text around it alone. A start updates it after the folder moved, and `mushin upgrade` (through `mushin skills`) after the version changed; the `AGENTS.md` of an older app is replaced on upgrade.
- 03a081f: Plugins that answer in chats have a project switch and a switch on each bot. An app plugin's chat commands (`bots.defineCommand` without `bots`) answer only on the bots it is turned on for, from the bot's Plugins tab or `bots.plugins.enable`; bot plugins get a project switch on the Plugins page (`bots.plugins.setProject`). A bot's Runs tab now lists plugin runs beside flow runs: each message a plugin replied to, kept from the plugins after it, or failed on (`bots.runs`), with the log lines written meanwhile. The Plugins page shows how many commands, flow nodes, tools and adapters each running plugin adds, with the names on hover (`plugins.provides`).
- 29d99ef: New plugin `@mushinjs/plugin-browser` lets Fairy use Chrome, Edge or Chromium on this machine. `browser.open` returns the page as an outline in which each element has a ref. `browser.click`, `browser.type`, `browser.select` and `browser.press` act on those refs, and `browser.scroll`, `browser.back`, `browser.wait`, `browser.tabs`, `browser.tab`, `browser.screenshot`, `browser.evaluate` and `browser.close` cover the rest. The browser keeps its own profile so sign-ins stay. It runs without a window on servers. A setting makes clicks and typing ask first. The Fairy workspace has a **Browser** tab that shows the page after every step. There you can type an address, switch tabs, or click the picture to click the page. Fairy's tool rows show the address or the text typed.
- 87dd4b9: Fairy can write plugins itself. With the Terminal plugin on, a job that needs code (an outside API, data processing, a scheduled job) goes to the new **Developer** helper. Fairy first asks what the plugin should do. The helper then creates the plugin with the new `plugins.new` action, writes and reloads the code, tries it on a bot's sandbox chat, and reports its settings. Helpers now keep to their role's tools whatever name they send, and a role can run actions that appear after it started through `call_tool` (`tools.call`) and can need actions before Fairy offers it (`needs`).
  
  Local plugins can live in folders outside the app. Add them on the Plugins page (**Plugin folders**), with `plugins.folders.set`, or as `pluginDirs` in `mushin.config.json`. A development copy and an instance can share one folder. A plugin there imports `@mushinjs/*` from the app. Reloading a local plugin now runs its files as they are, including the files it imports, without a restart. `pnpm dev` no longer restarts when a file in a plugin folder changes.
- 181893c: The Agent is now Fairy. `@mushinjs/plugin-agent` is renamed `@mushinjs/plugin-fairy`; its service is `ctx.fairy`, its actions are `fairy.*` (`fairy__*` over MCP), its events are `fairy/event` and `fairy/changed`, and it stores its data under `data/fairy/`. Actions opt out with `fairy: false`, a call from Fairy has caller kind `fairy`, and its log tag is `fairy`. Nothing is migrated: conversations, skills and settings saved by the Agent are not carried over, and a config that lists `@mushinjs/plugin-agent` must list `@mushinjs/plugin-fairy` instead.
- dae6164: Plugins can teach the LLM chat their domain instead of calling the model themselves: `ctx.flows.useChatContext()` adds system rules, reference material and tools to the requests of "Ask the LLM" nodes (the LLM chat flow among them), on the plugin's own bot for a bot plugin. The node sends the images of the incoming message to the model, and asks again with the text only when the model cannot take them; its new **Show images** and **Plugin context** settings turn either off. A message no plugin answered now says so in the bot log (`processed in 3ms; not handled: … passed it on and nothing replied`).
- ad99545: Mushin.js updates itself from the dashboard. `mushin start` now runs the app under a small supervisor (`--no-supervisor` keeps one process), so the app can restart, and an update can install while the app is stopped: the supervisor installs the new version, migrates the data, starts it and waits for it, and if the install fails or the new version does not start or crashes right away, it puts back package.json, the lock file, the packages and the data folder and starts the old version. The new Updates plugin checks npm every six hours (official packages as one Mushin.js version, third-party plugins one by one with whether they run on this version) and offers `plugins.updates`, `plugins.applyUpdates`, `system.restart`, `system.updateChannel` and `system.updateResult`. The Plugins page shows a banner with the new version and its notes, a confirm dialog, an overlay while the app is away and how it went; third-party plugins get a version chip, an Updates filter and an Updates section in their panel; Settings → About has the update channel and Restart. Fairy's helpers cannot update or restart. Each Mushin.js release gets a GitHub Release with its changes.
- 10fe9d9: The terminal gets quiet once Mushin.js has started. Startup prints as before; when every plugin has started, the terminal shows only warnings and errors, with one dim line saying the full log is on the dashboard's Logs page. `--log-level error|warn|info|debug` (or `MUSHIN_LOG_LEVEL` in the shell or `.env`) sets what the terminal shows for the whole run instead.
  
  A warning or error that repeats prints once; later copies from the same source are counted, and a line such as "the same warning repeated 20 more times (latest 10:21:33)" follows every ten minutes while it continues, and when a different warning from that source arrives.
  
  The sign-in block is printed last, after the plugins and bots have started. Its commands run as they are from where you typed: started through `pnpm dev` or `npm start`, they go through the package manager (`pnpm exec mushin token reset --dir instance`).
  
  `mushin open` opens the dashboard in your browser, signed in, and prints the link. It reads the admin token from the shell or the app's `.env`, so it works while Mushin.js runs in another terminal.

### Patch Changes

- 8df3b8a: Fairy now always lists the Developer helper. While the Terminal plugin is off, the listing says so, and Fairy offers to turn the plugin on before handing over a code job. Before, Fairy said it could not write plugins and pointed to an outside coding tool. The Developer helper and the plugin-writing skill also add a flow node when the result is useful in flows, so code plugins appear in the flow editor.
- a1328a6: The OneBot adapter, the dashboard, Fairy and the docs talk about OneBot 11 instead of NapCat alone: any implementation works, and NapCat, Lagrange and LLOneBot are named as examples. The adapter is shown as "OneBot v11", its address field is "OneBot address", connection logs and errors say "OneBot client" (reverse) or "OneBot server" (forward and http), and the non-standard APIs in the "Call OneBot API" node are marked "(extension)".
- 071b9a9: A plugin market on the Plugins page (Plugins → Market). It reads the market index (https://mushinjs.github.io/market/index.json by default, with mirrors as a setting) or, when no index answers, npm's search for the `mushin-plugin` keyword, and shows each plugin as a card: group, official, picked, trusted publishing and built-in marks, weekly downloads, last update, and the newest version that runs on this Mushin.js (from `mushin.requires.mushin`); an incompatible one says what it needs. Installing lists the plugins that come along and, for third-party plugins, warns that the code runs with Mushin.js's rights and shows the publisher. An install that only adds packages goes in while Mushin.js runs and can turn the plugin on right away; one that would change installed packages restarts through the supervisor and rolls back when it fails. Third-party plugins can be uninstalled from their panel; built-in ones only turned off. The details panel shows a market package's README and versions, and each installed plugin's own log lines, which now carry the plugin that wrote them (`logs.recent` takes `plugin`, and the Logs page takes `?plugin=`). A setting allows only picked plugins; another switches the app's npm registry, such as to npmmirror. Updates and installs write exact versions to package.json. New actions: `market.list`, `market.package`, `market.settings`, `plugins.install`, `plugins.uninstall`; Fairy's helpers cannot install or uninstall.
- 1f8717d: The **Plugins** page is grouped by what plugins do (bot plugins, platform adapters, model providers, AI and agents, features, foundation, examples), from the new `mushin.category` field. Groups fold and remember it; a group with a problem stays open. Each row shows only its icon, name, description, gear and switch, and hovering explains the rest: the package and what it needs, what turning it on or off takes along, and its current settings. Clicking a plugin opens a details panel beside the list with its status, where it is used, its settings (as a form or as JSON, with changed fields marked), its dependencies and what it adds; ↑/↓ move through plugins and `?open=<package>&tab=<section>` links to it. The HTTP server gets a settings form. `Drawer` takes `modal: false` for a panel without a mask.
- Updated dependencies [4c4bf31]
- Updated dependencies [32dbb16]
- Updated dependencies [397c7ad]
- Updated dependencies [07eceea]
- Updated dependencies [92584e1]
- Updated dependencies [3568399]
- Updated dependencies [7cedd9d]
- Updated dependencies [8542803]
- Updated dependencies [03a081f]
- Updated dependencies [27e4fa1]
- Updated dependencies [29d99ef]
- Updated dependencies [019cff2]
- Updated dependencies [8df3b8a]
- Updated dependencies [87dd4b9]
- Updated dependencies [715ac61]
- Updated dependencies [52d0637]
- Updated dependencies [bcc846d]
- Updated dependencies [9a169a7]
- Updated dependencies [4a71906]
- Updated dependencies [181893c]
- Updated dependencies [1414491]
- Updated dependencies [00c94d7]
- Updated dependencies [8242167]
- Updated dependencies [dae6164]
- Updated dependencies [940a4a2]
- Updated dependencies [4f4661e]
- Updated dependencies [a1328a6]
- Updated dependencies [ad99545]
- Updated dependencies [071b9a9]
- Updated dependencies [1f8717d]
- Updated dependencies [8fdc43e]
- Updated dependencies [ddf5ece]
  - @mushinjs/plugin-adapter-discord@0.4.0
  - @mushinjs/plugin-adapter-kook@0.4.0
  - @mushinjs/plugin-adapter-qq@0.4.0
  - @mushinjs/plugin-bots@0.4.0
  - @mushinjs/plugin-adapter-telegram@0.4.0
  - @mushinjs/plugin-adapter-onebot@0.4.0
  - @mushinjs/plugin-console@0.4.0
  - @mushinjs/core@0.4.0
  - @mushinjs/plugin-flows@0.4.0
  - @mushinjs/bot-plugin-flows@0.4.0
  - @mushinjs/plugin-fairy@0.4.0
  - @mushinjs/plugin-terminal@0.4.0
  - @mushinjs/plugin-browser@0.4.0
  - @mushinjs/plugin-storage@0.4.0
  - @mushinjs/plugin-market@0.4.0
  - @mushinjs/bot-plugin-companion@0.4.0
  - @mushinjs/bot-plugin-echo@0.4.0
  - @mushinjs/bot-plugin-llm-chat@0.4.0
  - @mushinjs/plugin-demo@0.4.0
  - @mushinjs/plugin-knowledge@0.4.0
  - @mushinjs/plugin-permissions@0.4.0
  - @mushinjs/plugin-personas@0.4.0
  - @mushinjs/plugin-stats@0.4.0
  - @mushinjs/plugin-database@0.4.0
  - @mushinjs/plugin-mcp@0.4.0
  - @mushinjs/plugin-provider-anthropic@0.4.0
  - @mushinjs/plugin-provider-gemini@0.4.0
  - @mushinjs/plugin-provider-openai@0.4.0
  - @mushinjs/plugin-provider-typesafe@0.4.0
  - @mushinjs/plugin-providers@0.4.0

## 0.3.0

### Minor Changes

- 70a7af1: Mushin.js serves its actions over MCP at `/mcp`, for AI tools such as Claude Code. Requests need the admin token, and the tools follow the Agent's tool policy: tools turned off are not offered, and dangerous ones run only after the user approves them in the dashboard. A short list of tools is listed directly; `search_tools` and `call_tool` reach the rest. `mushin mcp` is a stdio bridge to it that reads the token from `.env`, and new apps (and `mushin upgrade`) get a `.mcp.json` that starts it.
- 51f6ffe: Four official skills for AI tools ship with the CLI: writing a plugin (starting with the questions to ask the user), building and testing flows, troubleshooting from logs and run records, and running the app (upgrades, backups, moving machines). New apps get them in `.claude/skills/`, `mushin upgrade` replaces them with the new version's, `mushin start` adds any that are missing, and `mushin skills` installs them on demand.

### Patch Changes

- 88a8c85: Plugin settings can be marked secret with `field(…, { secret: true })`. The plugin manager keeps their values in `.env` with a `${NAME}` reference in the config, for app plugins and bot plugins alike: keys saved from the dashboard move there right away, keys typed into `mushin.config.json` move on the next start, lists (and so the Agent and MCP tools) show them masked, and forms show a password input.
- Updated dependencies [5952012]
- Updated dependencies [8b89584]
- Updated dependencies [4015d84]
- Updated dependencies [afbb235]
- Updated dependencies [c31a9a8]
- Updated dependencies [8ef908a]
- Updated dependencies [70a7af1]
- Updated dependencies [51f6ffe]
- Updated dependencies [ccbd24d]
- Updated dependencies [efb9f23]
- Updated dependencies [e4f7ee8]
- Updated dependencies [88a8c85]
  - @mushinjs/plugin-agent@0.3.0
  - @mushinjs/plugin-providers@0.3.0
  - @mushinjs/plugin-provider-openai@0.3.0
  - @mushinjs/plugin-provider-gemini@0.3.0
  - @mushinjs/plugin-provider-anthropic@0.3.0
  - @mushinjs/plugin-bots@0.3.0
  - @mushinjs/plugin-console@0.3.0
  - @mushinjs/core@0.3.0
  - @mushinjs/plugin-knowledge@0.3.0
  - @mushinjs/bot-plugin-companion@0.3.0
  - @mushinjs/bot-plugin-llm-chat@0.3.0
  - @mushinjs/plugin-demo@0.3.0
  - @mushinjs/plugin-flows@0.3.0
  - @mushinjs/plugin-provider-typesafe@0.3.0
  - @mushinjs/plugin-stats@0.3.0
  - @mushinjs/bot-plugin-echo@0.3.0
  - @mushinjs/bot-plugin-flows@0.3.0
  - @mushinjs/plugin-adapter-onebot@0.3.0
  - @mushinjs/plugin-permissions@0.3.0
  - @mushinjs/plugin-personas@0.3.0
  - @mushinjs/plugin-database@0.3.0
  - @mushinjs/plugin-mcp@0.3.0
  - @mushinjs/plugin-storage@0.3.0
  - @mushinjs/plugin-terminal@0.3.0

## 0.2.0

### Minor Changes

- 7acde79: The instance folder has a new layout: `data/` holds `core/`, `bots/<id>/`, `agents/` and `plugins/<name>/` beside `mushin.db`, and bot logs move to `logs/`, which is safe to delete, as is `cache/`. Storage keys are unchanged, so plugins need no changes.
  
  `mushin start` moves an older instance to the new layout after copying its `data/` folder to `data/backups/`. `mushin migrate [--dry-run]` does the same without starting. Running it again changes nothing.
- 10df5af: Packages are published as compiled JavaScript with type declarations. `mushin start` from an npm install no longer loads tsx; it starts tsx only when the instance's `plugins/` folder holds a TypeScript plugin.
  
  The packages are published under the `@mushinjs` scope. An instance that saved `@mushin/...` package names in `mushin.config.json` or in its bots is read with the new names and saved back.
- 297dcae: `npm create mushin@next my-bot` (or `pnpm create mushin`) creates a Mushin.js app: a `package.json` with the Mushin.js packages, `AGENTS.md` for the AI you open in the folder, a `.gitignore` that keeps `.env`, `data/`, `cache/` and `logs/` out of git, and a `tsconfig.json` for local plugins. With pnpm it also writes the install-script settings pnpm needs.
  
  `mushin new plugin <name>` creates a TypeScript plugin in `plugins/<name>/` and turns it on. `mushin upgrade` updates the app's `@mushinjs` packages with its package manager (following `next` for a preview, `latest` otherwise, or `--tag`) and then moves the data to the new version's layout.
- a43ed0d: Secrets move to the instance's `.env` file. The admin token is `MUSHIN_ADMIN_TOKEN` there; provider keys, adapter secrets (such as the OneBot token) and MCP environment values and headers are written to `.env` when saved, and the records in `data/` hold `${NAME}` references. Plugin settings in `mushin.config.json` can use `${NAME}` too. A variable set in the environment overrides `.env`. Keys an older version kept in plain text move to `.env` on the next start.
  
  `resetAdminToken` and `readAdminToken` take the instance folder instead of the data folder.

### Patch Changes

- Updated dependencies [7acde79]
- Updated dependencies [5f8b920]
- Updated dependencies [a43ed0d]
  - @mushinjs/plugin-storage@0.2.0
  - @mushinjs/plugin-demo@0.2.0
  - @mushinjs/core@0.2.0
  - @mushinjs/plugin-console@0.2.0
  - @mushinjs/plugin-providers@0.2.0
  - @mushinjs/plugin-bots@0.2.0
  - @mushinjs/plugin-mcp@0.2.0
  - @mushinjs/bot-plugin-llm-chat@0.2.0
  - @mushinjs/plugin-agent@0.2.0
  - @mushinjs/plugin-flows@0.2.0
  - @mushinjs/plugin-knowledge@0.2.0
  - @mushinjs/plugin-permissions@0.2.0
  - @mushinjs/plugin-personas@0.2.0
  - @mushinjs/plugin-stats@0.2.0
  - @mushinjs/plugin-terminal@0.2.0
  - @mushinjs/bot-plugin-companion@0.2.0
  - @mushinjs/bot-plugin-echo@0.2.0
  - @mushinjs/bot-plugin-flows@0.2.0
  - @mushinjs/plugin-adapter-onebot@0.2.0
  - @mushinjs/plugin-database@0.2.0
  - @mushinjs/plugin-provider-anthropic@0.2.0
  - @mushinjs/plugin-provider-gemini@0.2.0
  - @mushinjs/plugin-provider-openai@0.2.0
  - @mushinjs/plugin-provider-typesafe@0.2.0
