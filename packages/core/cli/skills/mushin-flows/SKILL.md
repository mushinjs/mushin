---
name: mushin-flows
description: Draft a Mushin.js conversation flow offline, then save or test it through an authorized instance. Use for keyword or command replies, branches, LLM answers, schedules and waiting for replies.
---

# Building a conversation flow

A flow is a graph of nodes that a bot runs when a message, event or schedule reaches one of its triggers. Read `skills/mushin-flows/SKILL.md` locally or fetch it once over MCP. You can disconnect while preparing the graph.

## Offline draft

Keep the draft in your response or a local JSON file outside `data/`. Start with a disabled flow and no assigned bots. Assigning bots can load the runner even when the flow is disabled.

```json
{
  "name": "Ping",
  "enabled": false,
  "bots": [],
  "nodes": [
    { "id": "trigger", "type": "trigger.keyword", "config": { "keywords": ["ping"], "mode": "exact" } },
    { "id": "reply", "type": "action.reply", "inputs": { "text": "pong" } }
  ],
  "edges": [
    { "source": "trigger", "sourceHandle": "exec:next", "target": "reply", "targetHandle": "exec" }
  ]
}
```

For an offline task, return this structure adapted to the request, the cases worth testing and any unresolved ids or node types. Label it a draft. Only the dashboard or authorized actions can save it to the instance. Never write flow files under `data/`.

## 1. Find out what to build

You need to know:

- **The bot or bots** it runs on. Resolve ids with `bots__list` when connecting for publication. Never invent one.
- **What starts it**: a command (`/checkin`), a keyword or pattern, an @-mention, an event (someone joins, a poke), or a schedule.
- **What it does**, including the exact reply text and what happens in each branch.
- **Who may trigger it** and **where**: all chats, some groups, private chats only.

Ask about missing requirements together. When the user wants to apply the draft, connect to the instance and check for conflicts.

- `flows__list`: a flow may already do part of this. Change that one instead of adding a second that competes for the same messages.
- `call_tool` with `commands.list`: the commands each bot already answers. Do not reuse a name.

## 2. Verify node types on the target instance

1. `flows__nodeTypes` with no input lists every type in one line each.
2. `flows__nodeTypes` with `{ "types": [ ...the ids you plan to use ] }` gives their config schemas, ports, exec outputs and a worked example. Read it before you write the nodes.

Use only type ids that list shows. If nothing does what the user wants, say so and offer the closest way (or a plugin, see the `mushin-plugin-dev` skill). Types marked restricted, such as terminal commands, can only be added by the user in the flow editor.

## 3. Save the draft

Use `flows__create` with the draft above, keeping `enabled: false` and `bots: []`. For changes to a live flow, prepare a separate draft until publication. When the device lacks write permission, return the draft for use in the dashboard.

- Every flow starts at a trigger node.
- Edges only say what runs next: from a node's `exec:<output>` handle (`exec:next`, `exec:true`, `exec:other`…) to the next node's `exec` handle.
- Values move by reference, not along edges: set an input (or text in a config) to `{{<node id>.<output>}}` of a node that ran before, or `{{sys.text}}` for the message text.
- Give nodes short readable ids (`trigger`, `reply-ok`), so references stay clear.

Review the validation issues and correct errors with `flows__update`. When updating nodes or edges, send each complete list. Read back the saved graph with `flows__get` if available.

## 4. Test it

`flows__test` sends a made-up message through the flow. Nothing reaches a chat and no platform API is called, but LLM nodes do call the model.

- Test each branch: a message that should match, one that should not, and the edge cases (empty arguments, a user without permission with `role`, a group with `groupId`, a private chat with `private: true`).
- Event triggers: pass `event` instead of `text`. Schedules: pass `schedule` with the trigger node id.
- `wait for reply` nodes: pass the answers in `replies`.
- Read the path, each step's outputs and the replies. If something is off, `flows__update` and test again.
- Check that it does not steal messages from other flows: `call_tool` with `flows.route` and a message shows every trigger it would reach, in order, and what still sees it after. `flows.triggers` shows the order on a bot, and `flows.setTriggerOrder` changes it.

Save the cases that matter as test cases (`call_tool` with `flows.tests.create`) so they run again after later changes. `flows.tests.run` runs them.

## 5. Publish when requested

Publishing affects live bots. Check the target id and bots, then use the dashboard or an authorized `flows__update` to apply the intended graph with the selected bots and `enabled: true`. Respect the approval result. After an interruption check the current state before retrying.

Report separately what was saved, what matched on readback and which cases actually passed. If the flow has an LLM node, say which provider it uses. When the dashboard is open, the flow is at `/flows/<flow id>`.
