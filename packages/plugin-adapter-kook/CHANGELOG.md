# @mushinjs/plugin-adapter-kook

## 0.4.0

### Minor Changes

- 32dbb16: New KOOK adapter (`@mushinjs/plugin-adapter-kook`). It connects over WebSocket (pinging, and resuming from the last event after a drop) or takes webhook events, answering KOOK's address check, checking the Verify Token, and reading compressed and encrypted bodies. Channel messages are group chats and direct messages private chats; KMarkdown mentions and quotes go both ways, pictures, video, voice and files are uploaded as KOOK assets, server owners and administrator roles count as group owner and admin, the bot's text channels are its contacts, and system events such as `joined_guild` reach flows by name. New instances load it by default.

### Patch Changes

- 07eceea: A QQ official bot can be created by scanning a QR code with mobile QQ when adding it: the QQ Open Platform creates the bot under the scanning account and Mushin fills in its AppID and AppSecret (`qq.bindStart` and `qq.bindPoll`). Adapters can offer such a scan with `qrSetup`, list setup pages with `links` (the developer portal, @BotFather), and give each bot an address that adds it to a chat with `bot.setInvite()`; the bot's Connection page shows it as a link and a QR code. Telegram bots get a link that opens Telegram to pick a group, and Discord bots an OAuth2 invite to a server.
- 8542803: Adding a bot is now a step-by-step dialog: pick a platform from its logo, connect (a QR scan connects right away, or "Connect later"), name it (the account's own name by default), pick plugins and masters, and land on a summary. Adapters can give a `description`, an `icon` (SVG paths or an image used as a mask) and a `color`, shown in the picker and faintly behind each bot card, and an `order`; the demo sandbox, which needs no account, is listed first. OneBot 11 shows the OneBot logo. `bots.create` with `enabled: false` saves a bot whose connection is not filled in yet, and renaming a bot no longer restarts it. The Stop buttons are red. Telegram bots show their profile photo and Discord bots without one get Discord's default picture. The bots list drops connection addresses and shows the enabled plugins on hover; the bot overview is a set of tiles that open each page, and going back from one returns to the overview.
- Updated dependencies [07eceea]
- Updated dependencies [3568399]
- Updated dependencies [8542803]
- Updated dependencies [03a081f]
- Updated dependencies [27e4fa1]
- Updated dependencies [87dd4b9]
- Updated dependencies [52d0637]
- Updated dependencies [181893c]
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
