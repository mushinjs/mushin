# Mushin.js 無心

An AI-native chatbot framework where everything is a plugin. Describe what you want, in plain words, and the built-in Fairy sets it up: providers, bots, plugins and pages in the dashboard.

Mushin.js is built on [Cordis](https://github.com/cordiverse/cordis). The MVP ships a [OneBot 11](https://github.com/botuniverse/onebot-11) adapter, so bots run on QQ through any OneBot 11 implementation.

## What is in the MVP

| Area | What you get |
| --- | --- |
| Plugin architecture | Every feature is a Cordis plugin. App plugins extend Mushin.js; bot plugins run per bot, each bot in its own isolated context. |
| Fairy | A chat dock on every page. It operates the instance through the same actions the dashboard uses, asks before dangerous ones, and can open pages and point at controls. It knows which page you are on and suggests what to do there; type `/` for commands (its own and every bot's) and `$` for skills. Replies render Markdown, code, cards, checklists and Mermaid diagrams. Bigger jobs go to helpers: **debug** finds out why something fails from logs, plugin status and flow runs and changes nothing, **setup** installs and connects plugins, bots, providers and MCP servers, and **builder** builds flows. Each works in a conversation of its own with its own tools, shows its progress under Fairy's reply, and reports back; Fairy then decides the next step, such as handing a fix to another helper and asking debug to check again. Plugins add helpers with `ctx.fairy.defineRole()`. The **workspace** (`/fairy`) puts conversations on the left, filed into groups by the bot, plugin or flow they work on, the chat in the middle, and a panel on the right where you or Fairy open bot and plugin status, flow runs, dashboard pages and web pages. Both sides hide and resize, and two conversations can sit side by side. |
| Settings | Appearance (theme, language), features (Fairy panel on start, which pages the sidebar shows), the Fairy settings and an about page. The Fairy settings hold per-page hints and suggestions, skills (write your own or import a `SKILL.md`), MCP servers whose tools Fairy can use, a policy per tool (auto, ask first, off), the model and a daily token budget. |
| Providers | OpenAI-compatible endpoints (OpenAI, DeepSeek, Moonshot, Qwen, SiliconFlow, OpenRouter, Zhipu GLM, Volcengine Ark, Baidu Qianfan, Tencent Hunyuan, MiniMax, StepFun, xAI, Groq, Mistral, Gemini, Together, Ollama, LM Studio, vLLM), Azure OpenAI, Anthropic (plus the Anthropic-compatible endpoints of DeepSeek, Kimi, Zhipu and MiniMax), native Google Gemini, and TypeSafe Jev decision models through `providers.decide`. Keys are kept in `.env`, never in the config or `data/`. |
| Overview | The start page: bots online, today's messages and model tokens, flows with errors, commands, providers and plugins; a message chart for 24 hours or 7 days per bot; the busiest chats, users, commands, flows and models; live CPU, memory and event loop delay; versions, uptime and data directory size. |
| Bots | Create, start, stop and configure bots; enable bot plugins per bot; each bot's commands and `/help`. |
| OneBot adapter | OneBot v11 over WebSocket, in forward mode (Mushin dials the OneBot implementation) or reverse mode (the implementation dials Mushin), or over HTTP (API calls plus signed event reports). |
| Platform adapters | QQ official bots (WebSocket gateway or signed webhook), Discord (gateway), Telegram (long polling or webhook) and KOOK (WebSocket or webhook), each a plugin of its own. |
| Conversation flows | A visual editor for bot behavior: wire triggers, conditions, variables, LLM calls and replies into a graph, test it with a made-up message, and watch live runs light up the path. The Agent can build flows too. |
| Live conversation view | Messages appear as they arrive. Hover a message to see its type, supported platforms and what generated it (an LLM with provider and model, a plugin, or a flow). |
| Dashboard | Vue 3 + Reka UI + UnoCSS, English and Simplified Chinese, light and dark themes, works on phones. |

The plugin marketplace is designed but not built yet; see [docs/architecture.md](docs/architecture.md).

## Moving from 1.x to 0.4

Mushin.js 0.4.0 continues from the 1.1.0 codebase. The project is back on 0.x while the plugin API evolves. Minor releases may break compatibility. Official plugins keep their own version numbers.

New apps follow the npm `latest` tag. Existing 1.x releases remain available. To stay on 1.x, keep your version ranges and lockfile and avoid `mushin upgrade`, which explicitly installs `latest`.

To switch, stop the app and back up its directory, including `.env`, `data/`, configuration and lockfile. Check that third-party and local plugins support 0.4, including their `mushin.requires.mushin` and `@mushinjs/core` peer ranges. Then run `npm run upgrade` or `pnpm run upgrade` to move the CLI, core and installed official plugins together. Run `npm run typecheck` and start the app to verify your plugins before resuming traffic.

## Quick start

You need Node.js 22.13 or later. Create an app and start it:

```sh
npm create mushin@latest my-bot     # or: pnpm create mushin@latest my-bot
cd my-bot
npm start
```

Every start prints a sign-in link and the admin token:

```
  Mushin.js dashboard: http://127.0.0.1:5160
  Sign in:     http://127.0.0.1:5160/login#token=qUdh_kYfFr08_...
  Admin token: qUdh_kYfFr08_...
  New token:   mushin token reset
```

Open the sign-in link, then follow **Quick setup** to connect an LLM provider. After that, ask Fairy, for example: *"Connect a OneBot 11 QQ bot at ws://127.0.0.1:3001 and turn on LLM chat."*

- The token is kept in `.env` as `MUSHIN_ADMIN_TOKEN`, so it stays the same across restarts.
- To replace it, run `npx mushin token reset`. A running Mushin.js accepts the new token at once and the old one stops working.
- Prefer a fixed token? Set `MUSHIN_ADMIN_TOKEN` in the environment before starting; it overrides `.env`.
- The server listens on `127.0.0.1:5160`. Change host and port in `mushin.config.json` (the `server` entry).
- `npm run upgrade` updates Mushin.js (stop it first). `npx mushin new plugin <name>` creates a TypeScript plugin in `plugins/<name>/`, turned on and ready to edit; `npm run typecheck` checks it.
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
  data/                everything worth keeping: back up this folder
    mushin.db          the database
    core/              bots, providers, permissions
    bots/<id>/         one bot's message log
    fairy/            Fairy sessions, skills and settings
    plugins/<name>/    each plugin's own files
    backups/           copies Mushin.js makes before changing the folder
  logs/                bot logs, safe to delete
  cache/               safe to delete
```

Secrets stay out of `mushin.config.json` and `data/`: a key you enter in the dashboard or through Fairy is written to `.env`, and the record holds a reference such as `${DEEPSEEK_API_KEY}`. You can write such a reference yourself, in a provider form or in any plugin setting in `mushin.config.json`. A plugin setting marked secret (`field(…, { secret: true })`) is moved to `.env` the same way when you save it, or on the next start if you typed the key into `mushin.config.json`, and lists show it masked. A variable set in the environment overrides `.env`. Keep `.env` out of git and out of anything you share.

An instance from an older version is moved to this layout when it starts, after a copy of its `data/` folder goes to `data/backups/`, and the keys it kept in plain text move to `.env`. That copy still holds the old keys, so delete it once the instance runs. To see the moves first, run `npx mushin migrate --dry-run`; `mushin migrate` makes them without starting.

### Managing it from your AI tool

**Work offline.** Any agent with access to the app folder can read `skills/<name>/SKILL.md`. Start with `mushin-plugin-dev` for plugins or `mushin-flows` for flows. Neither pairing nor an agent-specific file is required.

- Run `npx mushin new plugin weather --no-enable` to create source files without enabling the plugin. Check them with `npm run typecheck`. Omitting `--no-enable` enables it.
- Draft a flow locally with `"enabled": false` and `"bots": []`. Save it through the dashboard or the authorized flow actions when ready. Leave the instance's data files alone.
- Add your own guide in `skills/my-bot-rules/SKILL.md`. Startup fills in missing official guides. Both `npx mushin skills` and `npm run upgrade` refresh unmodified copies, report conflicts and keep local edits. Old client-specific folders are left in place. Optional agent guides point to this same directory.

If you used `create-mushin --no-install`, install the dependencies and run `npx mushin skills` to get the guides before starting the app. Run `npx mushin agents` to choose optional client files. Mushin.js updates the section between `<!-- mushin:start -->` and `<!-- mushin:end -->` and preserves your text around it.

**Pair a local MCP client** to share selected guides or check live status without a Fairy model. Run the client on the same computer as Mushin.js.

1. In **Settings → External agents**, copy the connection prompt into your client. Manual configuration is available if needed. Use a separate configuration for each client.
2. Have the client call `mushin_connect`. Open its link or enter its code within five minutes. Check the client, instance and code, select guides and/or bots, then authorize once. Only unchanged official guides are preselected. Bot access covers status and summaries of flows assigned exclusively to selected bots. You can also allow requests to start or stop them.
3. Use `skills__list` and `skills__get` to read a guide and disconnect, or `bots__list` for live status. If tools are missing, call `mushin_connect` to check the grant, refresh the client's tool list and check its local filters.

The paired bridge stores the credential under `~/.mushin/mcp`. It contacts the instance on demand after pairing. You can close the dashboard and reuse the same configuration across restarts. Revoke access in **External agents**. Existing grants gain no new permissions automatically. To add guides to an old grant, revoke it and pair again.

**Administrator access** remains available through the app folder's `.mcp.json`. It starts `mushin mcp` with the admin token from `.env` and can expose additional actions, including reading logs and editing flows. Pairing a device does not limit an existing administrator connection. Disable that connection in the client if you only want the selected bots to be accessible. For direct Streamable HTTP access as an administrator, use `http://127.0.0.1:5160/mcp` with the header `Authorization: Bearer <admin token>`.

**Approval.** Mushin.js respects tools marked **Off**. Ordinary authorized queries and inactive drafts need no further dashboard approval. Sending real messages, starting or stopping bots, publishing or editing live flows, loading code, deleting data and changing permissions each require confirmation in an open dashboard. Even a disabled flow may load a plugin when first assigned to a bot. Expand the approval to check the target and redacted parameters. Your MCP client can ask for its own confirmation separately.

Use listed tools directly. Find others with `search_tools` and run them with `call_tool`. The **Console** plugin controls which administrator tools are listed directly and can turn the MCP server off. Bot, flow, skill and plugin lists accept `query`, `limit` and `offset`. Continue a page using its `nextOffset` until it is null. `plugins__list` also accepts `status` and `summary: true`.

A successful write only confirms the call. Read the result back to check what was saved, then test runtime behavior separately. If interrupted, check the current state before retrying.

### Try it without QQ or an API key

```sh
pnpm build
pnpm demo
```

This starts an instance wired to a mock OneBot 11 server and a mock LLM, with a provider, two bots, some chat traffic and a Fairy conversation already in place. Sign in with the token `demo`.

To try things inside your own instance instead, enable **Demo** (`@mushinjs/plugin-demo`) on the **Plugins** page. It adds a *Demo (offline)* provider type that answers without an API key, a *Demo sandbox* bot adapter that is always online, and a sandbox bot to try flows on. Nothing is created until you tick it in the plugin's settings:

- **Create the demo provider**: a provider of the offline type.
- **Create the demo bot**: a sandbox bot. In its live conversation view you play the test user: what you send is received by the bot as the test user's message (start with `@` to mention the bot). Fairy can do the same with the `demo.say` action.
- **Sample flows**: command reply (`/ping`, `/echo`), keyword trigger, condition branch (`/score 85`), cooldown and counter (`/checkin`), wait for a reply with a timeout (`/quiz`), LLM reply (`/ai`) and intent classification (`/客服`). They run on the demo bot when it exists, and the bot's built-in `/help` lists their commands.

Unticking an item deletes it, and disabling the plugin deletes everything it created. The sample flows are marked as the plugin's on the flows page, cannot be deleted there, and link to the plugin. Edit a sample flow freely, but untick it before you disable the plugin if you want to keep a copy.

## Connecting a OneBot 11 bot

The OneBot adapter speaks the [OneBot 11](https://github.com/botuniverse/onebot-11) protocol, so it works with any implementation of it, such as [NapCat](https://napneko.github.io/), [Lagrange.OneBot](https://lagrangedev.github.io/Lagrange.Doc/) or [LLOneBot](https://llonebot.com/). Whichever you use, set its message format to `array` (called `messagePostFormat` in some implementations) and use the same access token on both sides.

**Forward mode (Mushin connects to the implementation).** In your implementation add a forward WebSocket server, for example on port 3001. Create the bot with mode `forward` and URL `ws://127.0.0.1:3001`.

**Reverse mode (the implementation connects to Mushin).** Create the bot with mode `reverse`. The bot's Connection tab shows the address to use, `ws://<mushin-host>:5160/onebot/<bot id>`. In your implementation add a reverse WebSocket client pointing at it, as a universal client so events and API calls share one connection.

**HTTP mode.** Create the bot with mode `http` and the URL of your implementation's HTTP server, such as `http://127.0.0.1:3000`; Mushin calls the OneBot API there. In the implementation also add an HTTP event report (HTTP POST) to `http://<mushin-host>:5160/onebot/<bot id>` (shown on the Connection tab). If it signs reports with a `secret`, set the same **Report secret** on the bot; events whose `X-Signature` does not match are refused. The bot counts as online once the implementation answers `get_login_info`, retrying every 30 seconds.

The bots list shows each bot's connection mode and address, with a switch to start or stop it. A bot's **Flow overview** tab lists, in order, everything a message passes on that bot: the flow triggers by priority, the built-in commands and the bot plugins. Type a message there and pick who sends it (group member, admin, owner, the bot's admin, or a private chat) to see which triggers it starts, the path each run takes, what it replies and which plugins never see it, all in test mode; LLM nodes answer with a placeholder unless you allow real calls. Fairy can do the same with `flows.route`.

If Mushin.js and the OneBot implementation run on different machines, bind Mushin.js to a reachable address (`host` in the server entry) and keep the admin token private.

## Connecting other platforms

Each platform has its own adapter plugin, loaded by default. Pick it as the bot's adapter when you add a bot; the form shows only the fields the chosen connection mode uses, and a short guide for the platform.

**QQ official bot** (`qq`). The quickest way is **Scan to create** in the add-bot form: scan the code with mobile QQ and confirm, and QQ creates a bot under your account while Mushin fills in its AppID and AppSecret. Otherwise create a bot on the [QQ Open Platform](https://q.qq.com) and copy its AppID and AppSecret. Either way, add Mushin's public IP to the platform's IP allowlist. In `websocket` mode Mushin connects to QQ's gateway; in `webhook` mode QQ posts Ed25519-signed events to `https://<your domain>/qq/<bot id>` (behind an HTTPS reverse proxy), and Mushin answers the callback check itself. Group chats and C2C chats use openids; guild channels and guild DMs use numeric ids. Group bots only see messages that @-mention them and mostly answer within five minutes of a message, so replies name the message they answer.

**Discord** (`discord`). Create an application in the [Developer Portal](https://discord.com/developers/applications), reset the bot token and paste it, turn on the Message Content intent (and Server Members for member events), and invite the bot with the `bot` scope. Guild channels are group chats; a private chat's id is the person's user id, and Mushin opens the DM channel itself.

**Telegram** (`telegram`). Create a bot with [@BotFather](https://t.me/BotFather) and paste its token. `polling` mode needs no public address; `webhook` mode registers `<public address>/telegram/<bot id>` with Telegram and checks a secret token derived from the bot token. Set **API address** to a self-hosted Bot API server or a reverse proxy when api.telegram.org cannot be reached. Turn privacy mode off with `/setprivacy` to see every group message.

**KOOK** (`kook`). Create a bot in the [KOOK developer center](https://developer.kookapp.cn) and paste its token. In `websocket` mode Mushin connects and resumes after drops; in `webhook` mode set the bot's Callback URL to `http(s)://<your address>/kook/<bot id>` and copy its Verify Token (and Encrypt Key, when encryption is on).

Once a Telegram or Discord bot is online, its **Connection** page shows a link and a QR code that add it to a chat: Telegram opens (the desktop app when installed) to pick a group, and Discord asks which server to authorize the bot on.

Platform API calls from flows and the Agent go through the bot's `call`: Telegram takes Bot API method names (`getChat`), and most other platforms take `"METHOD /path"` (`GET /users/@me`).

When a bot misbehaves, open its **Logs** tab. It lists what happened inside that bot only: every connection attempt (address, the OneBot self id, client role, and why a token was rejected), logins, status changes, and plugin warnings. The same lines are saved in `instance/logs/bots/<bot id>/` and the Agent can read them.

## Keeping LLM chat in check

Turning on the LLM chat bot plugin makes a flow on the bot, **大模型对话 · <bot name>**, and the limits are nodes in it. Open the flow from the bot's **Plugins** tab to change them, add your own conditions (only users who checked in, a persona for one group), or ask Fairy. The flow belongs to the plugin: turning the plugin off on the bot removes it. Bots set up with the plugin's old settings get a flow made from them.

| Node | Default | Effect |
| --- | --- | --- |
| On message | @ me or private, skips commands | **Which messages**, **Only these groups** and **Ignore users** decide who gets answers |
| Cooldown | 3 s per chat | Least time between two replies in one chat |
| Rate limit | 5 per 60 s per user | Goes on `limited` past the limit; the `first` output sends a notice only once |
| Daily quota | 300 a day | Runs (and, optionally, tokens of the LLM replies after it) per day; resets at local midnight and survives restarts |
| Ask the LLM | 10 rounds of the chat, 1000 characters | Sends recent messages of the chat as context and cuts long messages; goes on `error` when the model fails or times out |

The flow sits below other flows (priority −100), so commands and keyword flows answer first; give their triggers **Intercept: All flows** to keep LLM chat from answering the same message. Each run's trace in the flow's **Logs** bar shows why a message got no reply.

## Conversation flows

Open **Flows** in the dashboard (cards or a compact list, grouped by bot by default with the most recently edited flows on top, or by trigger, adapter or when they were last edited; filters for trigger, adapter, bot and status sit in one panel, and the choices stay in the address bar) and create a flow from a template, or ask Fairy ("when someone says hello, greet them and count visitors"). A flow is a graph of nodes:

- **Connections** only say what runs next. Branching nodes have one output per outcome, listed on the right edge of the node, such as `true`/`false` or one per intent label.
- **Values** move by reference, as in Dify: a node's input, or any text in its settings, can read `{{<node id>.<output>}}` from a node that ran earlier (for example `{{n1.rest}}` or `{{llm.reply}}`), `{{sys.text}}` / `{{sys.user}}` for the incoming message, and `{{chat.<name>}}`, `{{user.<name>}}`, `{{flow.<name>}}` for stored variables. Press **(x)** next to an input to pick one. Flows saved with the older data connections are converted on load.

| Category | Nodes |
| --- | --- |
| Triggers | On message (any, mentions, private, group; only some groups, ignore users, skip commands), Keyword, Command, Pattern (regular expression), On schedule (daily, every N minutes, cron) |
| Event triggers (OneBot) | Member joined, Member left, Poke, Message recalled (with the recalled text), Mute changed, Admin changed, File uploaded, New friend, Friend request, Group request / invitation, Group info changed (card, name, title, essence, reactions), Group honor / lucky king, Any OneBot event |
| Logic | If, Compare (branches on true / false), Random chance, Cooldown, Rate limit, Daily quota, Wait, Wait for reply, Stop runs |
| Data | Text (with `{a}` `{b}` `{c}` `{user}` `{message}`), Message info, Get variable, Set variable, Add to number |
| Database | Find rows, Count rows, Add row, Update rows, Delete rows (flow tables; needs the Database plugin) |
| Permissions (Permissions plugin) | Permission check, Manage chat member, Chat member |
| AI | Ask the LLM (speaks as the persona, with chat history; `error` exit), Classify intent (one branch per label), Use a persona (Personas plugin) |
| Actions | Reply, Send to chat |
| Terminal (Terminal plugin) | Run command (on this machine), Run over SSH |
| Group management (OneBot) | Mute, Mute everyone, Remove member, Set admin, Set member card, Set special title, Rename group, Post announcement, Essence message, Group check-in, Leave group |
| Platform API (OneBot) | Recall message, Get message, Send forward message, Poke, React with emoji, Like profile, Handle request, Member info, User info, Group info, Sender role, Call OneBot API (any OneBot 11 action or extension) |

OneBot nodes call the OneBot implementation through the bot running the flow and continue on `ok` or `failed`, with the error as an output, so a missing permission does not stop the run. **Wait for reply** holds the run until the next message in the chat (up to an hour; waiting does not count toward the 60-second run limit), and the awaited message does not start other flows. Event and schedule runs reply in the chat the event happened in, or the one set on the schedule trigger.

Pick the flow's adapter at the top of the editor (it is chosen for you when only one is installed); nodes made for another adapter, such as the OneBot ones on a Discord flow, are greyed out in the node list, and hovering one says why. Right-click the canvas, a node, a selection or a connection for more: add a node where you clicked, copy and paste (Ctrl+C / Ctrl+V, also between flows), duplicate (Ctrl+D), group selected nodes into a dashed frame that moves and copies as one (Ctrl+G; Ctrl+Shift+G ungroups), or insert a node into a connection. **Skip** a node from the same menu, or with the button next to the delete button in its settings, to keep it on the canvas without running it: a skipped trigger never fires, and a skipped step passes straight on to its first exit. The canvas draws that bypass from the steps before a skipped step to the ones after it, and the skipped step's own connections are dashed. Nodes that only a skipped trigger leads to are shown as skipped too, since they never run. Click a connection to select it and press Delete, or drag either end to another handle, or onto empty canvas to remove it. The canvas stops a little beyond the nodes, and the minimap always shows that whole area with the visible part highlighted. A group can be collapsed into one box with the button on its frame, and double-clicking the box expands it again. Dropping a connection on empty canvas lists the nodes that can connect there. Then pick the bots that run the flow; Mushin.js turns on the flows bot plugin for them. After a trigger runs, the message goes on to later triggers and to the bot's other plugins, such as LLM chat, unless the trigger's **Intercept here** setting says otherwise: **In this flow** stops later triggers of the same flow, **All flows** stops later triggers of every flow on the bot, and **Everywhere** also keeps the built-in `/help` and the bot plugins from seeing it. Flows saved before this setting existed keep their old behavior: a trigger without "let other plugins answer too" intercepts everywhere. The **Logs** bar under the canvas sends a made-up message, event or schedule tick through the saved flow without sending anything to a chat or calling the platform (AI nodes do call the LLM; the platform calls the run would make are listed) and lists every step with its input and output, as a table or JSON. **Execute step** on a node, or ▶ on its card, runs the same test but stops after that node. Recent live runs appear there too; pick one to highlight its path on the canvas. While a run is going, the edge into the running node is a moving dashed line, and edges turn green or red as each node succeeds or fails.

When one message starts several triggers on a bot, across all of its flows, they run highest **priority** first (ties: older flow first), and a trigger that intercepts stops the ones after it as far as it reaches. A trigger's settings list the triggers that compete with it on each bot, with buttons to run it earlier or later. A trigger that an earlier one always keeps the message from is marked **Never runs** on the canvas, with the trigger in its way, and so are the steps only it leads to.

### Watching runs

Each bot card, and the top of the bot's page, says what the bot is doing: **Idle**, **Replying to** someone (a run a message started), or **Running** a flow at a node (a run a schedule or event started, or one busy with a long node such as a command), with how many more runs are going on. The bot's **Runs** tab lists its runs, newest first and updated live: green while running or waiting for a reply, orange while queued, red when a run failed or was stopped, grey when it finished. Filter by flow or state, and stop a run that is going on. Finished runs are kept for 7 days in the database (`flows_run`), or the latest 200 in memory without it; test runs are not listed.

Opening a run shows it in the flow editor: its path on the canvas, its steps in the Logs bar, and a bar on top to stop it, all following the run while it goes on. Hovering a node a moment shows what it took in and gave out in the run the Logs bar shows, there and for test runs. The **Stop runs** node stops the runs of this flow, of every flow, or of a flow you pick on the bot (by default only in the same chat), for a command such as `/停止`.

A run may work for 60 seconds; waiting for a reply, waiting in a queue and **long** nodes do not count. A node can also name a **resource**: one run at a time holds it, from that node until the run ends, and other runs queue in order. The Terminal plugin's nodes are long and have a **Resource** field, so `/刷圣遗物` and `/每日任务` that both drive the same game client with resource `bettergi` take turns instead of fighting over it. At most 20 runs wait for one resource, for up to 6 hours.

To debug a flow, set **breakpoints** on its nodes (F9, or the node's right-click menu; click the red dot to remove one). A test run from the Logs bar then pauses before each, with the run so far on the canvas and in the logs and the paused node's inputs on hover; **Continue** (F8), **Step** (F10) or **Stop** it. Breakpoints are kept in the browser and never pause real runs.

Fairy sees the same with `flows.activity`, `flows.history` and `flows.run`, and can stop a run with `flows.stop` once you confirm.

### Test cases

The **Tests** tab next to **Logs** keeps test cases for the flow. A case is a message (or an event, or a schedule tick) with the sender's role and chat, later messages that answer **Wait for reply**, variables to start from, answers for LLM nodes, and assertions: a reply equals, contains or matches a value; no reply; a trigger starts or not; the run passes a node or never reaches it; a node takes a branch; a variable ends with a value; a platform call is made or not; no node fails; or an LLM judges the replies against a sentence such as "politely refuses".

**Generate** tries messages made from the flow (keywords and commands, the values its comparisons use and their neighbors, the roles its permission checks care about, every label of a classify node, a reply and no reply for each wait), keeps one case per distinct path, and records what each did as its assertions; pick the ones to keep. Cases run like a test from the Logs bar, so nothing is sent, and each case has variables of its own. LLM nodes give the case's answers (a fixed placeholder when there are none) unless the case asks for the real model. Turn on **Run after each save** to rerun every case whenever the flow is saved, and **Mark nodes no case reaches** to see what the cases miss on the canvas. **Show run** opens a case's last run in the logs.

`mushin test` (or `pnpm test:flows` in this repository) runs every flow's cases without connecting any bot or opening a port, prints each result, and exits with 1 when a case fails, so it fits CI; `--flow <id or name>` runs one flow and `--json` prints the results as JSON.

### Flow tables

For data that outgrows variables, such as check-ins, points or an inventory, create a **flow table** on the **Database** page (**New flow table**): a name and typed fields (text, number, whole number, yes / no, JSON), in any script, e.g. `签到` with `用户` and `积分`. Every table also has `id`, `createdAt` and `updatedAt`, and is stored as `flow_<name>`, so the Database page shows its rows. Fields can be added later, but not retyped.

The database nodes work on these tables. Their conditions and values are lists edited in the node's settings, and take references such as `{{sys.userId}}`:

- **Find rows** continues on `found` or `none`, and outputs the first row's `id`, the fields listed under **Outputs** (e.g. `{{find.积分}}`), `count` and all `rows`.
- **Count rows** outputs how many rows match.
- **Add row** outputs the new row's `id`.
- **Update rows** sets fields or adds to number fields on the matching rows, continuing on `updated` or `none`; **Add when missing** adds a row from the "equals" conditions and the values instead.
- **Delete rows** removes the matching rows.

Update and delete need at least one condition. Test runs (the Logs bar and test cases) read the tables but never write: the writes they would make are listed with the platform calls, and test cases can assert them. Without the Database plugin, the nodes are greyed out and flows using them show an error. Fairy manages tables with `flows.tables.list`, `flows.tables.define` and `flows.tables.drop`.

### Permissions

The **Permissions** tab of each bot lists its masters and admins; everyone else is a user. Commands can require admin or master, and the **Permission check** node continues on `allow` or `deny` (it sends nothing itself, so put a reply with `{{check.reason}}` after `deny` if you want one). Besides bot roles it can allow group owners and group admins, when the adapter reports them. It also keeps allow and block lists of users and of groups, picked from the people and groups the bots have seen or typed as ids: a block list always turns someone away, and a non-empty allow list lets only the people (or groups) on it through to the role check. The test settings in the Logs bar offer quick choices made from the flow's checks and commands, such as "as a user on the allow list" or "as an ordinary member".

With the Database plugin, each chat also keeps its own members and rules, edited under **Per chat** on the same tab:

- Members have a chat role (member or **chat admin**), tags such as `VIP`, a note, and can be blocked.
- Rules name a feature (a command name without its prefix, the feature name set on a permission check, or `*` for everything) and either turn it off in that chat or keep it for members with one of some tags.

Set a permission check's **Check** to **Chat rules** to look only at the chat (blocked users and rules for the feature), or **Both** to look at the chat first and then at **Allowed**, which can now include **Chat admin**. Masters pass every chat rule. The **Manage chat member** node blocks, unblocks, tags or names chat admins from a flow, and **Chat member** reads someone's chat role, tags and block. Turn on **Chat commands** to let people manage members in a group: `/拉黑 @someone`, `/解除拉黑`, `/加标签 @someone VIP` and `/去标签` for bot admins and chat admins, `/设为管理` and `/取消管理` for bot admins only. Rules change only on this tab or through Fairy (`permissions.rules.*`), never from a chat.

### Terminal commands

Enable **Terminal** on the Plugins page to get two nodes: **Run command** runs a command on the machine running Mushin.js (PowerShell on Windows and `sh` elsewhere, or pick bash, pwsh or cmd), and **Run over SSH** signs in to a server and runs it there. Both pass `stdin` in, put `stdout`, `stderr`, `code` and `error` out, and continue on `ok` when the command exits with 0, else on `failed`. Each node has a timeout (30 s by default, up to a day, stopping the command and everything it started), which replaces the run's 60-second limit while the command runs, and output is cut at the plugin's limit (64 KB per stream). Give nodes that drive the same program the same **Resource** name to make their runs take turns (see [Watching runs](#watching-runs)).

Because a command can do anything your account can:

- A reference in the command, such as `ping -c 3 {{n1.rest}}`, is inserted as one quoted argument, so a chat message cannot end the argument and add commands of its own. cmd cannot quote `"`, `%`, `!` or line breaks safely, so values containing them stop the run; prefer PowerShell on Windows.
- Only people can add terminal nodes or change their command, in the flow editor. Fairy cannot add them or change their settings, though it can still edit the rest of a flow that has them.
- Test runs from the **Logs** bar or Fairy show the command they would run instead of running it, unless you turn on **Run commands in test runs** in the plugin settings. **Allow local commands** turns the local node off while keeping SSH.

SSH servers are listed in the plugin settings: a name the nodes pick, address, port, user and the remote shell (posix, or powershell / cmd for Windows servers). Passwords are never stored: point **Private key file** at a key such as `~/.ssh/id_ed25519` (its passphrase, and any password, are read from environment variables you name), or use the running ssh-agent. Paste the server's fingerprint (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server) to pin it; left empty, the key seen on the first connection is remembered and a different key is refused later. Fairy can list the servers (`terminal.hosts.list`) and test a sign-in (`terminal.hosts.check`).

### Fairy on this machine

With **Terminal** enabled, Fairy can also work on the machine running Mushin.js: run a command and read its output (`terminal.run`), start one that keeps running such as a dev server and follow it (`terminal.start`, `terminal.output`, `terminal.write`, `terminal.stop`), and list, read, search, write and edit files (`files.*`). Commands run in the app folder, as the user running Mushin.js. Two settings of the plugin decide how far it goes:

- **Fairy runs commands**: off, ask every time (the default), run commands that only look (listing, reading, `git status`) without asking, or run everything without asking. A policy you set for one of these tools in the Fairy settings comes first.
- **Fairy reads and writes files**: off, read only, or read and write (the default). Files are reachable in the app folder and the **extra folders** you list; `.env` files never are, writes stay out of `data/`, `node_modules/` and `.git/`, and a write outside the plugin folders and the extra folders asks you first.

In the Fairy workspace, the panel's **Terminal** tab lists these commands with their live output, whoever started them; type a command at its bottom to run one yourself.

With these tools Fairy can also write plugins itself. For a job no flow node does, such as an outside API or a scheduled report, it asks what you want, then hands the job to its **Developer** helper. The helper creates the plugin (`plugins.new`) in `plugins/` or another plugin folder, writes the code and reloads it. It then tries the plugin on a bot's sandbox chat and reports which settings the plugin has. When Terminal is off, Fairy offers to turn it on first. A plugin can also add flow nodes (`ctx.flows.defineNode`), which the flow editor lists beside the built-in ones, so a weather lookup written in code becomes a node you wire between a command and a reply. You can still use a coding tool of your own instead.

With **Browser** enabled, Fairy can also use a browser on this machine: it opens a page (`browser.open`), reads it as an outline in which each link, button and field has a ref, and clicks, types, selects and presses keys by those refs (`browser.click`, `browser.type`, …). It uses Chrome, then Edge, then Chromium, whichever is installed, or the program you set. It keeps its own profile under `data/plugins/browser/profile`, so sign-ins you make in its window stay, and never touches your usual profile. The panel's **Browser** tab shows the page after every step; type an address there, switch tabs, or click the picture to click the page. Opening and reading pages never asks; clicks and typing ask first when you set **Fairy clicks and types** to ask, and running a script in the page (`browser.evaluate`) always does. On a server without a display the browser runs without a window.

Turn a flow off with the switch on its card or at the top of the editor: it keeps its content and bots but answers no messages, events or schedules, and its commands leave `/help`, until it is turned on again.

Variables are saved in the database (`flows_var`) and survive restarts.

### Commands

A **Command** trigger answers a command such as `/checkin`: a name, aliases, a description and a list of arguments, each with a type (text, number, yes/no, an @mention, or one of a few choices), whether it is required, a default and a note. Each argument becomes an output of the same name, so `{{n1.score}}` reads it; names may be in any script, such as `{{n1.分数}}`. The command follows the bot's prefixes unless it is given prefixes of its own (say, only `#`). The settings show the usage line the arguments make and a box to try a message against them. When the arguments do not fit, the bot replies with the usage instead of running the flow. A Keyword trigger matches `/foo` as plain text; when a keyword starts with `/`, the settings offer to turn the node into a Command trigger (it keeps its id, so `{{n1.rest}}` still works).

Every bot has a command list on its **Commands** tab: command nodes from the flows on the bot, commands that bot plugins register with `ctx.bot.command()`, and the built-in `/help`, which answers with the list unless a flow or plugin handles `/help` itself. The same tab sets the bot's prefixes (default `/`; `#` or `!` work too), the first line of `/help`, and the admins allowed to run admin-only commands. Two sources registering the same name on one bot are flagged in the list and as a warning on the flow. The `commands.list` action gives Fairy the same list.

## Development

To work on Mushin.js itself, clone this repository and use pnpm:

```sh
pnpm install
pnpm build        # builds the packages and the dashboard
pnpm start        # starts Mushin.js in ./instance
pnpm dev          # backend on :5160 and the dashboard dev server on :5173 (proxying /api); restarts on source changes, not on plugin folder changes
pnpm test         # unit and end-to-end tests (mock OneBot server and mock LLM)
pnpm typecheck    # TypeScript for all packages, vue-tsc for the dashboard
pnpm test:flows   # the saved test cases of every flow in ./instance, offline (mushin test)
pnpm test:pack    # after pnpm build: packs every package, installs the tarballs with npm, creates apps with create-mushin for npm and pnpm, and starts Mushin.js from each
```

Inside the repository the packages run from their TypeScript sources through tsx, so a change needs no build. Published packages are JavaScript: `pnpm build` compiles each package's `src/` into `dist/` with type declarations (`tsdown.config.ts`), and `publishConfig.exports` points the published package there. An install from npm loads tsx only when the instance's `plugins/` folder holds a TypeScript plugin.

### Releasing

A pull request that changes what users get adds a changeset (`pnpm changeset`). When it merges, the Release workflow opens or updates the "Version Packages" pull request; merging that one publishes only the bumped packages to `latest`. `@mushinjs/core` and `@mushinjs/cli` share one version, while all plugins and other packages version independently. See `.changeset/README.md`. Publishing uses npm Trusted Publishing, so the repository holds no npm token: a new package must be published once by hand and then given this repository and `release.yml` as its trusted publisher on npmjs.com.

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
| `@mushinjs/plugin-adapter-onebot` | OneBot v11 adapter |
| `@mushinjs/plugin-fairy` | Fairy's tool loop, skills, page profiles, tool policy and token budget |
| `@mushinjs/plugin-mcp` | MCP client (stdio and Streamable HTTP); each MCP tool becomes an action |
| `@mushinjs/plugin-console` | HTTP API, WebSocket, admin token, dashboard hosting, and the MCP server at `/mcp` |
| `@mushinjs/plugin-flows` | Flow documents, node types, validation and the execution engine |
| `@mushinjs/plugin-terminal` | Lets Fairy run commands and edit files on this machine, and flow nodes that run commands locally or over SSH (opt-in) |
| `@mushinjs/plugin-browser` | Lets Fairy use Chrome, Edge or Chromium on this machine, shown live in the Fairy workspace (opt-in) |
| `@mushinjs/plugin-stats` | Hourly counts of messages, commands, flow runs and model usage (kept hourly for 30 days, daily for a year, in `data/plugins/stats/`) and process samples for the overview |
| `@mushinjs/bot-plugin-echo`, `@mushinjs/bot-plugin-llm-chat`, `@mushinjs/bot-plugin-flows` | Bot plugins |
| `@mushinjs/plugin-demo` | Offline demo provider, sandbox bot adapter and sample flows (opt-in) |
| `@mushinjs/dashboard` | The Vue 3 dashboard |

To write your own plugin, see [docs/plugin-guide.md](docs/plugin-guide.md).

## Status

This is an MVP. Cordis 4 is still a release candidate, so the core pins `cordis@4.0.0-rc.11`. Plugins run in-process with full access to the instance; only install plugins you trust.

## License

MIT
