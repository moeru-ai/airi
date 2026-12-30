# Local memory on Windows

Local memory starts off. The private Windows x64 installer includes the CPU runtime, model and tokenizer.
The standard build excludes them. Keep the installer private while the model export awaits redistribution review.

## Build and try it

Use the official Windows x64 Node 26.12.1 distribution with npm, a frozen workspace install and the desktop Electron dependency.
Build the workspace dependencies as for the desktop app. From the repository root, run this PowerShell command.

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

The supported routes are streaming Chat Completions and Responses on the OpenAI API and direct IPv4 loopback servers.
Custom transports and native Gemini use ordinary chat without local memory.
Requests with provider-managed tools or previous response state cannot receive excerpts.
When the host adds a quote, it removes function tools from that request.
The host checks the route and memory policy again before sending. A missed deadline leaves the request unchanged.

Pausing automatic memory also pauses recall. Pausing recall keeps stored entries.
Disabling local memory requests deletion for this conversation. Account memory has separate controls.
A local deletion cannot remove information already sent to a provider.

## Runtime

[Multilingual E5 small](../../packages/local-memory/README.md#optional-offline-assets) embeds text locally for semantic search.
The MIT base model comes from intfloat. The pinned Xenova int8 export has a separate provenance review.
The linked table gives both immutable revisions and SHA-256 digests. The build includes [attribution](scripts/memory-attribution.txt) and license notices.

The worker runs with bundled Node and ONNX Runtime on CPU. The desktop host verifies the installed manifest and its files.
The build checks cached inputs and reuses the approved graph. After an interrupted download, rerun the same command.
If verification fails, use a new cache or reinstall the verified package. Keep all digest checks enabled.
