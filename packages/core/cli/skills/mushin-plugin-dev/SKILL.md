---
name: mushin-plugin-dev
description: Write or change a local Mushin.js plugin in plugins/ (TypeScript, no build step). Use when the user asks for a new feature, command, scheduled job or integration for their QQ bot that a conversation flow cannot do well.
---

# Writing a Mushin.js plugin

A plugin is a package in `plugins/<name>/` that Mushin.js runs as TypeScript. It exports `name`, optionally `inject` and `Config` (a zod schema), and `apply(ctx, config)`. Everything comes from `@mushinjs/core`.

Before writing a plugin, check whether a flow does the job: replies to commands or keywords, branches, LLM answers, schedules and tables are all flow nodes (see the `mushin-flows` skill). Write a plugin when the job needs code: an outside API with its own logic, data processing, or something no node type covers.

You can write and typecheck a plugin with Mushin.js stopped. Read this guide from `skills/mushin-plugin-dev/SKILL.md` or fetch it once over MCP. The installed packages in `node_modules/@mushinjs/` contain the API types for this app.

## 1. Clarify missing requirements

Ask the user these questions, in their language, all in one message. Skip the ones their request already answers. Never guess a group id, a time, a city or an API.

1. **What starts it?** A command such as `/weather`, a keyword, a schedule (what time, which days, which timezone), or an event such as someone joining a group.
2. **Where does it act?** Which bot and which groups or private chats. Make these settings configurable. Use `bots__list` or `bots.groupChoices` only when you need live choices and have access.
3. **What does it send or do?** The exact content and format, and an example of a good reply.
4. **Where does the data come from?** The service or API, whether it needs a key, and limits such as rate or cost.
5. **Who may use it?** Everyone, group admins, or only the bot's master.
6. **What should happen when it fails?** Stay silent, reply with an error, or tell the master.
7. **Which behaviors are optional?** Each one becomes a switch in the settings (see below).

## 2. Create an inactive plugin

In the app folder, run `npx mushin new plugin weather --no-enable` (or `pnpm exec mushin new plugin weather --no-enable`). Replace `weather` with a new name that starts with a lowercase letter and contains only lowercase letters, digits and dashes. This writes `plugins/<name>/package.json` and `src/index.ts` without changing `mushin.config.json`. Read the generated example before editing it. Omitting `--no-enable` registers the plugin to run at startup.

When using an authorized MCP connection instead, `plugins.new` with `{ "name": "weather", "enable": false }` creates just the files. Omitting `enable` turns the plugin on immediately. If you lack file access, prepare the source as a draft. Editing an already active plugin may trigger a reload and execute the changes.

Set `mushin.category` in `package.json` so the Plugins page lists it in the right group: `adapter` (connects a chat platform), `provider` (model provider), `ai` (agents, knowledge, tools for Fairy), `feature` (something bots and flows use; the usual choice), `core` (what Mushin.js itself runs on), `example` or `bundle` (an integration pack). Bot plugins are listed together whatever their category. Without one, a plugin that adds bot adapters shows under adapters and any other under "Other".

## 3. Rules for the code

**Settings.** Every value the user may want to change is a field in `Config`, never a constant in the code: groups, times, cities, prompts, limits.

- Give each field a title and description with `field()`, in English and Chinese:
  ```ts
  city: z.string().default('Shanghai').meta(field('City', 'The city whose weather is sent', {
    'zh-CN': { title: '城市', description: '要发送天气的城市' },
  })),
  ```
- Every optional behavior is a boolean with a sensible default, so the user can turn it on or off on the dashboard's Plugins page: `mentionAll: z.boolean().default(false)`.
- Ids come with choices so the form offers a list: `field('Group', undefined, {}, { choices: 'bots.groupChoices' })`.
- Read the settings with `Config.parse(raw ?? {})` at the start of `apply`.

**Secrets.** An API key or token is a field marked secret, never a default value and never in the code:

```ts
apiKey: z.string().default('').meta(field('API key', 'Key of the weather service', {
  'zh-CN': { title: 'API 密钥', description: '天气服务的密钥' },
}, { secret: true })),
```

When the user types the key into the plugin's form on the dashboard's Plugins page, Mushin.js puts it into `.env` and the config keeps a reference such as `${WEATHER_API_KEY}`; lists show it masked, and `apply` gets the real value. Ask the user to enter the key there (or to add `NAME=value` to `.env` and write `${NAME}` in the setting). Never ask them to paste a key into the chat, and never read, print or copy `.env`. Check in `apply` that the key is set, and log a warning that names the setting when it is empty.

**Services.** List what the plugin uses in `inject`; it starts once they are all there.

- `actions`: `ctx.actions.define({ name, description, risk, input, handler })`. Name it `<camelName>.<verb>`. Risk is `read`, `write` or `dangerous`. The description is written for an AI: what it does and what it returns.
- `bots`: `ctx.bots.bot(botId)` is a running bot. `bot.send({ type: 'group', id: groupId }, 'text')` sends a message. Check that the bot exists and is online, and log a warning when it is not.
- `storage`: `ctx.storage.get(key)` and `ctx.storage.set(key, value)`. Start every key with the plugin's name (`weather/last-sent`), and the data lands in `data/plugins/<name>/`. Do not write files under `data/` yourself.
- `ctx.logger('<name>')` for logs. Log what happened and why it was skipped; never log a secret.

**Chat commands.** A command such as `/天气` comes from `ctx.bots.defineCommand`. Put `bots` in `inject` and `"@mushinjs/plugin-bots": "*"` under `mushin.requires.plugins`:

```ts
ctx.bots.defineCommand({
  name: '天气',
  description: '按地名查询当前天气',
  args: [{ name: '地域', type: 'text', rest: true, optional: true }],
}, async (session) => {
  const area = session.command?.rest.trim()
  await session.send(area ? await lookUp(area) : '用法：/天气 北京')
})
```

A command answers only on the bots the plugin is turned on for. Ask the user which bots, then turn it on for each with `call_tool` and `bots.plugins.enable` (`{ "id": "<bot id>", "package": "<package name>" }`). The user switches it per bot on the bot's Plugins tab, and for the whole project on the Plugins page. Each message the command answers, or fails on, shows on the bot's Runs tab (`bots.runs`).

**Cleanup.** Anything that keeps running is wrapped in `ctx.effect`, so it stops when the plugin is turned off or reloaded:

```ts
ctx.effect(() => {
  const timer = setInterval(tick, 60_000)
  return () => clearInterval(timer)
})
```

For a daily job, check once a minute whether the configured time (in the configured timezone) has passed and the job has not run today. Store the last run date with `ctx.storage`, so a restart does not send twice.

**A way to run it now.** A scheduled or event-driven plugin also defines an action such as `weather.sendNow` that runs the job once. You test it with that action, and the user can call it from the dashboard.

**A flow node, when flows can use it.** When the plugin gives bots something to look up or do on a message (weather for a city, a price, a translation), also add it as a flow node so the user can wire it into flows beside the built-in nodes. Put `flows` in `inject` and call `ctx.flows.defineNode({ kind: 'action', type: '<camelName>.<verb>', category, title, description, config, inputs, outputs, execOut: ['next', 'error'], run })`, where `run` returns `{ exec: 'next', outputs: { … } }`. List the types in `package.json` under `mushin.nodes` (e.g. `["weather.*"]`) and require `@mushinjs/plugin-flows`. `@mushinjs/plugin-knowledge`'s `src/node.ts` is a full example. After a reload, `flows__nodeTypes` with `{ "types": ["<type>"] }` shows it.

**Teach the LLM chat, do not call the model yourself.** When the plugin knows a domain (game rules, a shop's catalog) and bots should answer free questions about it, do not add your own LLM fallback. Put `flows` in `inject` and register what the model needs with `ctx.flows.useChatContext()`: rules for the system prompt, reference material that goes with the message, and tools the model may call. The **LLM chat** plugin (`@mushinjs/bot-plugin-llm-chat`) and every "Ask the LLM" node on the bot then use them, with the bot's provider, persona, limits and image reading. A bot plugin's context applies to its own bot only; an app plugin's to every bot unless it passes `{ bots: [...] }`. It is removed when the plugin stops. Tell the user to turn on LLM chat on the bot too, after your plugin's own commands.

```ts
import { type Context, z } from '@mushinjs/core'
import type {} from '@mushinjs/plugin-flows'

export const name = 'garden'
export const inject = ['bot', 'flows']

export function apply(ctx: Context) {
  ctx.flows.useChatContext({
    name: 'Garden rules',
    // Text, or a function of the message; return nothing to add nothing for this message.
    system: 'You help players of the garden game. Two flowers cross-breed only with one empty tile between them.',
    knowledge: (session) => (/rose/i.test(session.text) ? 'Pink rose = red rose + white rose.' : undefined),
    tools: [{
      name: 'flower_parents',
      description: 'The two flowers that breed the given one',
      parameters: z.object({ flower: z.string() }),
      run: ({ flower }) => lookUpParents(flower), // a string, or any value sent as JSON
    }],
  })
}
```

Images in the message are sent to the model with it; a model that cannot read images gets the text and a note instead. A node's **Plugin context** and **Show images** settings turn either off. The prompt preview in the flow editor shows the rules and passages plugins add.

**Keep it small.** One plugin, one job. Use `fetch` for HTTP. Add a package to the app only when it saves real work, and tell the user why.

## 4. Check it

1. Run `npm run typecheck` (or `pnpm run typecheck`). For an offline draft, stop here. Report the files changed and the checks performed, and make clear that activation and runtime testing are still pending.
2. When the user wants to run it, enable the plugin on the Plugins page or use the authorized `plugins.enable` action. To reload an existing plugin, use `plugins.reload` with its entry id. Confirm the resulting status with `plugins__list`. If it shows `failed`, read the error and `logs__recent` with tag `plugin`.
3. Try it without touching real groups. Use the sandbox bot of the Demo plugin when there is one (`plugins__list`, then `bots__sandbox` to write as its test user, and `bots__messages` to read the reply). A chat command must be turned on for that bot first (`bots.plugins.enable`). When there is no reply, `bots.runs` shows whether the plugin handled the message and the error it hit. Call your `…Now` action against the sandbox bot. A command can also be checked with `bots.commands.run` without a target, which only previews it.
4. Turn each switch off and on once (`plugins.configure`) and check that the behavior follows it.
5. Tell the user what you built, which settings it has, what goes into `.env`, and how to try it for real.
