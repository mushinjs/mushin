<p align="center">
  <img src="packages/shared/dashboard/public/logo.png" width="88" height="88" alt="">
</p>

<h1 align="center">Mushin.js 無心</h1>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@mushinjs/cli"><img src="https://badge.fury.io/js/%40mushinjs%2Fcli.svg" alt="@mushinjs/cli on npm"></a>
  <a href="https://github.com/mushinjs/mushin/actions/workflows/ci.yml"><img src="https://github.com/mushinjs/mushin/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
</p>

Mushin.js 是基于 [Cordis](https://github.com/cordiverse/cordis) 的 TypeScript 聊天机器人框架。你可以在画布上编排消息流程，也可以用插件为不同平台的机器人添加指令。

[快速开始](#快速开始) · [运行演示](#追踪一条回复) · [插件开发](guide/development.md) · [从 1.x 迁移](https://github.com/mushinjs/mushin/releases/tag/v0.4.0)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="guide/media/score-zh-dark.png">
  <img src="guide/media/score-zh-light.png" alt="执行记录显示 /score 85 经过条件判断，沿绿色的 true 分支回复“85 分，及格了”。" width="100%">
</picture>

发送 `/score 85` 后，控制台会标出机器人走过的路径。分数大于 59，绿色连线指向「及格」。

## 快速开始

需要 Node.js 22.13 或更高版本。本地沙箱无需 QQ 账号或模型密钥。如果你用 pnpm，或关闭了 npm 自动安装 peer 依赖的功能，请看[安装与配置](guide/getting-started.md)。

```bash
npm create mushin@0.4.0 my-bot
cd my-bot
npm i @mushinjs/plugin-demo@0.4.0
npm i @mushinjs/bot-plugin-flows@0.4.0
npm start
```

打开终端打印的登录链接。默认情况下，拿到链接的人就能管理实例，请勿分享。首次登录若进入「快速开始」，可以直接从侧栏打开「插件」。

## 追踪一条回复

1. 打开 **插件** → **已安装**，找到 `@mushinjs/plugin-demo`（**演示**），启用后点齿轮进入设置。开启 **创建演示机器人** 和 **示例流程** 下的 **条件分支（/score）**，点 **保存并重载**。
2. 打开 **机器人** → **演示机器人** → **实时对话** → **沙箱对话**，依次发送 `/score 85`、`/score 30` 和 `/score abc`。
3. 在 **演示机器人** 页面打开 **执行**，点开记录，在画布上对照两次判断的结果。

| 参数 | 执行结果 |
| --- | --- |
| `85` | `true` → 及格 |
| `30` | `false` → 不及格 |
| `abc` | 指令节点返回用法提示。 |

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="guide/media/score-zh.png">
    <img src="guide/media/score-zh.gif" width="520" alt="沙箱里，85 分及格，30 分未及格，输入 abc 得到用法提示。">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/mushinjs/mushin/releases/download/v0.4.0/mushin-0.4.0-zh.mp4">下载演示视频（MP4，23 秒）</a> · <a href="guide/media/score-zh.png">查看对话截图</a>
</p>

## 指南

以下指南使用英文。

- [安装与配置](guide/getting-started.md)　使用 pnpm、重置管理员令牌或备份实例。
- [接入平台](guide/adapters.md)　按需安装 OneBot 11、QQ 官方机器人、Discord、Telegram 或 KOOK 适配器。
- [流程编排](guide/flows.md)　配置触发条件、查看执行记录、编写测试用例。
- [插件开发](guide/development.md)　用 TypeScript 写一个指令。插件与主进程权限相同，请只安装可信的包。
- [Fairy 助手](guide/fairy.md)　用对话搭流程、查记录。Fairy 需另行安装，并接入支持工具调用的模型。

想试用模拟 OneBot 服务和模拟模型，可以在[源码仓库根目录](guide/development.md#run-the-source-demo)运行 `pnpm demo`。脚手架项目使用 `npm start`。

本项目采用 [MIT 协议](LICENSE)。
