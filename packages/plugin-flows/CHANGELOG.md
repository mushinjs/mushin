# @mushinjs/plugin-flows

## 0.4.0

### Minor Changes

- 03a081f: Plugins that answer in chats have a project switch and a switch on each bot. An app plugin's chat commands (`bots.defineCommand` without `bots`) answer only on the bots it is turned on for, from the bot's Plugins tab or `bots.plugins.enable`; bot plugins get a project switch on the Plugins page (`bots.plugins.setProject`). A bot's Runs tab now lists plugin runs beside flow runs: each message a plugin replied to, kept from the plugins after it, or failed on (`bots.runs`), with the log lines written meanwhile. The Plugins page shows how many commands, flow nodes, tools and adapters each running plugin adds, with the names on hover (`plugins.provides`).
- dae6164: Plugins can teach the LLM chat their domain instead of calling the model themselves: `ctx.flows.useChatContext()` adds system rules, reference material and tools to the requests of "Ask the LLM" nodes (the LLM chat flow among them), on the plugin's own bot for a bot plugin. The node sends the images of the incoming message to the model, and asks again with the text only when the model cannot take them; its new **Show images** and **Plugin context** settings turn either off. A message no plugin answered now says so in the bot log (`processed in 3ms; not handled: … passed it on and nothing replied`).

### Patch Changes

- Updated dependencies [07eceea]
- Updated dependencies [3568399]
- Updated dependencies [8542803]
- Updated dependencies [03a081f]
- Updated dependencies [27e4fa1]
- Updated dependencies [87dd4b9]
- Updated dependencies [52d0637]
- Updated dependencies [181893c]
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
  - @mushinjs/plugin-bots@0.4.0
  - @mushinjs/core@0.4.0
  - @mushinjs/plugin-storage@0.4.0
  - @mushinjs/plugin-database@0.4.0
  - @mushinjs/plugin-providers@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [5952012]
- Updated dependencies [8b89584]
- Updated dependencies [c31a9a8]
- Updated dependencies [8ef908a]
- Updated dependencies [70a7af1]
- Updated dependencies [e4f7ee8]
- Updated dependencies [88a8c85]
  - @mushinjs/plugin-providers@0.3.0
  - @mushinjs/plugin-bots@0.3.0
  - @mushinjs/core@0.3.0
  - @mushinjs/plugin-database@0.3.0
  - @mushinjs/plugin-storage@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies [7acde79]
- Updated dependencies [a43ed0d]
  - @mushinjs/plugin-storage@0.2.0
  - @mushinjs/core@0.2.0
  - @mushinjs/plugin-providers@0.2.0
  - @mushinjs/plugin-bots@0.2.0
  - @mushinjs/plugin-database@0.2.0
