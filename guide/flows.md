# Conversation flows

[Mushin.js](../README.md) · [简体中文](../README.zh-CN.md)

[Run the `/score` example](getting-started.md#enable-and-use-the-demo-plugin) · [Flow authoring reference](../packages/core/cli/skills/mushin-flows/SKILL.md)

Open **Flows** in the dashboard (cards or a compact list, grouped by bot by default with the most recently edited flows on top, or by trigger, adapter or when they were last edited; filters for trigger, adapter, bot and status sit in one panel, and the choices stay in the address bar) and create a flow from a template, or ask Fairy ("when someone says hello, greet them and count visitors"). A flow is a graph of nodes.

- **Connections** only say what runs next. Branching nodes have one output per outcome, listed on the right edge of the node, such as `true`/`false` or one per intent label.
- **Values** move by reference, as in Dify: a node's input, or any text in its settings, can read `{{<node id>.<output>}}` from a node that ran earlier (for example `{{n1.rest}}` or `{{llm.reply}}`), `{{sys.text}}` / `{{sys.user}}` for the incoming message, and `{{chat.<name>}}`, `{{user.<name>}}`, `{{flow.<name>}}` for stored variables. Press **(x)** next to an input to pick one. Flows saved with the older data connections are converted on load.

| Category | Nodes |
| --- | --- |
| Triggers | On message (any, mentions, private, group; only some groups, ignore users, skip commands), Keyword, Command, Pattern (regular expression), On schedule (daily, every N minutes, cron) |
| Event triggers (OneBot) | Member joined, Member left, Poke, Message recalled (with the recalled text), Mute changed, Admin changed, File uploaded, New friend, Friend request, Group request / invitation, Group info changed (card, name, title, essence, reactions), Group honor / lucky king, Any OneBot event |
| Logic | If, Compare (branches on true / false), Random chance, Cooldown, Rate limit, Daily quota, Wait, Wait for reply, Stop runs |
| Data | Text (with `{a}` `{b}` `{c}` `{user}` `{message}`), Message info, Get variable, Set variable, Add to number |
| Database | Find rows, Count rows, Add row, Update rows, Delete rows (flow tables; needs the Database plugin) |
| Permissions (Permissions plugin) | Permission check, Manage chat member, Chat member |
| AI | Ask the LLM (speaks as the persona, with chat history; `error` exit), Classify intent (one branch per label), Use a persona (Personas plugin) |
| Actions | Reply, Send to chat |
| Terminal (Terminal plugin) | Run command (on this machine), Run over SSH |
| Group management (OneBot) | Mute, Mute everyone, Remove member, Set admin, Set member card, Set special title, Rename group, Post announcement, Essence message, Group check-in, Leave group |
| Platform API (OneBot) | Recall message, Get message, Send forward message, Poke, React with emoji, Like profile, Handle request, Member info, User info, Group info, Sender role, Call OneBot API (any OneBot 11 action or extension) |

OneBot nodes call the OneBot implementation through the bot running the flow and continue on `ok` or `failed`, with the error as an output, so a missing permission does not stop the run. **Wait for reply** holds the run until the next message in the chat (up to an hour; waiting does not count toward the 60-second run limit), and the awaited message does not start other flows. Event and schedule runs reply in the chat the event happened in, or the one set on the schedule trigger.

Pick the flow's adapter at the top of the editor (it is chosen for you when only one is installed); nodes made for another adapter, such as the OneBot ones on a Discord flow, are greyed out in the node list, and hovering one says why. Right-click the canvas, a node, a selection or a connection for more: add a node where you clicked, copy and paste (Ctrl+C / Ctrl+V, also between flows), duplicate (Ctrl+D), group selected nodes into a dashed frame that moves and copies as one (Ctrl+G; Ctrl+Shift+G ungroups), or insert a node into a connection. **Skip** a node from the same menu, or with the button next to the delete button in its settings, to keep it on the canvas without running it: a skipped trigger never fires, and a skipped step passes straight on to its first exit. The canvas draws that bypass from the steps before a skipped step to the ones after it, and the skipped step's own connections are dashed. Nodes that only a skipped trigger leads to are shown as skipped too, since they never run. Click a connection to select it and press Delete, or drag either end to another handle, or onto empty canvas to remove it. The canvas stops a little beyond the nodes, and the minimap always shows that whole area with the visible part highlighted. A group can be collapsed into one box with the button on its frame, and double-clicking the box expands it again. Dropping a connection on empty canvas lists the nodes that can connect there. Then pick the bots that run the flow; Mushin.js turns on the flows bot plugin for them. After a trigger runs, the message goes on to later triggers and to the bot's other plugins, such as LLM chat, unless the trigger's **Intercept here** setting says otherwise: **In this flow** stops later triggers of the same flow, **All flows** stops later triggers of every flow on the bot, and **Everywhere** also keeps the built-in `/help` and the bot plugins from seeing it. Flows saved before this setting existed keep their old behavior: a trigger without "let other plugins answer too" intercepts everywhere. The **Logs** bar under the canvas sends a made-up message, event or schedule tick through the saved flow without sending anything to a chat or calling the platform (AI nodes do call the LLM; the platform calls the run would make are listed) and lists every step with its input and output, as a table or JSON. **Execute step** on a node, or ▶ on its card, runs the same test but stops after that node. Recent live runs appear there too; pick one to highlight its path on the canvas. While a run is going, the edge into the running node is a moving dashed line, and edges turn green or red as each node succeeds or fails.

When one message starts several triggers on a bot, across all of its flows, they run highest **priority** first (ties: older flow first), and a trigger that intercepts stops the ones after it as far as it reaches. A trigger's settings list the triggers that compete with it on each bot, with buttons to run it earlier or later. A trigger that an earlier one always keeps the message from is marked **Never runs** on the canvas, with the trigger in its way, and so are the steps only it leads to.

Turn a flow off with the switch on its card or at the top of the editor: it keeps its content and bots but answers no messages, events or schedules, and its commands leave `/help`, until it is turned on again.

Chat, user and flow variables survive restarts when the Database plugin uses persistent storage (`flows_var`). Without it, values live in memory. Run-scoped variables and test values are temporary.

## Commands

A **Command** trigger answers a command such as `/checkin`: a name, aliases, a description and a list of arguments, each with a type (text, number, yes/no, an @mention, or one of a few choices), whether it is required, a default and a note. Each argument becomes an output of the same name, so `{{n1.score}}` reads it; names may be in any script, such as `{{n1.分数}}`. The command follows the bot's prefixes unless it is given prefixes of its own (say, only `#`). The settings show the usage line the arguments make and a box to try a message against them. When the arguments do not fit, the bot replies with the usage instead of running the flow. A Keyword trigger matches `/foo` as plain text; when a keyword starts with `/`, the settings offer to turn the node into a Command trigger (it keeps its id, so `{{n1.rest}}` still works).

Every bot has a command list on its **Commands** tab: command nodes from the flows on the bot, commands that bot plugins register with `ctx.bot.command()`, and the built-in `/help`, which answers with the list unless a flow or plugin handles `/help` itself. The same tab sets the bot's prefixes (default `/`; `#` or `!` work too), the first line of `/help`, and the admins allowed to run admin-only commands. Two sources registering the same name on one bot are flagged in the list and as a warning on the flow. The `commands.list` action gives Fairy the same list.

## Watching runs

Each bot card, and the top of the bot's page, says what the bot is doing: **Idle**, **Replying to** someone (a run a message started), or **Running** a flow at a node (a run a schedule or event started, or one busy with a long node such as a command), with how many more runs are going on. The bot's **Runs** tab lists its runs, newest first and updated live: green while running or waiting for a reply, orange while queued, red when a run failed or was stopped, grey when it finished. Filter by flow or state, and stop a run that is going on. Finished runs are kept for 7 days in the database (`flows_run`), or the latest 200 in memory without it; test runs are not listed.

Opening a run shows it in the flow editor: its path on the canvas, its steps in the Logs bar, and a bar on top to stop it, all following the run while it goes on. Hovering a node a moment shows what it took in and gave out in the run the Logs bar shows, there and for test runs. The **Stop runs** node stops the runs of this flow, of every flow, or of a flow you pick on the bot (by default only in the same chat), for a command such as `/停止`.

A run may work for 60 seconds; waiting for a reply, waiting in a queue and **long** nodes do not count. A node can also name a **resource**: one run at a time holds it, from that node until the run ends, and other runs queue in order. The Terminal plugin's nodes are long and have a **Resource** field, so `/刷圣遗物` and `/每日任务` that both drive the same game client with resource `bettergi` take turns instead of fighting over it. At most 20 runs wait for one resource, for up to 6 hours.

To debug a flow, set **breakpoints** on its nodes (F9, or the node's right-click menu; click the red dot to remove one). A test run from the Logs bar then pauses before each, with the run so far on the canvas and in the logs and the paused node's inputs on hover; **Continue** (F8), **Step** (F10) or **Stop** it. Breakpoints are kept in the browser and never pause real runs.

Fairy sees the same with `flows.activity`, `flows.history` and `flows.run`, and can stop a run with `flows.stop` subject to the configured approval policy.

## Test cases

The **Tests** tab next to **Logs** keeps test cases for the flow. A case is a message (or an event, or a schedule tick) with the sender's role and chat, later messages that answer **Wait for reply**, variables to start from, answers for LLM nodes, and assertions: a reply equals, contains or matches a value; no reply; a trigger starts or not; the run passes a node or never reaches it; a node takes a branch; a variable ends with a value; a platform call is made or not; no node fails; or an LLM judges the replies against a sentence such as "politely refuses".

**Generate** tries messages made from the flow (keywords and commands, the values its comparisons use and their neighbors, the roles its permission checks care about, every label of a classify node, a reply and no reply for each wait), keeps one case per distinct path, and records what each did as its assertions; pick the ones to keep. Cases run like a test from the Logs bar, so nothing is sent, and each case has variables of its own. LLM nodes give the case's answers (a fixed placeholder when there are none) unless the case asks for the real model. Turn on **Run after each save** to rerun every case whenever the flow is saved, and **Mark nodes no case reaches** to see what the cases miss on the canvas. **Show run** opens a case's last run in the logs.

`mushin test` (or `pnpm test:flows` in this repository) runs every flow's cases without connecting any bot or opening a port, prints each result, and exits with 1 when a case fails, so it fits CI; `--flow <id or name>` runs one flow and `--json` prints the results as JSON.

## Flow tables

For data that outgrows variables, such as check-ins, points or an inventory, create a **flow table** on the **Database** page (**New flow table**): a name and typed fields (text, number, whole number, yes / no, JSON), in any script, e.g. `签到` with `用户` and `积分`. Every table also has `id`, `createdAt` and `updatedAt`, and is stored as `flow_<name>`, so the Database page shows its rows. Fields can be added later, but not retyped.

The database nodes work on these tables. Their conditions and values are lists edited in the node's settings, and take references such as `{{sys.userId}}`:

- **Find rows** continues on `found` or `none`, and outputs the first row's `id`, the fields listed under **Outputs** (e.g. `{{find.积分}}`), `count` and all `rows`.
- **Count rows** outputs how many rows match.
- **Add row** outputs the new row's `id`.
- **Update rows** sets fields or adds to number fields on the matching rows, continuing on `updated` or `none`; **Add when missing** adds a row from the "equals" conditions and the values instead.
- **Delete rows** removes the matching rows.

Update and delete need at least one condition. Test runs (the Logs bar and test cases) read the tables but never write: the writes they would make are listed with the platform calls, and test cases can assert them. Without the Database plugin, the nodes are greyed out and flows using them show an error. Fairy manages tables with `flows.tables.list`, `flows.tables.define` and `flows.tables.drop`.

## Permissions

The **Permissions** tab of each bot lists its masters and admins; everyone else is a user. Commands can require admin or master, and the **Permission check** node continues on `allow` or `deny` (it sends nothing itself, so put a reply with `{{check.reason}}` after `deny` if you want one). Besides bot roles it can allow group owners and group admins, when the adapter reports them. It also keeps allow and block lists of users and of groups, picked from the people and groups the bots have seen or typed as ids: a block list always turns someone away, and a non-empty allow list lets only the people (or groups) on it through to the role check. The test settings in the Logs bar offer quick choices made from the flow's checks and commands, such as "as a user on the allow list" or "as an ordinary member".

With the Database plugin, each chat also keeps its own members and rules, edited under **Per chat** on the same tab:

- Members have a chat role (member or **chat admin**), tags such as `VIP`, a note, and can be blocked.
- Rules name a feature (a command name without its prefix, the feature name set on a permission check, or `*` for everything) and either turn it off in that chat or keep it for members with one of some tags.

Set a permission check's **Check** to **Chat rules** to look only at the chat (blocked users and rules for the feature), or **Both** to look at the chat first and then at **Allowed**, which can now include **Chat admin**. Masters pass every chat rule. The **Manage chat member** node blocks, unblocks, tags or names chat admins from a flow, and **Chat member** reads someone's chat role, tags and block. Turn on **Chat commands** to let people manage members in a group: `/拉黑 @someone`, `/解除拉黑`, `/加标签 @someone VIP` and `/去标签` for bot admins and chat admins, `/设为管理` and `/取消管理` for bot admins only. Rules change only on this tab or through Fairy (`permissions.rules.*`), never from a chat.

## Terminal commands

Enable **Terminal** on the Plugins page to get two nodes: **Run command** runs a command on the machine running Mushin.js (PowerShell on Windows and `sh` elsewhere, or pick bash, pwsh or cmd), and **Run over SSH** signs in to a server and runs it there. Both pass `stdin` in, put `stdout`, `stderr`, `code` and `error` out, and continue on `ok` when the command exits with 0, else on `failed`. Each node has a timeout (30 s by default, up to a day, stopping the command and everything it started), which replaces the run's 60-second limit while the command runs, and output is cut at the plugin's limit (64 KB per stream). Give nodes that drive the same program the same **Resource** name to make their runs take turns (see [Watching runs](#watching-runs)).

Because a command can do anything your account can:

- A reference in the command, such as `ping -c 3 {{n1.rest}}`, is inserted as one quoted argument, so a chat message cannot end the argument and add commands of its own. cmd cannot quote `"`, `%`, `!` or line breaks safely, so values containing them stop the run; prefer PowerShell on Windows.
- Only people can add terminal nodes or change their command, in the flow editor. Fairy cannot add them or change their settings, though it can still edit the rest of a flow that has them.
- Test runs from the **Logs** bar or Fairy show the command they would run instead of running it, unless you turn on **Run commands in test runs** in the plugin settings. **Allow local commands** turns the local node off while keeping SSH.

SSH servers are listed in the plugin settings: a name the nodes pick, address, port, user and the remote shell (posix, or powershell / cmd for Windows servers). Passwords are never stored: point **Private key file** at a key such as `~/.ssh/id_ed25519` (its passphrase, and any password, are read from environment variables you name), or use the running ssh-agent. Paste the server's fingerprint (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server) to pin it; left empty, the key seen on the first connection is remembered and a different key is refused later. Fairy can list the servers (`terminal.hosts.list`) and test a sign-in (`terminal.hosts.check`).

## Keeping LLM chat in check

Turning on the LLM chat bot plugin makes a flow on the bot, **大模型对话 · <bot name>**, and the limits are nodes in it. Open the flow from the bot's **Plugins** tab to change them, add your own conditions (only users who checked in, a persona for one group), or ask Fairy. The flow belongs to the plugin: turning the plugin off on the bot removes it. Bots set up with the plugin's old settings get a flow made from them.

| Node | Default | Effect |
| --- | --- | --- |
| On message | @ me or private, skips commands | **Which messages**, **Only these groups** and **Ignore users** decide who gets answers |
| Cooldown | 3 s per chat | Least time between two replies in one chat |
| Rate limit | 5 per 60 s per user | Takes `limited` past the limit. Use the `first` flag with a reply node to send a notice once. |
| Daily quota | 300 a day | Runs (and, optionally, tokens of the LLM replies after it) per day; resets at local midnight and survives restarts |
| Ask the LLM | 10 rounds of the chat, 1000 characters | Sends recent messages of the chat as context and cuts long messages; goes on `error` when the model fails or times out |

The flow sits below other flows (priority −100), so commands and keyword flows answer first; give their triggers **Intercept: All flows** to keep LLM chat from answering the same message. Each run's trace in the flow's **Logs** bar shows why a message got no reply.

---

[Getting started](getting-started.md) · [Adapters](adapters.md) · [Fairy & MCP](fairy.md) · [Development](development.md)
