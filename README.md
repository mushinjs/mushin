<p align="center">
  <img src="packages/shared/dashboard/public/logo.png" width="88" height="88" alt="">
</p>

<h1 align="center">Mushin.js 無心</h1>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@mushinjs/cli"><img src="https://badge.fury.io/js/%40mushinjs%2Fcli.svg" alt="@mushinjs/cli on npm"></a>
  <a href="https://github.com/mushinjs/mushin/actions/workflows/ci.yml"><img src="https://github.com/mushinjs/mushin/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
</p>

Mushin.js is a TypeScript chatbot framework built on [Cordis](https://github.com/cordiverse/cordis). Build a conversation flow on the canvas or write a plugin to add commands across chat platforms.

[Quick start](#quick-start) · [Demo](#trace-a-reply) · [Plugins](guide/development.md) · [Upgrading](https://github.com/mushinjs/mushin/releases/tag/v0.4.0)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="guide/media/score-en-dark.png">
  <img src="guide/media/score-en-light.png" alt="The run for /score 85 follows the green true branch from the comparison to the passing reply." width="100%">
</picture>

Open the run for `/score 85` to see why the bot replied the way it did. The score is greater than 59, so the green line leads to the passing reply.

## Quick start

Use Node.js 22.13 or later. The sandbox runs locally without a QQ account or model API key. For pnpm or npm with automatic peer installs disabled, see [Getting started](guide/getting-started.md).

```bash
npm create mushin@0.4.0 my-bot
cd my-bot
npm i @mushinjs/plugin-demo@0.4.0
npm i @mushinjs/bot-plugin-flows@0.4.0
npm start
```

Open the link in the terminal. By default it grants admin access, so keep it private. If you land on **Quick setup**, go straight to **Plugins** in the sidebar.

## Trace a reply

1. Open **Plugins** → **Installed**, find `@mushinjs/plugin-demo` (**Demo**), enable it, and click the gear icon. Turn on **Create the demo bot**, select **Condition branch (/score)** under **Sample flows**, and click **Save and reload**.
2. Open **Bots** → **演示机器人** → **Live conversation** → **Sandbox**, then send `/score 85`, `/score 30`, and `/score abc`. The sample names and replies are in Chinese.
3. Open **Runs** on **演示机器人** and select a record to trace its path on the canvas.

| Input | Result |
| --- | --- |
| `85` | `true` → Pass |
| `30` | `false` → Fail |
| `abc` | Expected a number. Shows usage. |

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="guide/media/score-en.png">
    <img src="guide/media/score-en.gif" width="520" alt="The sandbox bot responds to 85 with a pass, 30 with a failing grade, and abc with a usage hint.">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/mushinjs/mushin/releases/download/v0.4.0/mushin-0.4.0-en.mp4">Download the walkthrough (MP4, 23 s)</a> · <a href="guide/media/score-en.png">View the transcript screenshot</a>
</p>

## Guides

- [Getting started](guide/getting-started.md) covers pnpm, admin tokens and instance backups.
- [Adapters](guide/adapters.md) connect your bot to OneBot 11, QQ Official Bot, Discord, Telegram or KOOK.
- [Flows](guide/flows.md) explains triggers, run history and test cases.
- [Plugin development](guide/development.md) links to the TypeScript plugin guide and the source demo. Plugins run with the same permissions as the app. Only install packages you trust.
- [Fairy](guide/fairy.md) lets you build flows and inspect runs through chat. Install it separately and connect a model that supports tool calls.

For a mock OneBot server and a simulated language model, run `pnpm demo` from the [source repository](guide/development.md#run-the-source-demo). The generated app has its own `npm start` script.

Licensed under the [MIT License](LICENSE).
