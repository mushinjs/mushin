# @mushinjs/plugin-storage

## 0.4.0

### Minor Changes

- 181893c: The Agent is now Fairy. `@mushinjs/plugin-agent` is renamed `@mushinjs/plugin-fairy`; its service is `ctx.fairy`, its actions are `fairy.*` (`fairy__*` over MCP), its events are `fairy/event` and `fairy/changed`, and it stores its data under `data/fairy/`. Actions opt out with `fairy: false`, a call from Fairy has caller kind `fairy`, and its log tag is `fairy`. Nothing is migrated: conversations, skills and settings saved by the Agent are not carried over, and a config that lists `@mushinjs/plugin-agent` must list `@mushinjs/plugin-fairy` instead.

### Patch Changes

- 8242167: Fairy has a workspace at `/fairy`: conversations on the left, the chat in the middle and a panel on the right, with both sides hidden or resized by dragging. Conversations are filed into groups by the first thing they work on (a bot, a plugin, a flow, a provider), named after it, and a conversation that started a helper is filed under what the helper worked on. Groups can be renamed, created and deleted, and conversations moved between them, renamed or marked done, from the list or by dragging (`fairy.groups.*`, `fairy.sessions.update`). The panel shows the status of bots, app plugins, flow runs and running conversations, any dashboard page and web pages in tabs; Fairy opens tabs there with the new `ui.panel` client action, and `ui.navigate` opens pages there while the workspace is open. Drag a conversation onto the middle, or use the split button, to show two conversations side by side.
- Updated dependencies [03a081f]
- Updated dependencies [27e4fa1]
- Updated dependencies [87dd4b9]
- Updated dependencies [52d0637]
- Updated dependencies [181893c]
- Updated dependencies [940a4a2]
- Updated dependencies [4f4661e]
- Updated dependencies [ad99545]
- Updated dependencies [071b9a9]
- Updated dependencies [1f8717d]
- Updated dependencies [8fdc43e]
- Updated dependencies [ddf5ece]
  - @mushinjs/core@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [70a7af1]
- Updated dependencies [88a8c85]
  - @mushinjs/core@0.3.0

## 0.2.0

### Minor Changes

- 7acde79: The instance folder has a new layout: `data/` holds `core/`, `bots/<id>/`, `agents/` and `plugins/<name>/` beside `mushin.db`, and bot logs move to `logs/`, which is safe to delete, as is `cache/`. Storage keys are unchanged, so plugins need no changes.
  
  `mushin start` moves an older instance to the new layout after copying its `data/` folder to `data/backups/`. `mushin migrate [--dry-run]` does the same without starting. Running it again changes nothing.
- a43ed0d: Secrets move to the instance's `.env` file. The admin token is `MUSHIN_ADMIN_TOKEN` there; provider keys, adapter secrets (such as the OneBot token) and MCP environment values and headers are written to `.env` when saved, and the records in `data/` hold `${NAME}` references. Plugin settings in `mushin.config.json` can use `${NAME}` too. A variable set in the environment overrides `.env`. Keys an older version kept in plain text move to `.env` on the next start.
  
  `resetAdminToken` and `readAdminToken` take the instance folder instead of the data folder.

### Patch Changes

- Updated dependencies [a43ed0d]
  - @mushinjs/core@0.2.0
