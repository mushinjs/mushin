# @mushinjs/plugin-adapter-onebot

## 0.4.0

### Patch Changes

- 3568399: Adapters can list the config fields each connection mode leaves out (`hiddenFields`), and the dashboard's bot forms follow it for every adapter instead of only OneBot. The forms show each adapter's setup guide and, for reverse, HTTP and webhook modes, the address the platform reaches Mushin at. `mediaSource()` and `mediaBytes()` in `@mushinjs/plugin-bots` read an outgoing image, voice, video or file segment from an address, a `base64://` or `data:` payload or a local path, for adapters that upload media.
- 8542803: Adding a bot is now a step-by-step dialog: pick a platform from its logo, connect (a QR scan connects right away, or "Connect later"), name it (the account's own name by default), pick plugins and masters, and land on a summary. Adapters can give a `description`, an `icon` (SVG paths or an image used as a mask) and a `color`, shown in the picker and faintly behind each bot card, and an `order`; the demo sandbox, which needs no account, is listed first. OneBot 11 shows the OneBot logo. `bots.create` with `enabled: false` saves a bot whose connection is not filled in yet, and renaming a bot no longer restarts it. The Stop buttons are red. Telegram bots show their profile photo and Discord bots without one get Discord's default picture. The bots list drops connection addresses and shows the enabled plugins on hover; the bot overview is a set of tiles that open each page, and going back from one returns to the overview.
- a1328a6: The OneBot adapter, the dashboard, Fairy and the docs talk about OneBot 11 instead of NapCat alone: any implementation works, and NapCat, Lagrange and LLOneBot are named as examples. The adapter is shown as "OneBot v11", its address field is "OneBot address", connection logs and errors say "OneBot client" (reverse) or "OneBot server" (forward and http), and the non-standard APIs in the "Call OneBot API" node are marked "(extension)".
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
  - @mushinjs/plugin-flows@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [8ef908a]
- Updated dependencies [70a7af1]
- Updated dependencies [88a8c85]
  - @mushinjs/plugin-bots@0.3.0
  - @mushinjs/core@0.3.0
  - @mushinjs/plugin-flows@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies [a43ed0d]
  - @mushinjs/core@0.2.0
  - @mushinjs/plugin-bots@0.2.0
  - @mushinjs/plugin-flows@0.2.0
