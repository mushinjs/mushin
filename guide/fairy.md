# Fairy and external agents

[Mushin.js](../README.md) · [简体中文](../README.zh-CN.md)

The default scaffold does not preinstall Fairy. Install `@mushinjs/plugin-providers`, the provider plugin matching your model, and `@mushinjs/plugin-fairy`, then configure a model that supports tool calling. Also install `@mushinjs/plugin-bots` if you need bot tools. The offline `/score` demo does not call Fairy.

## Fairy in the console

Review the tool policy before connecting a model. Full access lets Fairy run any tool that is not explicitly off without asking for confirmation.

| Area | What you get |
| --- | --- |
| Fairy | A chat dock on every page. It operates the instance through the same actions the dashboard uses, asks before sensitive actions by default, and can open pages and point at controls. It knows which page you are on and suggests what to do there; type `/` for commands (its own and every bot's) and `$` for skills. Replies render Markdown, code, cards, checklists and Mermaid diagrams. Bigger jobs go to helpers: **debug** finds out why something fails from logs, plugin status and flow runs and changes nothing, **setup** installs and connects plugins, bots, providers and MCP servers, and **builder** builds flows. Each works in a conversation of its own with its own tools, shows its progress under Fairy's reply, and reports back; Fairy then decides the next step, such as handing a fix to another helper and asking debug to check again. Plugins add helpers with `ctx.fairy.defineRole()`. The **workspace** (`/fairy`) puts conversations on the left, filed into groups by the bot, plugin or flow they work on, the chat in the middle, and a panel on the right where you or Fairy open bot and plugin status, flow runs, dashboard pages and web pages. Both sides hide and resize, and two conversations can sit side by side. |
| Settings | Appearance (theme, language), features (Fairy panel on start, which pages the sidebar shows), the Fairy settings and an about page. The Fairy settings hold per-page hints and suggestions, skills (write your own or import a `SKILL.md`), MCP servers whose tools Fairy can use, a policy per tool (auto, ask first, off), the model and a daily token budget. |
| Providers | OpenAI-compatible endpoints (OpenAI, DeepSeek, Moonshot, Qwen, SiliconFlow, OpenRouter, Zhipu GLM, Volcengine Ark, Baidu Qianfan, Tencent Hunyuan, MiniMax, StepFun, xAI, Groq, Mistral, Gemini, Together, Ollama, LM Studio, vLLM), Azure OpenAI, Anthropic (plus the Anthropic-compatible endpoints of DeepSeek, Kimi, Zhipu and MiniMax), native Google Gemini, and TypeSafe Jev decision models through `providers.decide`. Keys are kept in `.env`, never in the config or `data/`. |

## Managing it from your AI tool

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

## Fairy on this machine

With **Terminal** enabled, Fairy can also work on the machine running Mushin.js: run a command and read its output (`terminal.run`), start one that keeps running such as a dev server and follow it (`terminal.start`, `terminal.output`, `terminal.write`, `terminal.stop`), and list, read, search, write and edit files (`files.*`). Commands run in the app folder, as the user running Mushin.js. Two settings of the plugin decide how far it goes:

- **Fairy runs commands**: off, ask every time (the default), run commands that only look (listing, reading, `git status`) without asking, or run everything without asking. A policy you set for one of these tools in the Fairy settings comes first.
- **Fairy reads and writes files**: off, read only, or read and write (the default). Files are reachable in the app folder and the **extra folders** you list; `.env` files never are, writes stay out of `data/`, `node_modules/` and `.git/`, and a write outside the plugin folders and the extra folders asks you first.

In the Fairy workspace, the panel's **Terminal** tab lists these commands with their live output, whoever started them; type a command at its bottom to run one yourself.

With these tools Fairy can also write plugins itself. For a job no flow node does, such as an outside API or a scheduled report, it asks what you want, then hands the job to its **Developer** helper. The helper creates the plugin (`plugins.new`) in `plugins/` or another plugin folder, writes the code and reloads it. It then tries the plugin on a bot's sandbox chat and reports which settings the plugin has. When Terminal is off, Fairy offers to turn it on first. A plugin can also add flow nodes (`ctx.flows.defineNode`), which the flow editor lists beside the built-in ones, so a weather lookup written in code becomes a node you wire between a command and a reply. You can still use a coding tool of your own instead.

With **Browser** enabled, Fairy can also use a browser on this machine: it opens a page (`browser.open`), reads it as an outline in which each link, button and field has a ref, and clicks, types, selects and presses keys by those refs (`browser.click`, `browser.type`, …). It uses Chrome, then Edge, then Chromium, whichever is installed, or the program you set. It keeps its own profile under `data/plugins/browser/profile`, so sign-ins you make in its window stay, and never touches your usual profile. The panel's **Browser** tab shows the page after every step; type an address there, switch tabs, or click the picture to click the page. Opening and reading pages never asks; clicks and typing ask first when you set **Fairy clicks and types** to ask, and running a script in the page (`browser.evaluate`) asks by default. On a server without a display the browser runs without a window.

---

[Getting started](getting-started.md) · [Adapters](adapters.md) · [Flows](flows.md) · [Development](development.md)
