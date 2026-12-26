---
name: xsai-migrate-v1
description: Migrate a codebase from xsAI v0 (@xsai/*0.x, @xsai-ext/* 0.x) to xsAI v1. Use when upgrading dependencies, rewriting flat options to model-first calls, migrating streamText or responses, updating tools or audio, or replacing @xsai-ext/providers 0.x.
---

# Migrate to xsAI v1

Read https://xsai.js.org/migration.md first.
Read only the additional v1 reference pages that match the features this codebase uses.

| Area | Page |
| --- | --- |
| Full v0 to v1 mapping | https://xsai.js.org/migration.md |
| Package selection | https://xsai.js.org/packages.md |
| Text API, events, tools, adapters | https://xsai.js.org/text/api.md, https://xsai.js.org/text/events.md, https://xsai.js.org/text/tools.md, https://xsai.js.org/text/adapters.md |
| Audio (speech and transcription) | https://xsai.js.org/audio.md |
| Providers and offline snapshots | https://xsai.js.org/providers.md |
| HTTP options, custom fetch, errors | https://xsai.js.org/shared.md |
| Custom model functions | https://xsai.js.org/advanced/custom-models.md |
| Schema conversion | https://xsai.js.org/xsschema.md |

## Workflow

Execute these steps in order. Do not skip a step until its completion criterion passes.

1. Audit every xsAI dependency and import across the repository (`xsai`, `@xsai/*`, `@xsai-ext/*`, patches, and v0 ecosystem packages). List every affected workspace and boundary before editing code.
2. Replace v0 packages with v1 packages in `package.json` or workspace catalogs, and remove obsolete v0 patches. Preserve the project's import style (`xsai` umbrella versus granular `@xsai/*` packages).
3. Migrate provider and model creation first so upper layers program against v1 model types (`LanguageModel`, `SpeechModel`, `TranscriptionModel`, `EmbeddingModel`, `ModelCatalog`). Keep persisted user provider IDs and configuration schemas unchanged.
4. Migrate text generation, streaming, messages, tools, structured output, and error handling.
5. Migrate audio, embeddings, images, and model listing.
6. Run typecheck, unit tests, and lint on every modified workspace. Every error from the migration must be resolved before finishing.

## Migration rules

- Preserve existing user-facing behavior and saved user configurations. If the app stores v0 wire messages or continuations on disk, version the new format and fall back to portable message projection when reading older records.
- Rewrite every custom `fetch(input, init)` wrapper to `(request: Request) => Promise<Response>`. If a custom `fetch` existed only to adapt a non-OpenAI endpoint (such as custom TTS), replace it with a custom `SpeechModel` or `LanguageModel` function.
- Update every `generateSpeech` caller: v1 returns `Promise<Blob>`, not `Promise<ArrayBuffer>`. Convert with `await blob.arrayBuffer()` when downstream audio code expects `ArrayBuffer`.
- Update every `tool()` definition: rename `parameters` to `inputSchema`, update `execute` context from `abortSignal` to `signal`, and set `strict: true` explicitly where strict schemas are required (v1 defaults `strict` to `false`).
- In browser or Electron renderer bundles that use `@xsai-ext/providers`, import from `@xsai-ext/providers/core` with explicit `protocols` and import individual `@xsai-ext/providers-data/<id>` modules instead of `/full`.
- Update `APICallError` checks to `HttpError.isInstance(error)` (`status`, `headers.get(...)`) and network error checks to `XSAIError.isInstance(error) && error.code === 'network-error'`.
- Keep images in tool results for `chat()`. It sends them in a user message after the tool messages, so remove any code that drops or moves tool result images for Chat Completions.
- Move `stop` to top-level `stopSequences` and `parallelToolCalls` to top-level `parallelToolCalls`. Keep `seed`, `frequencyPenalty`, `presencePenalty`, and `streamOptions` under `providerOptions.<adapter>`. Do not set a non-empty `stopSequences` for `responses()`.
- Pass per-request headers through the `headers` call option, or return them from `prepareStep`. Do not create a new model for each call only to change headers.
- Persist returned assistant messages unchanged, including `source` and every `providerMetadata`. Do not strip them to save space, because the adapter needs them to replay reasoning and item ids to the same endpoint.
- Read model list fields from `providerMetadata.models`: `created`, `ownedBy`, and gateway fields such as `context_length` under their original names. To type gateway fields, augment `ModelsEntryMetadata` from `@xsai/model`.
- Wrap v0-only ecosystem packages behind a thin v1 model adapter instead of blocking the migration on external upgrades.
- Replace every `role: 'developer'` message with `role: 'system'`. v1 has no `developer` role.
- Remove every top-level and `prepareStep` `instructions` option. Put the system prompt in a leading `system` message in `input`. For Responses only, use `providerOptions.responses.instructions` for the top-level Responses `instructions` field.
- Update `xsschema` calls: `validate` and the `Infer`/`InferIn` types are removed, so call `schema['~standard'].validate(value)` directly and use `Schema.InferOutput`/`Schema.InferInput`. For a `tool()` `inputSchema` whose library lacks Standard JSON Schema support, pass `await withJsonSchema(schema)`. `toJsonSchema` defaults to `mode: 'input'`. ArkType needs 2.1.28 or later, Sury needs 11.1 or later, and Valibot conversion needs `@valibot/to-json-schema` 1.5 or later.
- Keep `refusal` Parts and `providerMetadata.chat.reasoning_details` unchanged on replay. `messages()` sends a non-empty refusal as a text block, and `reasoning_details` can be one object or a list.
