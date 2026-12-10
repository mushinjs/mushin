# @mushinjs/plugin-console

## 0.4.0

### Minor Changes

- 03a081f: Plugins that answer in chats have a project switch and a switch on each bot. An app plugin's chat commands (`bots.defineCommand` without `bots`) answer only on the bots it is turned on for, from the bot's Plugins tab or `bots.plugins.enable`; bot plugins get a project switch on the Plugins page (`bots.plugins.setProject`). A bot's Runs tab now lists plugin runs beside flow runs: each message a plugin replied to, kept from the plugins after it, or failed on (`bots.runs`), with the log lines written meanwhile. The Plugins page shows how many commands, flow nodes, tools and adapters each running plugin adds, with the names on hover (`plugins.provides`).
- 29d99ef: New plugin `@mushinjs/plugin-browser` lets Fairy use Chrome, Edge or Chromium on this machine. `browser.open` returns the page as an outline in which each element has a ref. `browser.click`, `browser.type`, `browser.select` and `browser.press` act on those refs, and `browser.scroll`, `browser.back`, `browser.wait`, `browser.tabs`, `browser.tab`, `browser.screenshot`, `browser.evaluate` and `browser.close` cover the rest. The browser keeps its own profile so sign-ins stay. It runs without a window on servers. A setting makes clicks and typing ask first. The Fairy workspace has a **Browser** tab that shows the page after every step. There you can type an address, switch tabs, or click the picture to click the page. Fairy's tool rows show the address or the text typed.
- 52d0637: Fairy can work on the machine running Mushin.js when the Terminal plugin is on: `terminal.run` runs a command and returns its output, `terminal.start`, `terminal.output`, `terminal.write` and `terminal.stop` handle commands that keep running such as dev servers, and `files.list`, `files.read`, `files.search`, `files.write` and `files.edit` work on files in the app folder and any extra folders set in the plugin. The plugin's **Fairy runs commands** setting asks before every command by default, and can let commands that only look run without asking, run everything, or turn commands off; **Fairy reads and writes files** can be read only or off. `.env` files are never reachable, writes stay out of `data/`, `node_modules/` and `.git/`, and writes outside `plugins/` ask first. Actions can now decide per input whether Fairy asks first (`approval` in `ctx.actions.define`). In the Fairy workspace the panel has a **Terminal** tab with every command's live output and a box to run your own, and Fairy's tool rows show the command or file they work on.
- 181893c: The Agent is now Fairy. `@mushinjs/plugin-agent` is renamed `@mushinjs/plugin-fairy`; its service is `ctx.fairy`, its actions are `fairy.*` (`fairy__*` over MCP), its events are `fairy/event` and `fairy/changed`, and it stores its data under `data/fairy/`. Actions opt out with `fairy: false`, a call from Fairy has caller kind `fairy`, and its log tag is `fairy`. Nothing is migrated: conversations, skills and settings saved by the Agent are not carried over, and a config that lists `@mushinjs/plugin-agent` must list `@mushinjs/plugin-fairy` instead.
- 8242167: Fairy has a workspace at `/fairy`: conversations on the left, the chat in the middle and a panel on the right, with both sides hidden or resized by dragging. Conversations are filed into groups by the first thing they work on (a bot, a plugin, a flow, a provider), named after it, and a conversation that started a helper is filed under what the helper worked on. Groups can be renamed, created and deleted, and conversations moved between them, renamed or marked done, from the list or by dragging (`fairy.groups.*`, `fairy.sessions.update`). The panel shows the status of bots, app plugins, flow runs and running conversations, any dashboard page and web pages in tabs; Fairy opens tabs there with the new `ui.panel` client action, and `ui.navigate` opens pages there while the workspace is open. Drag a conversation onto the middle, or use the split button, to show two conversations side by side.
- 940a4a2: Log views fold repeated lines. One line repeating, or a block of up to five lines repeating back to back (a bot that cannot reach its OneBot server logs "connecting", "cannot reach" and "reconnecting in 30s" over and over), shows once with a ×N badge; lines count as the same when level, source and text match with the numbers left out. Folding happens after the filters, so Warnings turns such a cycle into one line. The badge's tooltip has the first and latest time and the texts that differed; clicking it opens the group in place. "Fold repeats" in the toolbar turns it off, and the browser remembers. Copying a folded row copies one line with the count and the first and latest time. The stored log and `bots.logs` / `logs.recent` stay as they were; the folding rules are in `@mushinjs/core/log-fold`.
  
  The Logs page has "Show debug logs". Debug lines of Mushin.js itself go only to the tabs that turned it on, and `logs.recent` takes `level` (`debug` adds them).
  
  A bot's log read from the daily files comes back in time order; lines written in the same millisecond could be out of order before.
- 071b9a9: A plugin market on the Plugins page (Plugins → Market). It reads the market index (https://mushinjs.github.io/market/index.json by default, with mirrors as a setting) or, when no index answers, npm's search for the `mushin-plugin` keyword, and shows each plugin as a card: group, official, picked, trusted publishing and built-in marks, weekly downloads, last update, and the newest version that runs on this Mushin.js (from `mushin.requires.mushin`); an incompatible one says what it needs. Installing lists the plugins that come along and, for third-party plugins, warns that the code runs with Mushin.js's rights and shows the publisher. An install that only adds packages goes in while Mushin.js runs and can turn the plugin on right away; one that would change installed packages restarts through the supervisor and rolls back when it fails. Third-party plugins can be uninstalled from their panel; built-in ones only turned off. The details panel shows a market package's README and versions, and each installed plugin's own log lines, which now carry the plugin that wrote them (`logs.recent` takes `plugin`, and the Logs page takes `?plugin=`). A setting allows only picked plugins; another switches the app's npm registry, such as to npmmirror. Updates and installs write exact versions to package.json. New actions: `market.list`, `market.package`, `market.settings`, `plugins.install`, `plugins.uninstall`; Fairy's helpers cannot install or uninstall.

### Patch Changes

- 7cedd9d: `create-mushin` asks which coding agents to write a guide for, as a list you tick with Space: `AGENTS.md` (Codex, Cursor, Amp, OpenCode and others), `CLAUDE.md`, `GEMINI.md`, `.github/copilot-instructions.md`, `.cursor/rules/mushin.mdc` and `.aiassistant/rules/mushin.md`. `--agents agents,claude` (or `none`) answers without asking; without a terminal it writes `AGENTS.md` and `CLAUDE.md`, and `CLAUDE.md` then only imports `AGENTS.md`.
  
  The guide is short. It says what Mushin.js is, where this app, its data and the Mushin.js packages are, its version and dashboard address, how plugins, actions, flows and the MCP server fit, and which skill to read for which job (writing a plugin, flows, troubleshooting, operations), with the path to each `SKILL.md`. The new `mushin agents` command writes it again. Mushin.js keeps it between `<!-- mushin:start -->` and `<!-- mushin:end -->` and leaves your own text around it alone. A start updates it after the folder moved, and `mushin upgrade` (through `mushin skills`) after the version changed; the `AGENTS.md` of an older app is replaced on upgrade.
- 1414491: Fairy no longer moves what you are looking at. A page Fairy wants to show you is a card in the chat with an Open button, unless you asked it to take you there; a spot it points at that is off screen gets a Show me button instead of scrolling the page; a question it asks waits in its conversation instead of popping the dock open. Settings → Features has "Let Fairy open pages by itself" for the old behavior. The chat follows new messages only while you are at its end; scrolled up, it stays put and a button says there is more below. In the workspace, tabs Fairy opens in the side panel (pages, the terminal, the browser) join it in the background with a dot, the panel stays as you left it, and a terminal or browser tab you closed stays closed until you open it again.
  
  You can see what Fairy is doing from any page: the Fairy button counts the conversations that are running or waiting for you, and resting the pointer on it lists them. A conversation you are not looking at tells you with a toast when it finishes, fails, or needs your approval or answer, and the toast opens it. The workspace's session list and the history mark conversations that wait for you.
  
  The session list from `fairy.sessions` has `waiting: 'confirm' | 'ask'` on a running conversation that waits for an approval or an answer, its helpers' included. `ui.navigate` and `ui.highlight` take `asked: true` when the user asked to be taken there.
  
  `@mushinjs/ui` adds `HoverCard`, a panel that opens while the pointer rests on its trigger, and toasts take an `action` button.
- a1328a6: The OneBot adapter, the dashboard, Fairy and the docs talk about OneBot 11 instead of NapCat alone: any implementation works, and NapCat, Lagrange and LLOneBot are named as examples. The adapter is shown as "OneBot v11", its address field is "OneBot address", connection logs and errors say "OneBot client" (reverse) or "OneBot server" (forward and http), and the non-standard APIs in the "Call OneBot API" node are marked "(extension)".
- Updated dependencies [4c4bf31]
- Updated dependencies [32dbb16]
- Updated dependencies [07eceea]
- Updated dependencies [92584e1]
- Updated dependencies [3568399]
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
- Updated dependencies [e9edcd6]
- Updated dependencies [4a71906]
- Updated dependencies [181893c]
- Updated dependencies [1414491]
- Updated dependencies [00c94d7]
- Updated dependencies [8fdc43e]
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
  - @mushinjs/dashboard@0.4.0
  - @mushinjs/plugin-bots@0.4.0
  - @mushinjs/core@0.4.0
  - @mushinjs/plugin-flows@0.4.0
  - @mushinjs/plugin-fairy@0.4.0
  - @mushinjs/plugin-storage@0.4.0
  - @mushinjs/plugin-stats@0.4.0
  - @mushinjs/plugin-providers@0.4.0

## 0.3.0

### Minor Changes

- 70a7af1: Mushin.js serves its actions over MCP at `/mcp`, for AI tools such as Claude Code. Requests need the admin token, and the tools follow the Agent's tool policy: tools turned off are not offered, and dangerous ones run only after the user approves them in the dashboard. A short list of tools is listed directly; `search_tools` and `call_tool` reach the rest. `mushin mcp` is a stdio bridge to it that reads the token from `.env`, and new apps (and `mushin upgrade`) get a `.mcp.json` that starts it.

### Patch Changes

- 51f6ffe: Four official skills for AI tools ship with the CLI: writing a plugin (starting with the questions to ask the user), building and testing flows, troubleshooting from logs and run records, and running the app (upgrades, backups, moving machines). New apps get them in `.claude/skills/`, `mushin upgrade` replaces them with the new version's, `mushin start` adds any that are missing, and `mushin skills` installs them on demand.
- Updated dependencies [5952012]
- Updated dependencies [8b89584]
- Updated dependencies [4015d84]
- Updated dependencies [afbb235]
- Updated dependencies [c31a9a8]
- Updated dependencies [8ef908a]
- Updated dependencies [70a7af1]
- Updated dependencies [e4f7ee8]
- Updated dependencies [88a8c85]
  - @mushinjs/plugin-agent@0.3.0
  - @mushinjs/plugin-providers@0.3.0
  - @mushinjs/dashboard@0.3.0
  - @mushinjs/plugin-bots@0.3.0
  - @mushinjs/core@0.3.0
  - @mushinjs/plugin-flows@0.3.0
  - @mushinjs/plugin-stats@0.3.0
  - @mushinjs/plugin-storage@0.3.0

## 0.2.0

### Minor Changes

- a43ed0d: Secrets move to the instance's `.env` file. The admin token is `MUSHIN_ADMIN_TOKEN` there; provider keys, adapter secrets (such as the OneBot token) and MCP environment values and headers are written to `.env` when saved, and the records in `data/` hold `${NAME}` references. Plugin settings in `mushin.config.json` can use `${NAME}` too. A variable set in the environment overrides `.env`. Keys an older version kept in plain text move to `.env` on the next start.
  
  `resetAdminToken` and `readAdminToken` take the instance folder instead of the data folder.

### Patch Changes

- Updated dependencies [7acde79]
- Updated dependencies [a43ed0d]
  - @mushinjs/plugin-storage@0.2.0
  - @mushinjs/core@0.2.0
  - @mushinjs/plugin-providers@0.2.0
  - @mushinjs/plugin-bots@0.2.0
  - @mushinjs/plugin-agent@0.2.0
  - @mushinjs/plugin-flows@0.2.0
  - @mushinjs/plugin-stats@0.2.0
  - @mushinjs/dashboard@0.2.0
