# @mushinjs/plugin-terminal

## 0.4.0

### Minor Changes

- 27e4fa1: Choose when Fairy asks before acting, next to its input: ask every time, default (as the settings say), approve for me (asks only before what could do lasting harm, such as deleting, pushing code or changing the system) or full access. A switch reaches the reply Fairy is working on, and approvals it waits on that the new mode would not ask for go ahead; an approval card also offers "Approve, then auto". Actions can say which inputs are risky (`risky` in `ActionDefinition`); the terminal reads commands for it, so builds, installs and scripts run without asking while `rm -rf` or `git push` still ask. Commands carry a purpose in words, shown instead of the command, which folds away. Fairy's questions use the chat's text size, "thinking" hides while Fairy waits on you, and a helper's task shows in full when opened instead of in a tooltip.
- 87dd4b9: Fairy can write plugins itself. With the Terminal plugin on, a job that needs code (an outside API, data processing, a scheduled job) goes to the new **Developer** helper. Fairy first asks what the plugin should do. The helper then creates the plugin with the new `plugins.new` action, writes and reloads the code, tries it on a bot's sandbox chat, and reports its settings. Helpers now keep to their role's tools whatever name they send, and a role can run actions that appear after it started through `call_tool` (`tools.call`) and can need actions before Fairy offers it (`needs`).
  
  Local plugins can live in folders outside the app. Add them on the Plugins page (**Plugin folders**), with `plugins.folders.set`, or as `pluginDirs` in `mushin.config.json`. A development copy and an instance can share one folder. A plugin there imports `@mushinjs/*` from the app. Reloading a local plugin now runs its files as they are, including the files it imports, without a restart. `pnpm dev` no longer restarts when a file in a plugin folder changes.
- 52d0637: Fairy can work on the machine running Mushin.js when the Terminal plugin is on: `terminal.run` runs a command and returns its output, `terminal.start`, `terminal.output`, `terminal.write` and `terminal.stop` handle commands that keep running such as dev servers, and `files.list`, `files.read`, `files.search`, `files.write` and `files.edit` work on files in the app folder and any extra folders set in the plugin. The plugin's **Fairy runs commands** setting asks before every command by default, and can let commands that only look run without asking, run everything, or turn commands off; **Fairy reads and writes files** can be read only or off. `.env` files are never reachable, writes stay out of `data/`, `node_modules/` and `.git/`, and writes outside `plugins/` ask first. Actions can now decide per input whether Fairy asks first (`approval` in `ctx.actions.define`). In the Fairy workspace the panel has a **Terminal** tab with every command's live output and a box to run your own, and Fairy's tool rows show the command or file they work on.

### Patch Changes

- Updated dependencies [03a081f]
- Updated dependencies [27e4fa1]
- Updated dependencies [87dd4b9]
- Updated dependencies [52d0637]
- Updated dependencies [181893c]
- Updated dependencies [8242167]
- Updated dependencies [dae6164]
- Updated dependencies [940a4a2]
- Updated dependencies [4f4661e]
- Updated dependencies [ad99545]
- Updated dependencies [071b9a9]
- Updated dependencies [1f8717d]
- Updated dependencies [8fdc43e]
- Updated dependencies [ddf5ece]
  - @mushinjs/core@0.4.0
  - @mushinjs/plugin-flows@0.4.0
  - @mushinjs/plugin-storage@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [70a7af1]
- Updated dependencies [88a8c85]
  - @mushinjs/core@0.3.0
  - @mushinjs/plugin-flows@0.3.0
  - @mushinjs/plugin-storage@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies [7acde79]
- Updated dependencies [a43ed0d]
  - @mushinjs/plugin-storage@0.2.0
  - @mushinjs/core@0.2.0
  - @mushinjs/plugin-flows@0.2.0
