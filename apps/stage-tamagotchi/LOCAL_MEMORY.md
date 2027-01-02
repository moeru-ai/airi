# Local memory on Windows

Local memory starts off. The private Windows x64 installer includes the CPU runtime, model and tokenizer.
The standard build excludes them. Keep the installer private until the release checks pass.

## Build and try it

Use the official Windows x64 Node 26.12.1 distribution with npm, a frozen workspace install and the desktop Electron dependency.
For a clean Windows checkout use `pnpm install --frozen-lockfile --config.side-effects-cache=false`.
This prevents pnpm from restoring an empty patched keyboard hook. The build checks the x64 hook before and after packaging.
It checks the elevation helper after NSIS finishes, when electron-builder has copied it to the unpacked application.

Install uv 0.12.23 for the first CPU export. Build the workspace dependencies as for the desktop app. From the repository root, run this PowerShell command.

```powershell
node apps/stage-tamagotchi/scripts/build-memory.mjs demo "$env:TEMP/airi-memory-build"
```

The command fetches pinned inputs, verifies their hashes, builds an unsigned installer and starts a loopback demonstration provider.
Find the setup executable under the cache directory in the printed installer folder.
For the installer alone, replace `demo` with `private`. Neither command publishes anything.

1. Install AIRI on a disposable Windows account and open it.
2. For the demo, select OpenAI compatible, Chat Completions, `http://127.0.0.1:39472/v1/`, model `memory-demo` and key `demo`.
3. Open Settings, then Memory. Enable Local memory and Automatic memory for the current conversation.
4. To share matching excerpts, enable Memory recall and confirm the provider and model when prompted.
5. Send "I prefer hibiscus tea." Wait for the reply and check the local entry in Memories.
6. Ask "What do I prefer?" The demo checks only the quoted memory section. It ignores chat history.
7. Correct or forget the entry in Memories. Repeat the question to check that the original excerpt stays absent.

Stop the demonstration provider with Ctrl+C. Installed AIRI needs no build tools or separate model download.
The demonstration provider only checks this fictional preference. For normal chat, use a supported streaming provider.

## Scope and privacy

The desktop host checks the device profile, account session, character and saved conversation.
Guests use an unbound profile. A bound profile needs its matching verified account.
The host matches a completed provider response to the saved user and assistant messages before admitting a turn.
It records pending source removals on disk and reconciles them before restarting recall.

In Settings, choose **OpenAI Compatible** and enter the base URL, including any path prefix.
Supply a key if the server requires one. Select Chat Completions or Responses and choose a model.
Use HTTPS for remote providers. Local servers can use HTTP on loopback or private IPv4 addresses.
AIRI checks the selected model and final destination before sharing. Changing credentials requires new approval.
Google Gemini defaults to Chat Completions. Select **Gemini GenerateContent** in the same preset for native streaming.
Keep the default base URL for Google model discovery. Native generation uses the API root above the final `/openai/` path.
Custom transports without a request hook skip recall.
Requests with provider-managed tools or previous response state skip recall.
Local functions stay available. After sharing a quote, AIRI asks before running a local tool.
The host checks the route and memory policy again before sending. A missed deadline leaves the request unchanged.

Pausing automatic memory also pauses recall. Pausing recall keeps stored entries.
Disabling local memory requests deletion for this conversation. Account memory has separate controls.
A local deletion cannot remove information already sent to a provider.

## Runtime

[Multilingual E5 small](../../packages/local-memory/README.md#optional-offline-assets) embeds text locally for semantic search.
The builder exports and quantizes the original MIT-designated intfloat weights. The installed app needs neither Python nor uv.
The linked table gives the immutable source revision and SHA-256 digests. The build includes [attribution](scripts/memory-attribution.txt) and license notices.

The worker runs with bundled Node and ONNX Runtime on CPU. The desktop host verifies the installed manifest and its files.
The build checks cached inputs and reuses the approved graph. After an interrupted download, rerun the same command.
If verification fails, use a new cache or reinstall the verified package. Keep all digest checks enabled.
