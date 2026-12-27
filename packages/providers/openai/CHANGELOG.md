# @mushinjs/plugin-provider-openai

## 0.4.0

### Minor Changes

- Mushin.js returns to 0.x while the plugin API evolves. Version 0.4.0 carries forward the 1.1.0 codebase. To switch an existing app, back up your data, check third-party plugins and update the CLI, core and official plugins together. Existing 1.x releases remain available.

## 1.1.0

### Minor Changes

- e91c175: Add ChatGPT subscription sign-in through the optional ChatGPT provider. Keep subscription, API and local model usage separate, report provider errors in Fairy and flag knowledge-base embedding costs. Update the Providers plugin alongside its integrations.

## 0.3.0

### Minor Changes

- efb9f23: OpenAI's own API is used through the Responses API, where reasoning models can use tools with a reasoning effort, and reasoning is carried through a tool loop. A new API setting picks Responses or Chat Completions for other addresses.

### Patch Changes

- 5952012: The Agent chat says when a model ran without the picked reasoning effort, the picker greys out the effort for models that do not reason, and a failed reply offers to retry or change the model.
- 8b89584: The agent chat picks a model and reasoning effort per message, and user messages can be copied, or edited and sent again. Fetched model lists show the newest models first.
- ccbd24d: A model that refuses reasoning effort together with tools in Chat Completions gets the request again without the effort, instead of failing.
- Updated dependencies [5952012]
- Updated dependencies [8b89584]
- Updated dependencies [c31a9a8]
- Updated dependencies [70a7af1]
- Updated dependencies [e4f7ee8]
- Updated dependencies [88a8c85]
  - @mushinjs/plugin-providers@0.3.0
  - @mushinjs/core@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies [a43ed0d]
  - @mushinjs/core@0.2.0
  - @mushinjs/plugin-providers@0.2.0
