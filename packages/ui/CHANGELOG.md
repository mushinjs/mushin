# @mushinjs/ui

## 0.4.0

### Minor Changes

- 019cff2: Fairy's chat reads more cleanly. Fairy's replies sit in the conversation as plain text and only your own messages are bubbles; on a wide screen the conversation stays in a centered column. The input is one rounded box that holds the text, the model picker and the send button, and grows with the text instead of showing a drag handle. A suggestion you click goes into the input, with its skill, so you can edit it before sending. The dock's header has one history button, one new-chat button and a menu with delete, which now asks first; in the workspace the conversation header shows its title, and new, history and delete live in the sessions column, where delete asks first too. `/clear` is gone, since `/new` does the same.
  
  `Input` takes `bordered: false` for a field inside a box that draws its own border, and an autosized textarea no longer has a resize handle or extra height below its last line.
- 1414491: Fairy no longer moves what you are looking at. A page Fairy wants to show you is a card in the chat with an Open button, unless you asked it to take you there; a spot it points at that is off screen gets a Show me button instead of scrolling the page; a question it asks waits in its conversation instead of popping the dock open. Settings → Features has "Let Fairy open pages by itself" for the old behavior. The chat follows new messages only while you are at its end; scrolled up, it stays put and a button says there is more below. In the workspace, tabs Fairy opens in the side panel (pages, the terminal, the browser) join it in the background with a dot, the panel stays as you left it, and a terminal or browser tab you closed stays closed until you open it again.
  
  You can see what Fairy is doing from any page: the Fairy button counts the conversations that are running or waiting for you, and resting the pointer on it lists them. A conversation you are not looking at tells you with a toast when it finishes, fails, or needs your approval or answer, and the toast opens it. The workspace's session list and the history mark conversations that wait for you.
  
  The session list from `fairy.sessions` has `waiting: 'confirm' | 'ask'` on a running conversation that waits for an approval or an answer, its helpers' included. `ui.navigate` and `ui.highlight` take `asked: true` when the user asked to be taken there.
  
  `@mushinjs/ui` adds `HoverCard`, a panel that opens while the pointer rests on its trigger, and toasts take an `action` button.
- 1f8717d: The **Plugins** page is grouped by what plugins do (bot plugins, platform adapters, model providers, AI and agents, features, foundation, examples), from the new `mushin.category` field. Groups fold and remember it; a group with a problem stays open. Each row shows only its icon, name, description, gear and switch, and hovering explains the rest: the package and what it needs, what turning it on or off takes along, and its current settings. Clicking a plugin opens a details panel beside the list with its status, where it is used, its settings (as a form or as JSON, with changed fields marked), its dependencies and what it adds; ↑/↓ move through plugins and `?open=<package>&tab=<section>` links to it. The HTTP server gets a settings form. `Drawer` takes `modal: false` for a panel without a mask.

### Patch Changes

- 8fdc43e: Confirmation dialogs no longer treat the confirm button as Cancel: the dialog closed itself before the button's click ran, so callers that resolve on cancel saw every answer as a no, and `onPositiveClick` could not keep the dialog open by returning false.

## 0.3.0

No changes in this release.

## 0.2.0

No changes in this release.
