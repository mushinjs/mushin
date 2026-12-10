# @mushinjs/plugin-browser

## 0.4.0

### Minor Changes

- 29d99ef: New plugin `@mushinjs/plugin-browser` lets Fairy use Chrome, Edge or Chromium on this machine. `browser.open` returns the page as an outline in which each element has a ref. `browser.click`, `browser.type`, `browser.select` and `browser.press` act on those refs, and `browser.scroll`, `browser.back`, `browser.wait`, `browser.tabs`, `browser.tab`, `browser.screenshot`, `browser.evaluate` and `browser.close` cover the rest. The browser keeps its own profile so sign-ins stay. It runs without a window on servers. A setting makes clicks and typing ask first. The Fairy workspace has a **Browser** tab that shows the page after every step. There you can type an address, switch tabs, or click the picture to click the page. Fairy's tool rows show the address or the text typed.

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
