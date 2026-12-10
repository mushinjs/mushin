# @mushinjs/plugin-bots

## 0.4.0

### Minor Changes

- 07eceea: A QQ official bot can be created by scanning a QR code with mobile QQ when adding it: the QQ Open Platform creates the bot under the scanning account and Mushin fills in its AppID and AppSecret (`qq.bindStart` and `qq.bindPoll`). Adapters can offer such a scan with `qrSetup`, list setup pages with `links` (the developer portal, @BotFather), and give each bot an address that adds it to a chat with `bot.setInvite()`; the bot's Connection page shows it as a link and a QR code. Telegram bots get a link that opens Telegram to pick a group, and Discord bots an OAuth2 invite to a server.
- 3568399: Adapters can list the config fields each connection mode leaves out (`hiddenFields`), and the dashboard's bot forms follow it for every adapter instead of only OneBot. The forms show each adapter's setup guide and, for reverse, HTTP and webhook modes, the address the platform reaches Mushin at. `mediaSource()` and `mediaBytes()` in `@mushinjs/plugin-bots` read an outgoing image, voice, video or file segment from an address, a `base64://` or `data:` payload or a local path, for adapters that upload media.
- 8542803: Adding a bot is now a step-by-step dialog: pick a platform from its logo, connect (a QR scan connects right away, or "Connect later"), name it (the account's own name by default), pick plugins and masters, and land on a summary. Adapters can give a `description`, an `icon` (SVG paths or an image used as a mask) and a `color`, shown in the picker and faintly behind each bot card, and an `order`; the demo sandbox, which needs no account, is listed first. OneBot 11 shows the OneBot logo. `bots.create` with `enabled: false` saves a bot whose connection is not filled in yet, and renaming a bot no longer restarts it. The Stop buttons are red. Telegram bots show their profile photo and Discord bots without one get Discord's default picture. The bots list drops connection addresses and shows the enabled plugins on hover; the bot overview is a set of tiles that open each page, and going back from one returns to the overview.
- 03a081f: Plugins that answer in chats have a project switch and a switch on each bot. An app plugin's chat commands (`bots.defineCommand` without `bots`) answer only on the bots it is turned on for, from the bot's Plugins tab or `bots.plugins.enable`; bot plugins get a project switch on the Plugins page (`bots.plugins.setProject`). A bot's Runs tab now lists plugin runs beside flow runs: each message a plugin replied to, kept from the plugins after it, or failed on (`bots.runs`), with the log lines written meanwhile. The Plugins page shows how many commands, flow nodes, tools and adapters each running plugin adds, with the names on hover (`plugins.provides`).
- dae6164: Plugins can teach the LLM chat their domain instead of calling the model themselves: `ctx.flows.useChatContext()` adds system rules, reference material and tools to the requests of "Ask the LLM" nodes (the LLM chat flow among them), on the plugin's own bot for a bot plugin. The node sends the images of the incoming message to the model, and asks again with the text only when the model cannot take them; its new **Show images** and **Plugin context** settings turn either off. A message no plugin answered now says so in the bot log (`processed in 3ms; not handled: … passed it on and nothing replied`).

### Patch Changes

- 940a4a2: Log views fold repeated lines. One line repeating, or a block of up to five lines repeating back to back (a bot that cannot reach its OneBot server logs "connecting", "cannot reach" and "reconnecting in 30s" over and over), shows once with a ×N badge; lines count as the same when level, source and text match with the numbers left out. Folding happens after the filters, so Warnings turns such a cycle into one line. The badge's tooltip has the first and latest time and the texts that differed; clicking it opens the group in place. "Fold repeats" in the toolbar turns it off, and the browser remembers. Copying a folded row copies one line with the count and the first and latest time. The stored log and `bots.logs` / `logs.recent` stay as they were; the folding rules are in `@mushinjs/core/log-fold`.
  
  The Logs page has "Show debug logs". Debug lines of Mushin.js itself go only to the tabs that turned it on, and `logs.recent` takes `level` (`debug` adds them).
  
  A bot's log read from the daily files comes back in time order; lines written in the same millisecond could be out of order before.
- a1328a6: The OneBot adapter, the dashboard, Fairy and the docs talk about OneBot 11 instead of NapCat alone: any implementation works, and NapCat, Lagrange and LLOneBot are named as examples. The adapter is shown as "OneBot v11", its address field is "OneBot address", connection logs and errors say "OneBot client" (reverse) or "OneBot server" (forward and http), and the non-standard APIs in the "Call OneBot API" node are marked "(extension)".
- Updated dependencies [03a081f]
- Updated dependencies [27e4fa1]
- Updated dependencies [87dd4b9]
- Updated dependencies [52d0637]
- Updated dependencies [181893c]
- Updated dependencies [8242167]
- Updated dependencies [940a4a2]
- Updated dependencies [4f4661e]
- Updated dependencies [ad99545]
- Updated dependencies [071b9a9]
- Updated dependencies [1f8717d]
- Updated dependencies [8fdc43e]
- Updated dependencies [ddf5ece]
  - @mushinjs/core@0.4.0
  - @mushinjs/plugin-storage@0.4.0
  - @mushinjs/plugin-database@0.4.0

## 0.3.0

### Minor Changes

- 8ef908a: Every line in a bot's log written while a message is handled carries that message's record id, and `bots.logs` can narrow the lines to one message, a time range (also on earlier days), some text, or a level and above.
- 88a8c85: Plugin settings can be marked secret with `field(…, { secret: true })`. The plugin manager keeps their values in `.env` with a `${NAME}` reference in the config, for app plugins and bot plugins alike: keys saved from the dashboard move there right away, keys typed into `mushin.config.json` move on the next start, lists (and so the Agent and MCP tools) show them masked, and forms show a password input.

### Patch Changes

- Updated dependencies [70a7af1]
- Updated dependencies [88a8c85]
  - @mushinjs/core@0.3.0
  - @mushinjs/plugin-database@0.3.0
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
  - @mushinjs/plugin-database@0.2.0
