# @mushinjs/plugin-market

## 0.4.0

### Minor Changes

- ad99545: Mushin.js updates itself from the dashboard. `mushin start` now runs the app under a small supervisor (`--no-supervisor` keeps one process), so the app can restart, and an update can install while the app is stopped: the supervisor installs the new version, migrates the data, starts it and waits for it, and if the install fails or the new version does not start or crashes right away, it puts back package.json, the lock file, the packages and the data folder and starts the old version. The new Updates plugin checks npm every six hours (official packages as one Mushin.js version, third-party plugins one by one with whether they run on this version) and offers `plugins.updates`, `plugins.applyUpdates`, `system.restart`, `system.updateChannel` and `system.updateResult`. The Plugins page shows a banner with the new version and its notes, a confirm dialog, an overlay while the app is away and how it went; third-party plugins get a version chip, an Updates filter and an Updates section in their panel; Settings → About has the update channel and Restart. Fairy's helpers cannot update or restart. Each Mushin.js release gets a GitHub Release with its changes.
- 071b9a9: A plugin market on the Plugins page (Plugins → Market). It reads the market index (https://mushinjs.github.io/market/index.json by default, with mirrors as a setting) or, when no index answers, npm's search for the `mushin-plugin` keyword, and shows each plugin as a card: group, official, picked, trusted publishing and built-in marks, weekly downloads, last update, and the newest version that runs on this Mushin.js (from `mushin.requires.mushin`); an incompatible one says what it needs. Installing lists the plugins that come along and, for third-party plugins, warns that the code runs with Mushin.js's rights and shows the publisher. An install that only adds packages goes in while Mushin.js runs and can turn the plugin on right away; one that would change installed packages restarts through the supervisor and rolls back when it fails. Third-party plugins can be uninstalled from their panel; built-in ones only turned off. The details panel shows a market package's README and versions, and each installed plugin's own log lines, which now carry the plugin that wrote them (`logs.recent` takes `plugin`, and the Logs page takes `?plugin=`). A setting allows only picked plugins; another switches the app's npm registry, such as to npmmirror. Updates and installs write exact versions to package.json. New actions: `market.list`, `market.package`, `market.settings`, `plugins.install`, `plugins.uninstall`; Fairy's helpers cannot install or uninstall.
- ddf5ece: Update checks get through more networks. They go through the proxy this computer uses (`HTTPS_PROXY` and the like, npm's `https-proxy` or `proxy`, or the Windows system proxy), and straight when that proxy is gone. They ask npmmirror first in China and npm's registry first elsewhere (a registry the app's npm names on purpose comes first), and the next one when a registry does not answer. Installing still uses the app's npm registry.
  
  A check that reached no registry is tried again after 5 minutes, 15 minutes and then hourly instead of six hours later, and a check that came due while the computer slept runs soon after it wakes. The dashboard looks again when you come back to it and asks again right away when the network is back.
  
  Automatic checks can be turned off under Settings, Updates and restart (or with `MUSHIN_UPDATE_CHECK=0`); Check now still works. The card also shows which registry answered and through which proxy. When a new version turns up, the terminal says so once, with where to update and the release notes.

### Patch Changes

- Updated dependencies [03a081f]
- Updated dependencies [27e4fa1]
- Updated dependencies [87dd4b9]
- Updated dependencies [52d0637]
- Updated dependencies [181893c]
- Updated dependencies [8242167]
- Updated dependencies [940a4a2]
- Updated dependencies [4f4661e]
- Updated dependencies [ad99545]
- Updated dependencies [071b9a9]
- Updated dependencies [1f8717d]
- Updated dependencies [8fdc43e]
- Updated dependencies [ddf5ece]
  - @mushinjs/core@0.4.0
  - @mushinjs/plugin-storage@0.4.0
