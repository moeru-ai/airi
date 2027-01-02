# Stage UI

Shared core for stage

## MCP tool exposure

The Desktop Host exposes the four stable Agent entrypoints (`computer_observe`, `computer_act`, `computer_verify`, and `terminal_exec`) as Direct before a user override. It keeps extensions behind the existing MCP discovery and call tools.
A service support label does not add a tool to this catalog. A user configuration can change the catalog after this default.
Direct calls use the same Main request binding, approval, cancellation, execution slot and settlement path.
Exposure metadata grants no execution permission. External server metadata cannot opt into the Desktop Host's Direct policy.
The Host rejects disabled bundled Desktop tools even when a caller invokes them through MCP directly.
Unadmitted native AUV tools are absent from normal Chat registration. Their Main observation gates remain closed.

The generic `builtIn_mcpListTools` and `builtIn_mcpCallTool` proxies are off by default in `createMcpTools`. The Host selects their exposure with the `proxy` option.
With `proxy: 'active'`, the model receives both proxies in each normal chat. With `proxy: 'explicit'`, a request must select them.
If an external MCP server is connected, the desktop app registers both proxies with `proxy: 'active'`. Without an external server, it registers neither proxy.

The desktop app passes the external server names in `proxyServers`. The proxies refuse a call to the bundled Computer Use server and return `failed_before_dispatch`.
The Host refuses a call to an external tool that the user disabled. Other external calls run without an approval step.

`builtIn_mcpListTools` returns the live catalog. Supply an exact `name` for one current schema, or null for the full catalog.
Registration descriptions contain server counts instead of every tool name. A discovery timeout leaves live discovery available.
MCP schemas retain optional arguments. Direct definitions use non-strict provider schemas and retain server validation.

If cancellation precedes the call to `runtime.callTool`, Stage reports `failed_before_dispatch`.
If `runtime.callTool` throws, Stage reports `outcome_unknown`, even on cancellation.
A Host reply keeps its reported outcome. Before you repeat an uncertain action, inspect the current state.

`projectMcpCatalogHistory` keeps fresh discovery results intact for the next decision.
Later request copies omit old schemas while retaining tool names, descriptions, identities and result links.
The projection marks historical catalogs as snapshots and points to live schema discovery.
It updates both portable output and correlated native continuation output. Stored history, generation records and unrelated provider fields remain intact.
Failed results and other tools never enter this projection. Compact receives the projected copy and retains its existing scheduling modes.

## Approval cards

A tool can ask the owner before it makes a change. The chat shows the request on an approval card.
The tool waits for the decision. Then the reply continues in the same turn.

To add an approval to a tool:

1. Check the input first. If the input does not fit, return `approvalProblems(problems)`. The owner then sees no card,
   and the call shows as a row of its tool call group.
2. Build an `ApprovalRequest`. It has a `kind`, the i18n keys of the head and the buttons, and the units.
   The owner can keep or leave out each unit, for example one memory entry.
3. Call `requestApproval(toolCallId, request, abortSignal)`. It resolves with the decision. It resolves undefined when the run stops.
4. Make the change for the kept units. `keptUnits(decision, count)` gives their indexes.
   Check again that the change still fits, because the owner can change the data while the card waits.
5. Return `approvalSettled(toolCallId, decision, done)`. The model reads the decision. The card reads the request and the decision from this result.
   Before each request, `projectApprovalHistory` reduces this result to `status`, `note`, and `decision` for the model.
   The stored result keeps the request and the batch for the card.
6. Add the tool name to `builtinApprovalTools` in `approval-tools.ts`.

The texts of a request are i18n keys with params, so a card in the history follows the locale.
Write each key in full in a field that ends with `Key`, such as `textKey`. Then `pnpm i18n:check` finds it.
A result keeps its keys, so keep a key in the locale files after a release uses it. A card skips a text whose key is gone.
A param can be a plain value, another text, a date (`{ date }`), a time of day (`{ time }`), or a list of words (`{ list }`).
Plain strings show as they are. Use them for the words of the owner or the model.
A row can show `fields`: each label is a text, and it sits in a light column beside its value. A value is a param.

The calls of one kind that wait at the same time share one card, for example the calls of one model step.
A call of a later step starts a new card. Each call gets its own decision.
A result that is not an approval, such as an older result of the tool, shows as a row of the tool call group.

The card is for changes inside the app, for example memories and recipes. The decision goes between windows as eventa events on a broadcast channel.
Any page of the app origin can use that channel, also a plugin frame.
The Desktop Host also shows its Terminal and Computer Use approvals on this card. `apps/stage-tamagotchi/README.md` describes them.
It calls `requestLocalApproval`, so each window keeps its host card to itself, and the decision goes to Main over IPC.

## Recipe cards

A recipe can bring cards. Each card is a card script in the module of the recipe. It runs in QuickJS and draws its own HTML and SVG elements, which the host reads through an allow-list. The tag `card` gives it the frame of the other cards, and `icon` gives it a Tabler icon. `docs/ai/adr/2026-12-15-bubble-cards.md` gives the full contract.

The chat offers these tools while a usable recipe brings cards or tools:

- `builtIn_showPart` shows a new part that a card of a recipe draws.
- `builtIn_cardEvent` sends an event to the latest card of a kind in the conversation. The card script changes the part in place, so a game keeps one board.
- `recipe_<n>_<name>` runs a tool that the module of a recipe exports in `tools`. It computes in QuickJS and returns JSON.

A card can ask the character through the effect `ask`, fetch through `fetch`, open or save a file through `open` and `save`, and set a timer through `wake`. The recipe must declare the capabilities `model`, `network`, `files`, and, for a timer that repeats, `timers`. A use of `model`, `network`, or `timers` asks the owner first unless the owner turned the asking off. An ask of an event that the model sends in its turn goes back to that model, so it makes no call and asks the owner nothing.

`useCardRuntimeStore` (`stores/chat/card-runtime.ts`) owns every part of a recipe card in the chat. It runs the events in the one context that holds `card-timers`, keeps the timers, and holds the asks and the fetches, also while no window shows the part. The view only draws the part and sends the events of the hand. A part takes events until its card ends it. A press of the owner allows one ask, one fetch, and one report in the events that follow it, and without a press a part makes each kind of call at most once a minute.

A card that sets `standalone` can leave the chat for a window of its own. An app with windows provides `cardWindowsKey` (`libs/bubble-cards/card-windows.ts`), and the replies then show the button under the card. `useCardViewsStore` (`stores/chat/card-views.ts`) keeps one view of each card for all windows of the profile, for example the open tab or words that are not sent yet. An app calls its `keep` in the one window that lives as long as the app. The parts of a card read and write it with `useCardView` (`libs/cards/view-state.ts`). A view stays in memory until the app quits or the owner deletes the reply.

The timers live in the ledger of the timers of the local profile (`libs/bubble-cards/card-ledger.ts`, saved by `database/repos/card-ledger.repo.ts`), so a restart, an archived chat, or a deleted chat does not stop them. The ledger also keeps the questions that wait for the owner, the work of the cards, and the budgets of presses, and each change of it is one transaction. `CardTimerScheduler` (`libs/bubble-cards/card-timer-scheduler.ts`) runs the ledger, in the chat and in a preview alike, and `CardTimerOwner` (`stores/chat/card-timer-owner.ts`) says which window runs it. A part records the ledger that runs it, so a part that sync brings from another device only shows. One context runs them and the parts of the cards: the one that the coordination of the windows gives the actions of the speech player to. It holds the role `card-timers`, and the events of cards, the answers of the owner, and the writes and the stops of timers go to that role. When the part of a timer is gone, a new part of the card shows in the conversation that the character uses now and goes on from the last state of the old part. A timer that repeats waits for the capability `timers`.

The Recipes page opens a page of every timer, where the owner stops a timer, removes a stalled one, and allows the repeating timers of each recipe. In the chat, `builtIn_listTimers` shows the timers as a card, and `builtIn_stopTimer` stops one with the other timers of its chain (`tools/card-timers.ts`). A recipe in its own session reaches only its own timers.

## Recipe signatures

AIRI Cloud signs a recipe for its author. The author, the version, and the license of a signed recipe travel in the recipe file, and each client verifies them on the device. `docs/ai/adr/2026-12-31-recipe-signatures.md` gives the format and the rules for a client.

- `libs/recipe-signature` holds the content hash, the verification, and the trusted keys. It sends no request.
- `RecipeSigningCloud` (`libs/recipe-signing-cloud.ts`) owns the signing routes of Cloud: the requests, their session, the request ids, and the meaning of each answer.
- `useRecipeSignaturesStore` (`stores/recipe-signatures.ts`) decides when the client asks Cloud and what it does with an answer. It signs, renews a signature after a key leaked, and keeps the nicknames of authors. Everyone who needs a renewal of one token shares one request.
- `useRecipesStore().blocked` has the recipes that the stored list covers. `usable` leaves them out, so they do not run. The list also holds offline and after a sign-out.
- `useRecipesStore().scriptOf()` gives the code of a recipe that runs now. It is the one way to the code for tools, manuals, and parts in the chat.
- `loadRecipeCards()` gives the code of a preview. A preview of a stored recipe follows the block of that recipe. An approval card passes the version that it shows in `shown`.
- Each `CardScript` asks `mayRun` before each run of its code, so a script that someone still holds stops with its recipe.
- `recipesRepo.accept()` and `recipesRepo.restore()` compare what they save with the list, inside the write.
- `useRecipeSignatures()` (`composables/use-recipe-signatures.ts`) gives a page the result for each recipe that it shows.
- `recipeFileOf()` writes the signature into the file only while the recipe has the content that its author signed, and the client does not know the signature to be false.

The Cloud flag `recipe-signatures` shows the signatures.

### Public keys

The Vite plugin `recipeSigningKeys()` (`vite/recipe-signing-keys.ts`) puts the public keys into the client. It asks the Cloud of `VITE_CLOUD_URL` at the start of each build, so a build needs access to that origin. The address comes from the environment of the process or from the `.env` files of the app. For a Web build with `VITE_AUTH_MODE=bff`, set it to the value of `UPSTREAM_CLOUD_URL`. Each app that shows the settings pages needs the plugin. A client without keys verifies nothing, so it shows no signatures.

## Account usage

`FluxUsagePanel` loads and displays account summaries and activity. Its details link opens the separate usage page.
`FluxUsageHistory` displays ledger entries and owns pagination. Both components cancel pending requests when they unmount.

## Optional modules

Provider lists expose `None` for optional features. Switches control module activation.
Consciousness remains required. Minecraft runs as an external service and keeps its own lifecycle.

Hearing, Speech, and Vision persist their enable states separately from provider and model selections.
Disabling these modules preserves credentials and selections. Re-enabling restores their use.
Their synchronized stores replicate the enable states across desktop windows.
Hearing cancels active transcription and rejects results from its previous enabled period.
The voice host also stops listening and dictation. Text chat can continue without transcribing stored recordings.
Disabling Speech stops its producers and playback. Text generation and tool work continue until the chat turn ends.

## OpenAI image generation

In Settings > Modules > Artistry, select OpenAI GPT Image and enter its separate image API key.
The default model is `gpt-image-2.6-sunburst`. The model and API base URL are editable.
The base URL includes the API prefix, for example `https://api.openai.com/v1/` or `https://example.com/openai/v1/`.
Both trailing-slash forms preserve the full gateway path.
Click a provider card to select it. Use its configuration button to open settings without changing the selection.
Default width and height are optional. Leave both blank for automatic sizing.
For custom sizes, use multiples of 16 up to 3840 pixels per edge.
Keep the aspect ratio between 1:3 and 3:1 and the pixel count between 655,360 and 8,294,400.
Click **Save dimensions** to apply the pair. Invalid edits stay in the form and do not change the saved configuration.
The `image_journal` tool accepts `width` and `height` together to override defaults for one request, including a retry.
Blank dimensions omit `size` from generation and editing requests, so the upstream service chooses the size.
Dimensions in an individual request override the complete default size.
Character cards can select this provider and override the model through their Artistry settings.
OpenAI uses its image model setting when the card has no model override. Switching providers preserves the previous generic model.

The desktop Artistry runtime uses `POST images/generations` for text prompts and `POST images/edits` for source images.
Generation sends JSON. Editing sends multipart form data with a PNG, JPEG, or WebP image.
Requests select PNG output and read `data[].b64_json`. They omit the unsupported `response_format` parameter.
Existing image journals and Artistry widgets display the results.
The existing Artistry bridge polls for results every two seconds.
This provider uses the desktop Artistry bridge. It does not add a browser image-generation runtime.

API contracts: [generation](https://developers.openai.com/api/reference/resources/images/methods/generate),
[editing](https://developers.openai.com/api/reference/resources/images/methods/edit),
and [default model](https://developers.openai.com/api/docs/models/gpt-image-2.6-sunburst).

## Experimental features

Conversation Compact starts Off. Enable its local experiment and select Synchronous or Background to summarize older observations.
The soft byte estimate only schedules compaction. Off mode and failed summaries still send the request to the provider, which decides whether it fits.
Background compaction never pauses a request; Synchronous waits only for a summary started at the soft threshold. Disabling Compact invalidates summaries without cancelling tool execution.

Register flags in `libs/feature-flags.ts`. Read their state through `useFeatureFlagsStore().isEnabled(key)`.
Set `availability` to `local` or `cloud`. Local flags expose device switches without Cloud access.
Cloud decides whether each granted Cloud flag allows account opt-in or uses direct control. Client registrations do not duplicate this mode.
`cloud-opt-in` flags expose switches only after Cloud grants access to a verified account. They start disabled and retain choices per account on this device.
`cloud-controlled` flags follow Cloud grants directly and never expose a switch.
Missing Cloud grants disable Cloud features. Refresh failures and account changes clear grants, not local choices.
`useCloudFetch()` in `composables/cloud.ts` shares the Cloud origin and authenticated fetch boundary. The store reads `GET /v1/feature-flags` with `client` (`web`, `desktop`, or `mobile`) and, on desktop and mobile builds, the normalized SemVer `clientVersion`.
Set `VITE_CLOUD_URL` for a custom Cloud origin. Deploy its migration and API before the client.
Keep authorization checks on the server.

## Notifications

Notifications are private messages from AIRI Cloud to the signed-in account. Code and API names use `inbox`.
`useInboxStore()` in `stores/inbox.ts` owns the unread count, the loaded pages, and the read actions for one window.
The store reads the count at sign-in, on window focus, and every 5 minutes. A list loads only when a panel opens.
Opening a message marks it read. The count changes at once and rolls back if Cloud rejects the write.
Sign-out and account changes clear all state. Responses from the old session are dropped.
Requests use the generated `@proj-airi/cloud-client` functions with `authedFetch`, so a 401 refreshes the token once.
The store keeps only kinds that `inbox-presentation.ts` can render. It skips unknown kinds and invalid params.
Entry points: the web account menu opens `InboxPopover` anchored to the account pill.
The mobile menu opens `InboxDrawer` as a sub-panel with a back button. The Electron island shows `InboxPanel` in place.
Entry points show nothing while the user is signed out. Announcements are a separate public surface.

## Announcements

Announcements are public Cloud messages for all users on a stage surface.
`useAnnouncements(client, locale, options)` in `composables/announcements.ts` reads `GET /v1/announcements` through `getCloudUrl()` without credentials, forwarding an optional normalized SemVer `clientVersion` query parameter when provided (`null` pauses the initial request while an async host such as Electron IPC resolves the installed app version).
The composable validates each entry and resolves relative cover paths against the Cloud base URL, including the Web BFF `/cloud` prefix.
It polls every minute and filters expired entries every second.
Locale or client changes abort in-flight requests and clear previous entries. Refresh failures clear stale entries.

`StageAnnouncements` displays active announcements and reports active count and unread status to its host menu.
Host menus show an unread dot until the user views every active announcement.
An active announcement with `autoOpen: true` opens automatically once until the user views or closes it.
`useAnnouncementReadState` syncs read IDs through Cloud (`GET` and `POST /v1/announcements/reads`) for signed-in accounts and falls back to local storage for guests.
Stage Web mounts `StageAnnouncements` only while the `cloud-announcements` Cloud feature flag is enabled, so disabled clients do not poll Cloud.

Desktop Web places the announcement entry inside the account dropdown menu (`HeaderAvatar`) with `presentation="modal"` and `hide-trigger`.
Selecting the entry opens a centered translucent dialog with a sidebar list for multiple entries and a single column for one entry.
Mobile Web places the announcement entry inside the mobile menu drawer (`MobileSettingsDrawer`) with `presentation="drawer"` and `hide-trigger`, so the stage header stays uncluttered.
`StageAnnouncements` emits `announcement_viewed` (with `trigger: 'auto' | 'manual' | 'switch'`) and `announcement_action_clicked` through `useAnalytics()`. Reach denominators come from existing `app_loaded` events instead of passive delivery events.

## Message times

Chat history shows a centered timestamp before the first dated message and after five minutes without a message.
Timestamps use stored message times, the interface locale, and the device timezone. Messages without valid timestamps have no separator.
Today's separators show only the time. Yesterday and the day before use relative labels.
Older separators show the month and day. Dates outside the current year also show the year.
Click a separator to toggle its full date and time. Relative labels refresh every minute while the history is open.
`date-fns` handles calendar comparisons and localized formatting through `intlFormat` and `intlFormatDistance`.
The session list displays and sorts by the latest valid user or assistant message timestamp.
Sessions without dated conversation messages use their creation time. Loading messages updates the list from the stored history.
Saving or synchronizing a session does not change its displayed activity time unless its messages change.

## Startup progress

`useStartupResourcesStore` records each resource as queued, loading, ready, failed, or skipped.
The apps register the complete resource list before work starts. Their startup flows report each module's result through the store.
The app roots reset the store before registration. This also stops an old load from updating a new registration after hot reload.
`StartupOverlay` reads the store and shows splash, progress, or an error with a retry action.
`useStartupResourceTimeout` fails a resource that stays loading past its deadline. Web and Pocket apply it to character model loading.
The optional Mods server connects outside the tracked startup work. Its connection does not block onboarding.
Each app's HTML shows the first splash before Vue mounts. CSS hides it when Vue renders into `#app`.
The home page reports when its character model is ready or fails. A failed model keeps the overlay visible.
If the model fails, the user can retry the app or continue without a character.
The overlay emits `finished` when all resources are ready. Apps open onboarding at that point.

## Voice integration

The audio host owns one VoiceController and one shared microphone input.
Other windows send Eventa commands and render snapshots. They do not create competing capture or playback runtimes.
Consumers subscribe to the microphone input with their own abort signal. The last subscriber to leave releases the device.

- `useVoiceStore` owns application routing, drafts, responses, and host command registration.
- `useVoiceController` binds public controller state to Vue and moves the controller to the input of the selected device.
- `useVoiceInput` maps hold and release controls to host commands.
- `VoiceInputButton` is the voice control of the desktop app composers. Click it to start, and click again to stop. Hover or right-click it for the mode, Auto send, the microphone, and continuous listening. Its status bar shows the waveform and time, and keeps a voice message that waits to be sent. Dictation writes its live transcript into the composer text and creates no voice draft.
- `ChatComposerVoiceInput` is the microphone inside the web and mobile composer text field. A tap acts on the mode. A long press or a right-click opens a menu with the mode and Auto send. Other Hearing options are in settings.
  - Dictation, the default: a tap records. The microphone becomes a neutral stop button in place, and the waveform and time fill the host area beside it. A second tap puts the text into the composer, or sends it with Auto send.
  - Walkie-talkie: a tap turns the field into a hold-to-talk bar. A release ends the speech. A drag up before the release cancels it.
  - Voice message: a tap records audio. A second tap sends it with Auto send, or keeps it for the send button.
- `ChatComposerAddMenu` is the `+` button of the web and mobile composers. It attaches images or starts a voice call.
- `VoicePresence` shows live speech, editable drafts, and the sent text. The desktop app inlay window and the web composers share it. A window host adds its own Escape shortcut, hit testing, and position through `shownChange` and the exposed `dismiss`.
- `useVoiceCallStore` owns a voice call. A call is continuous listening that the user starts. It starts an input on speech in every input mode and sends each input at once, so it never keeps a draft. Mute keeps the microphone open, cancels the speech that is captured now, and starts no input: no voice activity input, no Push to Talk hold, and no wake. A call ends when Hearing turns off or loses its transcription provider. An input that began during a call is sent at once, also when it finishes after the hang-up. The microphone switch in Hearing closes the microphone for every feature, so a call does not start while it is off, and turning it off ends the call. `VoiceCallCapsule` is the call UI of every layout. It shows at the top of the page for the whole call, with the hang-up button, the time, and a fading waveform. Only its hang-up button ends the call. The composer shows the mute button in place of the microphone during a call.
- `useVoiceMessagesStore` owns voice message recordings and their attachment submission.
- Hearing selects providers and converts captured PCM to each provider's upload format. It does not open the microphone.
- Speech preserves existing chunked synthesis and bidirectional provider output.
- `createVoiceRephrasePlugin` rewrites final transcripts with a chat model through a checked transcript patch. The raw text stays in the transcript history. Each segment gets its own rewrite, so segment boundaries stay for later speaker labels. A reply with another segment count leaves the text unchanged.
- `createVoiceEndJudgePlugin` ends a paused input early when a chat model reads its transcript as a finished message. The model is the rephrase model, or the chat model when no rephrase provider is set.
- `createSpeakerEvidencePlugin` compares each automatic input with the owner's voiceprint while Speaker recognition is on. It writes the mean cosine of the speech as speaker evidence, and the IO trace of the input records it. It never changes an input, and the chat prompt does not include it.

A pause of 1.2 seconds can end an input. With the end judge on, which is the default, the voice activity silence limit grows by 3 seconds.
The judge then ends a finished message at the pause, and an unfinished one waits for the speaker to continue.
A failed or slow judgement never blocks new speech. Without the end judge, the 1.2-second pause ends every input.

The host snapshot carries the corrected transcript segments of the active input. `VoiceDrafts` is the draft composer inside `VoicePresence`. It shows them as the continuation of the draft, in one paragraph. The paragraph is read-only while speech is transcribed, and becomes the editable draft when the speech settles. Final text uses the body color. Pending text uses the theme color at a lower opacity, and the newest pending segment uses full opacity.
A draft that the host is sending stays hidden. Drafts of other conversations show as named chips. `VoiceDrafts` emits `presence`, so a host can react when it shows nothing, for example after a send or a discard.
Rephrasing is on by default. A failure or a 10-second timeout submits the provider text.

A recording is sent only when its control asks for it with `finish` and `send: true`, or with an explicit `send`. A failed send keeps the recording and its message identity, so the control can send it again or discard it.
While a control records or dictates, the host publishes the microphone level on `voiceInputLevel`.
Native audio requires declared model support and Chat Completions. Other models transcribe the recording with the configured Hearing provider.
Each model request makes this decision again. A tool step that changes the model also changes the audio projection.
Local history keeps the audio and cached transcription. Audio turns remain local because cloud text records cannot preserve their media.

### Hearing input mode

The Hearing store keeps `inputMode`. The microphone switch (`useSettingsAudioDevice().enabled`) turns the selected mode on or off.

- `always-on` keeps the microphone open and runs voice activity detection. This is the default.
- `push-to-talk` starts a speech input only while the user holds a key. The microphone opens only during the hold.
- `wake-word` keeps the microphone open and runs voice activity detection and wake word detection. Only a wake starts an input.

`startsInputOnSpeech(mode)` decides if VAD alone starts an input. In `wake-word` mode, the voice store's speech target is undefined.
`SileroVad` (`workers/vad/silero-vad`) runs the VAD model in a Worker of its own, so the inference of each 32 ms window does not block the Stage render on the main thread.
Wake word detection runs in every mode that listens continuously. In `always-on` mode, a wake also moves the input to the matched character's session.
The voice host publishes the detector preparation in its snapshot as `wakeWords`, so a settings window can show it.

Each stage page calls `useVoiceListening` once. It is the one place that starts or stops continuous listening.
A voice call always listens. Disposing the scope also ends the call, because the stage page that listens shows the call controls. Outside a call, the `continuous` option decides if the input mode can listen. The web and Pocket stages turn it off on small screens, because they have no control for it there. The microphone settings store reads the same decision as `continuousAllowed`, so the listening preference does not hold the microphone open there either. `HearingConfig` then hides the input mode and the microphone switch outside the desktop app.
`listensContinuously(mode)` in `stores/modules/hearing.ts` decides which modes run detection and keep the microphone open.
To add a mode, extend `HearingInputMode`, `listensContinuously`, `startsInputOnSpeech`, and `useVoiceListening`.

`useVoicePushToTalk` connects a hold to `voice.beginManual`. The press captures the supplied session or the active local session. A session switch during the hold leaves that target unchanged.
`useVoiceHold` owns the hold lifecycle: it ignores key repeats, cancels a tap shorter than 300 ms, and cancels on disable or disposal.
`useVoiceHoldKey` drives a hold with an in-page key, Space by default. It ignores text fields, controls, and modified keys, and cancels when the page loses focus.
The web stage uses Space. The desktop stage uses a configurable global shortcut.

Each host app declares whether it has a Push to Talk trigger. It provides `pushToTalkTriggerKey` from `composables/push-to-talk-trigger` at the app level.
Without a provider, the host has no trigger. The input mode selector of `HearingConfig` then disables the Push to Talk option.
If the saved mode is already `push-to-talk` on such a host, listening stays off. `HearingConfig` and the voice button menu show a warning.
`HearingConfig` is used on the Hearing overview page and in the Hearing dialogs. It asks for microphone permission only when the user turns the microphone switch on.
The mode does not fall back to `always-on`, because that opens the microphone all the time.

| Host | Trigger |
| --- | --- |
| stage-tamagotchi | Yes. All windows share one app, so the settings window offers the mode too. |
| stage-web | Only with a fine pointer, `(any-pointer: fine)`. Space is the only trigger, and no Web API reports a hardware keyboard. |
| stage-pocket, stage-tamagotchi-kirie | No. They provide nothing. |

### Wake words

`useWakeWordsStore` validates pronunciations against a supplied model vocabulary and preserves them in exported character cards.
Its device-local catalog pauses unresolved pronunciation conflicts. `chooseOwner` activates the selected character's copy.
`setWords` returns conflicts for tools or settings to present. It does not invent a model or a keyword-management UI.

The `configure_wake_words` tool edits the wake words of the character that owns the turn's session.
It validates tokens against the pinned KWS vocabulary in `libs/voice/kws-model`. It returns `saved` with conflicts, or `rejected` with a reason.

`voice.startListening` runs the built-in KWS detection when the host passes no `detectWakeWord`.
`WakeWordDetector` listens to `useSettingsAudioDevice().unprocessedInput`, a second capture of the selected microphone without browser echo cancellation, noise suppression, or gain.
That processing changes the phones that the keyword model hears. The second capture opens only while the catalog has an active pronunciation.
The detector queues 100 ms batches of finite mono samples for a Sherpaw keyword spotter Worker. Sherpa-ONNX resamples them to the model rate.
Recognition does not wait for the Worker. The voice activity plugin collects a wake on its next window. A backlog over 1 second is dropped.
The plugin also passes its VAD result to the detector. A pause of 0.5 seconds starts a new spotter stream, because a stream that runs for minutes misses most calls.
Each keyword uses the search settings of `kwsSearch` and adds tone variants from `kwsToneVariants`. A variant changes the tone of one pinyin final, because a called name often changes its tone.
A match maps through the active catalog to `voice.resolveWakeTarget(characterId, signal)`. This selects a session without navigating the chat window.
Catalog changes rebuild the spotter keywords. A result after a stop or a keyword rebuild is discarded.

`useWakeWordDetectionStore().preparation` reports `unconfigured`, `preparing`, `ready`, or `error` for UI.
The model loads only when the catalog has a pronunciation for the pinned model. Until the model is ready, detection returns no wake.
While no listener runs, the preparation is `unconfigured`.

`useSpeakerTrackerStore` owns the voice host's Sherpaw speaker tracker Worker. `acquire` downloads the pinned CAM++ pack and starts the Worker on first use.
The tracker enrolls the saved voiceprint as speaker 0, and follows each change of it. `release` terminates the Worker.
`preparation` reports `idle`, `preparing`, `ready`, or `error` for UI. No feature acquires the tracker yet.

`useVoiceprintStore` keeps the voiceprint of the device owner in local storage. Only one person can enroll.
`useVoiceEnrollment` records one enrollment from the speech input of the calling window, keeps only the speech that Silero VAD finds, and saves the voiceprint.
The enrollment belongs to the calling component, so it ends when the component unmounts.
While it records, it holds a capture lease (`holdCaptureLease`). The voice host follows leases with `useVoiceCaptureLeaseStore`.
While a lease holds, the host begins no input and records no voice message. A new lease cancels the active input and keeps a voice message that records as a draft.
A lease that nobody renews ends after 3 seconds.

A host can pass its own `detectWakeWord` to `voice.startListening`. Then the built-in detection does not start.
The detector remains active during playback. A supplied `acceptSpeech` classifier can reject playback echo before admission.
The default policy allows barge-in when the browser reports echo cancellation. Without that support, automatic admission waits for playback to end.
Model selection, acoustic echo classification, and enrollment remain external integrations.

## Web search

Open **Settings → Modules → Web Search**, select **Tavily** or **DeepSeek**, enter that service's API key, and enable search.
Tavily is the default. Each service keeps its own device-local key when you switch services.
These credentials are independent of the chat provider. Any chat model that supports tool calls can use the selected search service.
Resetting settings clears both keys and restores Tavily with search disabled.

DeepSeek uses the [Search API](https://api-docs.deepseek.com/zh-cn/api/search/).
Queries accept 1–128 Unicode characters and support operators such as `site:` and `after:`.
The tool requests five results by default, with a maximum of ten. It uses summaries without fetching full pages.
Results retain source links and site icons in the existing search cards. Search requests time out after 15 seconds and stop when the turn stops.
An API error fails the tool call without switching services. Use another search service when your network cannot reach the selected endpoint.

## Chat sampling

In **Settings → Modules → Consciousness**, custom temperature and Top P are off
by default. Enable each parameter only when the selected model supports it.
Some models accept only one sampling parameter at a time.

Disabling a parameter keeps its slider value but omits it from chat requests.
Previously saved values remain disabled until the user enables them. Explicit
per-request overrides still take precedence over these settings.

## Chat thinking

In **Settings → Modules → Consciousness**, **Thinking** lists the levels that the selected model accepts.
The provider catalog gives the list. The choice belongs to the provider and model, and backups carry it.
**Model default** sends no choice. The model, or the thinking mode in the provider settings, decides. The option names that default level.
`consciousnessStore.reasoningOf(provider, model)` resolves the choices once. The settings page and each request read this result.
A model without its own choice uses the stored Thinking switch, mapped to the choices of the model. Off on a model that always thinks sends its lowest level.
On OpenRouter, Off on a model that the live catalog marks as `mandatory` leaves the thinking to the provider.

## Message receipts

`chatStore.submit` resolves when the chat stores the message. It returns the session and message IDs.
`chatStore.send` resolves when the reply ends.
A synced action fails after five minutes, and a reply can take longer. For a call from another window, use `submit`.
A reply that fails after the chat stores the message shows as an error message in the chat.
`chatStore.replyOf(receipt)` waits for the end of the turn. It returns the finished reply, which carries the turn id, or the error of the turn.

## Chat images

Web and Electron composers share image drafts and previews. They accept PNG,
JPEG, WebP, and GIF files up to 20 MB each, through file selection or paste.
Previews own their Object URLs. Session changes discard pending image reads.
Failed sends restore the draft through the shared composer.

Choose a provider and model in **Settings → Modules → Vision** and enable
**Use the vision model for chat images**. The vision model describes images before
the selected chat model replies. This flow runs when the chat provider does not
report image input for the selected model. Most providers do not report it.
Local history keeps the images. Provider prompts replace images with descriptions,
including images from earlier turns and retries. Cloud history currently stores only message text.
A failed read of an image in the current turn fails the send. The leader keeps a
failed read of an earlier image in memory for its session and vision selection,
so later turns do not read that image again.

**Use the vision model for tool images** applies the same flow to images that tools
return, such as `computer_use_read_image` screenshots and MCP image content. The
vision model reads each image when the tool runs, and a tool rerun reads it too.
While the vision model reads tool images, provider prompts replace stored tool
images with a short note. Stored history keeps the images.

Disable these options to send images directly to a chat model that supports them.
Without a configured vision model, images also go directly to the chat model.
Stage sends MCP images as image parts in tool results. The chat endpoint must support images in tool results.
Use this flow for chat attachments and tool images, not periodic screen capture.

## Character-card module settings

The settings of these modules have two sources:

- The module stores (`consciousness`, `vision`, `speech`) hold the global defaults. They hold nothing else.
- Each card stores the values of its character. An empty string means inherit.

`getModules(characterId)` of the card store resolves the two. Chat turns and speech output use it.
The activation of a card does not write the module stores.
See `docs/ai/adr/2026-11-11-module-defaults-and-character-values.md`.

Use `configureForAuthentication` for login and logout. It updates the global
defaults and does not save them into a card.
The module settings pages edit the global defaults. The character editor edits the values of one character.
Settings pages must not save cards from watchers: authentication and remote snapshots also trigger them.
The synchronization leader owns the card commands. Followers receive snapshots.

Models inherit only within the same provider. Voices also require the same
model. Selecting a vision provider on the vision page stores the catalog default
model of that provider as the default. A different provider without a model stays unconfigured rather than
receiving an unrelated model id. The editor requires a model for an explicit
chat or vision provider unless that model can be inherited safely.

Versions before this design kept the defaults in the `airi-card-module-defaults` key. The first start moves
them into the module stores one time. A selection that a user made on a module settings page in those versions
stays a value of the character that was active at that time.
A card has no None for speech. Its speech inherits the global speech setting or names a provider.
Versions before v0.12.0 copied the global speech setting into cards, and its unset value is `speech-noop`.
The card store reads a stored `speech-noop` as inheritance, so these cards speak after the user sets up speech.
A cleared card speech selection, for example after a provider reset, also inherits the global setting.
None stays an option of the global speech setting, and it turns speech off.

## Character sessions

Each chat session belongs to one character. A send reads the provider, model, and system prompt of that character, not the selected card.
Selecting another card while a turn waits in the queue does not change the turn.
Before each model request, the turn reads its character's settings again. A tool that edits the character changes the next request.
Each request rebuilds the analytics correlation headers for its provider.
Tool and content-array compatibility failures belong to the model of the failing request, not the first model of the turn.
Session resets and autonomous artistry hooks also use the session character.
Each concurrent turn owns its IO trace. `activeTurnSpan` points to the most recently started turn that is still running.

A tracer view reads spans from the source that `setIOTraceSource` sets. Without a source, as in stage-web, it reads
the spans of its own window and the spans that other windows broadcast.

Tamagotchi sets the IO trace hub of the main process as the source. Each window sends its ended spans to the hub.
The hub sends them to the disk recording and to open tracer views. When **Keep recent IO traces in memory** is on, the
hub also keeps the spans of the last 30 minutes, up to 5000. A tracer view that opens later shows them.

A spoken turn is one IO trace, from the wake word to playback:

- `Wake word` (KWS) is the root when a wake started the input. It covers the match and the session selection.
- `Voice input` is the root otherwise. It records the trigger (`control`, `speech`, or `wake-word`) and the outcome.
  `activeVoiceInputSpan` points to it while the input runs.
- Its children are `Voice activity detection` (one span for each speech segment), `Speech recognition`,
  `End of speech judgement`, and `Transcript rephrase`.
- The `Interaction turn` of the submission is also its child. The input ID is the turn ID, and `takeVoiceTurnParent`
  connects them. The turn holds the LLM, streaming control, TTS, and playback spans.
- A composer dictation returns its text to the composer, which sends it later under a new ID. The next turn of the
  same session within 60 seconds continues the dictation trace through `takeComposerVoiceParent`. This link is by
  session, so a typed turn that replaces discarded dictated text in that time also joins the dictation trace.

A typed turn starts its trace at `Interaction turn`.

## Button analytics

Register the shared plugin once in each Vue application:

```ts
import { trackButtonPlugin } from '@proj-airi/stage-ui/directives/track-button'

createApp(App)
  .use(trackButtonPlugin)
  .mount('#app')
```

Buttons that represent a product-analysis click intent can then declare a
typed event without wrapping their business handler:

```vue
<Button
  v-track-button="{ name: 'update_check_clicked', channel: selectedChannel }"
  @click="checkForUpdates()"
/>
```

Keep async outcomes, confirmed state changes, impressions, and lifecycle events
in their owning business flows instead of attaching them to the initial click.

## Histoire (UI storyboard)

https://histoire.dev/

```shell
pnpm -F @proj-airi/stage-ui run story:dev
```

Run the story tests in Chromium with Playwright installed.

```shell
pnpm -F @proj-airi/stage-ui run story:test
```

Histoire loads each matched story in Chromium before it runs tests.
Add stories with `onTest` to [the test configuration](histoire.test.config.ts).
Run `story:test-all` to diagnose collection across the full catalog.

Register an interaction with `onTest` from `histoire/client`.
Use `variant.id` to select a scenario and `canvas` to interact with that variant.
For example, the `interactive` variant in [Checkbox](src/components/form/checkbox/checkbox.story.vue) checks that the switch updates its bound value and accessibility state.
Keep storage, service and store tests in Vitest.

The **Misc → Swipe Actions** story renders one row with two start actions and three end actions. Its **Show labels** control switches between
text labels and surfaces that fill the available height. Use this story to
compare gesture presentation, not conversation storage behavior.

### Project structure

1. If a story is bound to a specific component, it can be placed beside the component in the `src` folder. e.g., `MyComponent.story.vue`
2. If a story is not bound to a specific component, then it should be placed in the `stories` folder. e.g., `MyStory.story.vue`

## Local Hearing with Sherpaw

Select **Sherpaw** in Hearing settings. Choose a language to see models that support it, then choose a model.
For a new Sherpaw configuration, the interface language sets the filter and selects a compatible model.
Chinese and English start with X-ASR on desktop and Paraformer on mobile Web or Stage Pocket.
An existing model selection stays in place. Choosing a language switches to a compatible model when needed.
The model detects one of its supported languages. Changing the model saves
the Provider configuration and replaces its runtime.
Each speech session currently owns a Worker, released when the session ends or is cancelled.

Hosts must enable `@proj-airi/vite-plugin-sherpaw` to expose model assets.
`provider-inference` owns recognition and Worker cleanup. `stage-ui` supplies model URLs, local asset fetching, the Worker URL, and the Hearing view.
The Provider is unavailable when the host does not include models.
Use this Provider for local streaming recognition without API credentials.
It requires Workers and WebAssembly. Web and Pocket store selected remote models in OPFS.
Desktop development stores selected models in the app user data directory.
Desktop releases bundle X-ASR and store other models in the user data directory.
Sherpaw settings show download state and let users install or remove remote models.
Use a remote Provider when model download size or local memory makes that unsuitable.
The existing VAD pipeline has separate model and runtime downloads.

`libs/inference/transformers-cache` manages the browser cache used by Transformers
and Kokoro. Sherpaw file pairs use the shared model asset repository.

### Compact Stage status

`HearingStatus` shows the shared, always-on microphone session. Place it above a
mobile composer or at the bottom of a desktop Stage. It reads local request
activity, microphone amplitude, the last transcript, and device or provider
errors.

`StatusCapsule` owns the capsule surface and expandable details. Its indicator
slot receives business content: Hearing owns the audio bars, while sign-in owns
its waiting and result icons. The shell has no request or microphone state. Its details
stay inside its layout bounds so Electron can include them in mouse hit testing.
`HearingStatus` uses the details slot to match chat error cards without adding
microphone failures to chat history.
The component supports reduced motion. Desktop users can enable Streamer mode in
General settings to hide these overlays without stopping microphone input or sign-in.
Streamer mode is off by default.

## Chat stickers

Open **Settings → Modules → Stickers**, then enable stickers. This preference is off by default and applies to this device.
Select a frequency: Occasionally, Sometimes, or Often. The default is Sometimes.
The frequency tells the character in the system prompt when a sticker fits, and the character decides in each reply.
The setting is stored as a percentage: 25, 50, or 75. A higher stored value reads as Often.
The model selects one catalog ID from the image names and emotion tags. No separate emotion classifier runs.
Each prepared or queued request retains its catalog, frequency, provider, and prompt.
No extra provider, API request, character card, or memory module is required.

### Manage the library

Import a PNG, JPG, WebP, or GIF image. Files must decode successfully and remain within 2 MB and 4096 × 4096 pixels.
Preview the image, enter a name with 1–80 characters, and select at least one emotion tag.
Each image can use several tags. Bundled and imported images use the same catalog format.
Edit any image's name or tags. Imported images also support replacement.
Deletion removes the entry from future catalogs. It does not remove images from existing or already prepared replies.
Unknown saved IDs display a translated placeholder and never become image URLs.

IndexedDB stores metadata and immutable image versions on this device.
A send reads only the metadata. If this read fails, the reply goes out without stickers, and the settings page shows the error.
Replacement creates a new image ID. Chat slices retain the ID selected when their request was prepared.
Deleted entries retain their images. Archived images use storage until the application's site data is cleared.
Web Locks serialize edits across renderer windows. BroadcastChannel signals refresh the local snapshots without transferring image bytes.
The toggle and frequency follow existing same-origin storage events. Reset restores these preferences without clearing the library.
Cloud chat sync transfers text only. Neither imported images nor sticker slices transfer to another device.
Runtime generation does not require an image service or image-generation model.

### Bundled artwork

The default pack contains twelve generated chibi reactions of AIRI's official blue-haired Live2D character.
See [artwork provenance](src/assets/stickers/README.md) for references, exact prompts, and inspection notes.
These are static assets. No runtime image-generation dependency is included.
The four development-only Fluent Emoji images are removed. No old-ID migration is included.

## Experimental task working sets (desktop)

The Windows desktop chat composer offers **Task working sets · Experimental** in a
private local chat. It is off by default. Enable it in an existing chat, create and
name a task, send typed text, then create or choose another task in that same chat.
Choose the first task again to resume. The visible chat remains a single unchanged
transcript. Only new, explicitly routed turns enter a task's provider context.
Turning the experiment off restores ordinary conversation behavior, which can
include the full chat again. It does not merge the task indexes.

This is an opt-in Stage slice, not an automatic task classifier. It supports private
stateless Chat Completions and Responses endpoints (for Responses, `store: false`),
owner text, validated image attachments, completed voice transcripts, and settled
textual tool receipts. A task image must be a verified local asset and the selected
request must support vision with image content; image-free fallback is not allowed.
Voice uses the exact previously completed transcript, not raw audio or another ASR call.
An unfinished recording can be sent after transcription finishes.

To move the current task to a different model, protocol, endpoint, or credential
configuration, select that route before submitting a **new turn**. This is a
fresh stateless request built from the task's own portable history. Opaque
reasoning, stored-response pointers and old provider call IDs do not move across
routes; locally regenerated call/result correlations preserve exact arguments and
textual receipts. Native continuation is only reused on the very same task and
versioned route (including an identity tag for the configured credentials and
headers). If a source round cannot be represented without its old provider,
or the route changes once a turn is in progress, the send pauses rather than
dropping evidence or replaying a tool.

Official/cloud or scene/recipe sessions, provider-managed tools and stored
Responses conversations, file/URL attachments, raw-audio inference, late voice
transcription, and historical retry/rerun/fork are outside this slice.
Tools must be selected normally; task history and the summary cannot grant a tool
or reuse an approval. Changing tasks does not change the Host's existing per-session
approval scope. For this slice, unrelated context registries, personalized
memory retrieval/recipe side effects and autonomous artist prompts are not fed
into the task request. Character identity and the actual current user send remain.

Only a task's fully stored, explicitly bound records enter its request. IDs and a
v1 Handoff pointer are persisted in a separate device-local key; no tool action,
execution state, receipt, or summary is saved in that pointer. On selection or
reload, Stage uses the bound owner's current session records and verifies the
whole selected prefix. Stable session and task identity, the explicitly selected
request route, and the raw message contents are checked; this does not validate repository HEAD or other
external tool state. A deleted, edited, or interrupted bound turn may pause that
task. Raw history is never rewritten by task switching. Another task can be chosen
after the foreground turn settles; there is no automatic retry. Leaving Web Locks
unavailable disables this experiment rather than falling back unsafely.

A foreground run holds a device-local writer lock. It records the pending owner
turn before dispatch. The marker clears after a settled assistant transcript,
or when an orderly stop/failure occurred before any local tool entered its
executor and no untracked tool left the device. Merely advertising a local tool
does not count as execution. Partial replies remain visible in the raw chat but
the task does not treat them as completed turns. Once a tool enters execution
(including waiting for pre-existing Host approval), stopping the foreground
stream does not certify that effects or approval rolled back; its task remains
paused without settled evidence. The provider adapter checks the live binding and the actual
serialized messages or input items again immediately before each fetch, including
a tool continuation. Switching discards the old task's disposable summary cache. Existing
background Compact can summarize older eligible observations for the selected task;
user goals and exact text call/results stay. Provider bounds are enforced when
there is a trusted exact count; no live-model quality or speedup is claimed.

### Exact task references and foreground priority

Open **Exact task references** inside the selected working set. Pick a short,
already completed text-only assistant reply and give it a key. Compact keeps
that original reply byte-for-byte as quoted task context, independently of
any model summary. It is not an external fact check, an execution receipt, or
authorization. The code does not guess which sentences are essential. A reply
with tools, opaque continuation or a transient/interrupted execution is not a
valid source.

Use the same key with a newer reply to correct a value, or revoke it. Referenced
source messages always remain in the original transcript, including previous
versions. They are no longer separately copied into the task's normal prompt
or subsequent summaries. Only the current version and revocations appear in
the exact context block. It does not erase an unrelated mention from user
messages or certify how a model interprets a quote. The bounded sidecar stores
the task-local keys, ordered source pointers and hashes, not another copy of
the replies. Reopening revalidates those pointers against the original local
history; a stale or missing source stops the scoped request. The feature
accepts up to eight keys, 24 changes, 2 KiB per source and 8 KiB of exact
reference data. It does not cut an oversized exact block, and a known context
overflow does not fall back to the shared chat.

A background summary waits until foreground chat work in this runtime has
settled, including tool follow-up streams. A new foreground send does not wait
for that summary; it asks the client to abort an already-running summary.
This is not GPU preemption: a provider may continue working or already have
its own queue. Summary attempts have bounded wait/run time and remain
disposable across restarts. Synchronous Compact keeps its existing behavior.

For Windows development, build workspace packages and run the desktop Stage as
usual. A controlled browser/provider fixture can validate isolation and local
reload without signing in or making a live provider call. This slice does not
migrate mixed legacy history, synchronize task handoffs between devices, or
support imported approval/workspace identity reconciliation.

### Task scope recovery and upgrade

The device also records whether scope is required in the chat IndexedDB.
This marker contains the bound session identity and task incarnation, not
message text. Before any ordinary dispatch, Stage checks that policy against
the optional sidecar. If an enabled sidecar is lost, unreadable or replaced,
the owning chat pauses, including after a cold reload; a missing record
does not silently admit the full transcript. A confirmed Turn Off records
the owner's choice in IndexedDB; only then can the chat use full history
again. If a mode change is interrupted and the two stores disagree, the
reader pauses rather than widening the request. Restore the matching local
sidecar or confirm Turn Off if full-history projection is intended.

A valid enabled prototype sidecar without a marker is anchored on its next
verified send or explicit settings update. This cannot reconstruct a
prototype sidecar already missing before upgrade. The marker is scoped
to this device's actor, session creation identity and incarnation; deleting
the local session deletes its marker. Losing both stores or restoring
unmatched backups is not scope recovery. Do not downgrade or run a legacy
client on an enabled chat profile: an older binary which ignores the marker
cannot enforce this policy. Stop sends first, keep the compatible reader
and the original records, or explicitly opt out before reusing that profile.
