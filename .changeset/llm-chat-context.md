---
'@mushinjs/plugin-bots': minor
'@mushinjs/plugin-flows': minor
'@mushinjs/dashboard': minor
'@mushinjs/cli': minor
---

Plugins can teach the LLM chat their domain instead of calling the model themselves: `ctx.flows.useChatContext()` adds system rules, reference material and tools to the requests of "Ask the LLM" nodes (the LLM chat flow among them), on the plugin's own bot for a bot plugin. The node sends the images of the incoming message to the model, and asks again with the text only when the model cannot take them; its new **Show images** and **Plugin context** settings turn either off. A message no plugin answered now says so in the bot log (`processed in 3ms; not handled: … passed it on and nothing replied`).
