---
"@mushinjs/core": minor
"@mushinjs/plugin-market": minor
"@mushinjs/dashboard": patch
---

Update checks get through more networks. They go through the proxy this computer uses (`HTTPS_PROXY` and the like, npm's `https-proxy` or `proxy`, or the Windows system proxy), and straight when that proxy is gone. They ask npmmirror first in China and npm's registry first elsewhere (a registry the app's npm names on purpose comes first), and the next one when a registry does not answer. Installing still uses the app's npm registry.

A check that reached no registry is tried again after 5 minutes, 15 minutes and then hourly instead of six hours later, and a check that came due while the computer slept runs soon after it wakes. The dashboard looks again when you come back to it and asks again right away when the network is back.

Automatic checks can be turned off under Settings, Updates and restart (or with `MUSHIN_UPDATE_CHECK=0`); Check now still works. The card also shows which registry answered and through which proxy. When a new version turns up, the terminal says so once, with where to update and the release notes.
