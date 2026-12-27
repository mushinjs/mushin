# Platform adapters

[Mushin.js](../README.md) · [简体中文](../README.zh-CN.md)

Install `@mushinjs/plugin-bots` and the adapter for your platform. After starting the app, check that both are enabled on the **Plugins** page, then add a bot.

| Platform | Adapter |
| --- | --- |
| OneBot 11 | `@mushinjs/plugin-adapter-onebot` |
| QQ Official Bot | `@mushinjs/plugin-adapter-qq` |
| Discord | `@mushinjs/plugin-adapter-discord` |
| Telegram | `@mushinjs/plugin-adapter-telegram` |
| KOOK | `@mushinjs/plugin-adapter-kook` |

## Connecting a OneBot 11 bot

```sh
npm install @mushinjs/plugin-bots@0.4.0 @mushinjs/plugin-adapter-onebot@0.4.0
```

The OneBot adapter speaks the [OneBot 11](https://github.com/botuniverse/onebot-11) protocol, so it works with any implementation of it, such as [NapCat](https://napneko.github.io/), [Lagrange.OneBot](https://lagrangedev.github.io/Lagrange.Doc/) or [LLOneBot](https://llonebot.com/). Whichever you use, set its message format to `array` (called `messagePostFormat` in some implementations) and use the same access token on both sides.

**Forward mode (Mushin connects to the implementation).** In your implementation add a forward WebSocket server, for example on port 3001. Create the bot with mode `forward` and URL `ws://127.0.0.1:3001`.

**Reverse mode (the implementation connects to Mushin).** Create the bot with mode `reverse`. The bot's Connection tab shows the address to use, `ws://<mushin-host>:5160/onebot/<bot id>`. In your implementation add a reverse WebSocket client pointing at it, as a universal client so events and API calls share one connection.

**HTTP mode.** Create the bot with mode `http` and the URL of your implementation's HTTP server, such as `http://127.0.0.1:3000`; Mushin calls the OneBot API there. In the implementation also add an HTTP event report (HTTP POST) to `http://<mushin-host>:5160/onebot/<bot id>` (shown on the Connection tab). If it signs reports with a `secret`, set the same **Report secret** on the bot; events whose `X-Signature` does not match are refused. The bot counts as online once the implementation answers `get_login_info`, retrying every 30 seconds.

The bots list shows each bot's connection mode and address, with a switch to start or stop it. A bot's **Flow overview** tab lists, in order, everything a message passes on that bot: the flow triggers by priority, the built-in commands and the bot plugins. Type a message there and pick who sends it (group member, admin, owner, the bot's admin, or a private chat) to see which triggers it starts, the path each run takes, what it replies and which plugins never see it, all in test mode; LLM nodes answer with a placeholder unless you allow real calls. Fairy can do the same with `flows.route`.

If Mushin.js and the OneBot implementation run on different machines, bind Mushin.js to a reachable address (`host` in the server entry) and keep the admin token private.

## Connecting other platforms

When you add a bot, select its adapter and connection mode. The form shows the fields for that mode.

**QQ official bot** (`qq`). The quickest way is **Scan to create** in the add-bot form: scan the code with mobile QQ and confirm, and QQ creates a bot under your account while Mushin fills in its AppID and AppSecret. Otherwise create a bot on the [QQ Open Platform](https://q.qq.com) and copy its AppID and AppSecret. Either way, add Mushin's public IP to the platform's IP allowlist. In `websocket` mode Mushin connects to QQ's gateway; in `webhook` mode QQ posts Ed25519-signed events to `https://<your domain>/qq/<bot id>` (behind an HTTPS reverse proxy), and Mushin answers the callback check itself. Group chats and C2C chats use openids; guild channels and guild DMs use numeric ids. Group bots only see messages that @-mention them and mostly answer within five minutes of a message, so replies name the message they answer.

**Discord** (`discord`). Create an application in the [Developer Portal](https://discord.com/developers/applications), reset the bot token and paste it, turn on the Message Content intent (and Server Members for member events), and invite the bot with the `bot` scope. Guild channels are group chats; a private chat's id is the person's user id, and Mushin opens the DM channel itself.

**Telegram** (`telegram`). Create a bot with [@BotFather](https://t.me/BotFather) and paste its token. `polling` mode needs no public address; `webhook` mode registers `<public address>/telegram/<bot id>` with Telegram and checks a secret token derived from the bot token. Set **API address** to a self-hosted Bot API server or a reverse proxy when api.telegram.org cannot be reached. Turn privacy mode off with `/setprivacy` to see every group message.

**KOOK** (`kook`). Create a bot in the [KOOK developer center](https://developer.kookapp.cn) and paste its token. In `websocket` mode Mushin connects and resumes after drops; in `webhook` mode set the bot's Callback URL to `http(s)://<your address>/kook/<bot id>` and copy its Verify Token (and Encrypt Key, when encryption is on).

Once a Telegram or Discord bot is online, its **Connection** page shows a link and a QR code that add it to a chat: Telegram opens (the desktop app when installed) to pick a group, and Discord asks which server to authorize the bot on.

Platform API calls from flows and Fairy go through the bot's `call`: Telegram takes Bot API method names (`getChat`), and most other platforms take `"METHOD /path"` (`GET /users/@me`).

When a bot misbehaves, open its **Logs** tab. It lists what happened inside that bot only: every connection attempt (address, the OneBot self id, client role, and why a token was rejected), logins, status changes, and plugin warnings. The same lines are saved in `logs/bots/<bot id>/` and Fairy can read them.

---

[Getting started](getting-started.md) · [Flows](flows.md) · [Fairy & MCP](fairy.md) · [Development](development.md)
