# Provider Inference

`@proj-airi/provider-inference` owns runtime-neutral AIRI provider definitions.

Use this package to list built-in providers, create provider configuration schemas, and create provider instances. The package runs in Node.js and Browser runtimes.

Do not use this package for provider configuration persistence, Vue views, Pinia state, authentication, or Electron-native providers. Those concerns remain in `@proj-airi/stage-ui`.

## Use

```ts
import { getDefinedProvider, listProviders } from '@proj-airi/provider-inference'

const provider = getDefinedProvider('openai')
const providers = listProviders()
```

Browser-only definitions, such as Web Speech API, load in Node.js. Their availability hook returns `false` when the required Browser capability is absent.

The root entry exports Sherpaw model presets and a definition factory. Vite plugins can use `@proj-airi/provider-inference/sherpaw-transcription/models` to load only model metadata. The presets include stable IDs, languages, recognizer types, pinned revisions, and artifact URLs. Neither entry downloads or loads model files.

`createSherpawTranscriptionDefinition` owns recognition, Worker cleanup, and the first model choice.
The host supplies exposed models, a Worker URL, a fetch function, and the current interface language.
The host also reports whether it runs on mobile. Chinese and English default to X-ASR on desktop and Paraformer on mobile.
`stage-ui` supplies these resources and adds the Hearing settings view.

Use `@proj-airi/stage-ui` for saved provider configuration, Vue settings views, Pinia state, authentication, and Electron-native providers. Do not use this package to manage those application concerns.

## Verify

Run the package checks from the workspace root:

```text
pnpm -F @proj-airi/provider-inference typecheck
pnpm -F @proj-airi/provider-inference test:node
pnpm -F @proj-airi/provider-inference test:browser
pnpm -F @proj-airi/provider-inference build
```

## Generation protocols

OpenAI and OpenAI Compatible configurations accept `api: 'chat-completions' | 'responses'`. OpenAI defaults to `responses`. OpenAI Compatible defaults to `chat-completions`. Anthropic accepts `api: 'messages' | 'chat-completions'` and defaults to `messages`. Saved protocol choices take precedence. The provider settings page renders this field as an API protocol selector.

`ProviderDefinition` owns configuration and instance creation. `getGenerationProvider(instance)` adapts SDK Chat instances at that boundary.
`GenerationProvider.generation(model, options)` selects a protocol and returns its request configuration.
Core-agent receives this single interface and projects context directly into the selected protocol.
Protocol defaults and native tools remain provider-owned policy. The validation probe uses the selected protocol.
`generationProtocolDefinitions` owns the display metadata for every protocol.
Provider schemas use `generationProtocolOptions` to keep selector labels consistent.
Adding a protocol requires a request type and a matching metadata entry. TypeScript reports an incomplete registry or provider request switch.

```ts
const definition = getDefinedProvider('openai')
const provider = await definition.createProvider({
  apiKey: 'your-key',
  api: 'responses',
})
```

User-configured providers send Responses requests directly to their configured endpoint with their own API key. They do not require AIRI backend changes or Flux billing.
The official provider defaults to Responses and lets the user select Chat Completions.

OpenAI has a `webSearch` switch, disabled by default. The selected protocol must be Responses.
Explicitly enabling search sends the hosted tool on the official OpenAI endpoint. The provider validates model support.
Custom endpoints do not inherit this tool declaration. Model names never determine search support.
Search uses the configured OpenAI key and does not require an AIRI login or Tavily key.

## Model metadata

OpenAI and OpenRouter use their provider-specific [model-bank](https://github.com/lobehub/lobehub/tree/canary/packages/model-bank) catalogs.
The endpoint model list remains authoritative for availability. Catalog data only enriches exact model IDs on the matching endpoint.
Custom endpoints receive no metadata from official routes. There is no separate online catalog request or cache.
Upgrade the pinned model-bank dependency to refresh metadata.

`ModelInfo.metadata` uses model-bank's exported `AIChatModelCard` contract for abilities, settings, and pricing.
Currency and fixed, tiered, or lookup pricing remain intact. Catalog prices are advisory data, not Flux billing quotes.
Reported search abilities do not select a native tool implementation.

Generation validation uses the configured model before consulting the endpoint model list.

## Thinking controls

`capabilities.chat.reasoning.of(model, config)` returns the thinking choices of a model: effort levels, `disabled`, or `enabled`, with the default of the model.
The provider reads the saved config. A protocol without thinking controls lists no choices, and a thinking mode of the provider names the default.
`catalogReasoning` reads them from the pinned `@xsai-ext/providers-data` catalog. Its options add levels for budget models and choices for unlisted models.
`resolveReasoning` maps a requested choice to one that the model accepts. `disabled` becomes the lowest level on a model that always thinks.
A provider without `reasoning` sends requests without a thinking field.

Claude gets levels on the Messages API, for a model with a default effort or with effort levels and no token budget in the catalog.
A chosen level sends `output_config.effort` and adaptive thinking with `display: 'summarized'`. `disabled` sends `thinking: { type: 'disabled' }`.
`fitRequest` applies the catalog entry of the model: the output limit, tools without `strict`, and the tool choices and sampling settings that the model accepts.
A request leaves out the thinking of earlier turns, because the system prompt of AIRI changes between turns.
A thinking block that fails the [prefix check](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks) inside a turn gets one retry with `drop_block`.
Messages requests of Anthropic and Anthropic Compatible use [prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) with the default five-minute lifetime.
`markCacheBreakpoints` puts one breakpoint after the system prompt and one on the last text before the current turn.
The request-level `cache_control` covers the steps of the current turn.
The current turn gets no breakpoint of its own, because its runtime context and its thinking change in the next turn.

## Fish Audio speech

`fish-audio-speech` uses the Fish Audio key of the user through an [unspeech](https://github.com/moeru-ai/unspeech) endpoint with the `fishaudio` backend.
A request sends the model as `fishaudio/<model>` and the voice as a Fish Audio voice ID. `extra_body.latency` is `low`, `balanced`, or `normal`.

The voice catalog lists only the voices of the account, including cloned voices. The public library is too large for a selector.

To use a public voice:

1. Open Settings → Providers → Fish Audio.
2. Paste the ID from the voice page on fish.audio into Voice ID.
3. Open Settings → Modules → Speech, and select Fish Audio.

Replies use the model and the voice of the provider page until the Speech module selects others.
While Fish Audio is the selected speech provider, a change on the provider page also changes the Speech module.

## OpenRouter speech

The speech provider discovers dedicated speech and supported chat-audio models with one request to `models?output_modalities=speech,audio`.
Dedicated speech models use `/audio/speech`. The discovered output modalities and endpoint declarations determine their route.
The chat adapter supports `openai/gpt-audio` and `openai/gpt-audio-mini` when discovery confirms audio output and a chat endpoint.
Other audio models, including Lyria music models, need a separate encoding and speech contract before this adapter can support them.

Voice discovery uses the selected model's `supported_voices`.
As supported policy, the two OpenAI chat-audio models retain their 13 voices when this field is absent or null.
An explicit empty list remains empty. Dedicated speech models never inherit the OpenAI list.
For Fish models without listed voices, select the model in Settings → Modules → Speech.
Enter its voice ID in Voice Name.
The existing manual control appears when the voice catalog is empty. An empty catalog does not select a provider default.
The Speech module restores a saved custom voice after discovery confirms an empty catalog for the saved OpenRouter model.

MP3 responses retain their original bytes.
The documented HeyGen models use mono signed PCM16 LE at 44.1 kHz, and the documented Gemini models use 24 kHz.
The adapter wraps these raw samples in WAV and preserves responses that already contain a WAV file.
Unknown raw PCM encodings fail instead of receiving an assumed sample rate.
The format table follows the [OpenRouter TTS contract](https://openrouter.ai/docs/guides/overview/multimodal/tts),
[HeyGen encoding contract](https://developers.heygen.com/docs/voices/heygen-voice-speech#output-format),
and [Gemini encoding contract](https://ai.google.dev/gemini-api/docs/speech-generation#audio-output-formats).

Each provider instance owns its catalog for one API root and key. Model-list requests refresh it.
Speech segments reuse known models and refresh a missing model, including models found by a temporary dropdown discovery instance.
A successful, validated response replaces the entire catalog, including when it contains no models.
Failed or canceled discovery leaves the last successful catalog unchanged and reports the error to the caller.
The chat adapter accepts the xsAI WAV option and requires the stream's `[DONE]` marker before returning audio.

## OpenAI speech

OpenAI shuts down `tts-1`, `tts-1-hd`, and `gpt-4o-mini-tts` on 2027-01-06. Their replacement, `gpt-realtime-2.1-mini`, only runs on the Realtime WebSocket API.
The OpenAI speech provider reads the text through one out-of-band Realtime response. It returns 24 kHz PCM16 mono audio in a WAV file.

As supported policy, a saved shut-down model id resolves to `gpt-realtime-2.1-mini` when speech runs.
Provider settings, speech module selections, and character cards all store this id. The resolver covers each of them without a stored-data migration.
The voice list also names the shut-down ids, so a saved selection keeps its voices.
This mapping follows the replacement that the [OpenAI deprecations page](https://developers.openai.com/api/docs/deprecations) gives.

Realtime has 10 built-in voices. `fable`, `nova`, and `onyx` fail with a message that lists the available voices.
A saved speed outside 0.25 to 1.5 is clamped to that range.
The model can change words when it reads. The [OpenAI text-to-speech guide](https://developers.openai.com/api/docs/guides/text-to-speech#generate-speech-with-realtime) notes this.
