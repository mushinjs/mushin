# @mushinjs/plugin-mcp

## 0.4.0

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

## 0.3.0

### Patch Changes

- Updated dependencies [70a7af1]
- Updated dependencies [88a8c85]
  - @mushinjs/core@0.3.0
  - @mushinjs/plugin-storage@0.3.0

## 0.2.0

### Minor Changes

- a43ed0d: Secrets move to the instance's `.env` file. The admin token is `MUSHIN_ADMIN_TOKEN` there; provider keys, adapter secrets (such as the OneBot token) and MCP environment values and headers are written to `.env` when saved, and the records in `data/` hold `${NAME}` references. Plugin settings in `mushin.config.json` can use `${NAME}` too. A variable set in the environment overrides `.env`. Keys an older version kept in plain text move to `.env` on the next start.
  
  `resetAdminToken` and `readAdminToken` take the instance folder instead of the data folder.

### Patch Changes

- Updated dependencies [7acde79]
- Updated dependencies [a43ed0d]
  - @mushinjs/plugin-storage@0.2.0
  - @mushinjs/core@0.2.0
