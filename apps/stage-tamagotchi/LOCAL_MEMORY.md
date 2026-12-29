# Local memory on desktop

Local processing starts disabled. Normal builds have no authorized local profile. Account memory uses the existing account controls and storage. Enabling account memory cannot start this worker.

## Build a private Windows package

The standard build excludes the runtime. For a private x64 package, use a clean Git checkout and install workspace dependencies with the frozen lock.
Use the official Windows x64 Node 26.12.1 distribution with npm. Install the desktop Electron dependency first.
Review the [model terms and pins](../../packages/local-memory/README.md#prepare-a-private-test-installation) before running either command.
Run these commands from this application directory. Choose a dedicated writable cache outside the repository.

```sh
node scripts/build-memory.mjs stage <cache-directory>
node scripts/build-memory.mjs private <cache-directory>
```

Both commands stage the runtime. The second also builds a private unsigned NSIS installer under the cache directory.
The build installs pinned CPU dependencies without lifecycle scripts. It checks the sorted file inventory before conversion.
It verifies cached inputs or fetches the pinned files, prepares the model and tokenizer, and adds license notices.
The first successful conversion saves the approved graph as `e5-small.ort` in the cache.
Later builds verify its hash and regenerate the tokenizer. A damaged cache stops the build.
The worker uses the bundled Node executable. The main process contains the expected manifest hash.
The packager checks the staged and copied inventories. An unexpected hash stops the build.
For a failed or partial download, use a new empty cache. Never change a digest to accept an unknown file.

The private build verifies installed files. It has no trusted conversation binding and keeps local memory unavailable.
It never downloads runtime files at startup. Do not distribute the installer. The model export still needs redistribution review.

## Testing the isolated catalog

Use Windows x64, a frozen dependency install and a verified local-memory test release containing its own Node runtime. In a disposable environment set AIRI_MEMORY_TEST_ROOT to the release directory. Set AIRI_MEMORY_TEST_SHA256 and MAIN_VITE_MEMORY_TEST_SHA256 to the independently verified release manifest SHA-256. From this application directory run

```sh
node node_modules/electron-vite/bin/electron-vite.js build --mode memory-test
```

Keep the test build separate from distribution builds. Launch only with disposable application and Chromium data directories, fake media, network isolation and a fresh test home. The sample profile supplies a fixed synthetic source. Open the memory settings, enable local memory, confirm the native dialog and enable formation. Search for mint in Memories after the worker commits the sample. Turning off recall preserves stored facts. Test correction against the displayed revision and inspect forget receipts before treating a deletion as complete.

Run the node Vitest project for memory-host, memory-settings and memory-process under src/main/services/airi with the same release variables. Verify the runtime outside asar after packaging. No Companion service is required.

## Testing a completed chat

Use a fresh, offline guest profile. Create a character session and close the app.
Pin its user, character and session identifiers as a JSON object in AIRI_MEMORY_TEST_SCOPE before launch.
Set AIRI_MEMORY_TEST_PORT to the port of the approved loopback fixture.
The desktop host requires the same scope on restart. The conversation profile starts empty.

Select the OpenAI-compatible provider and the local-byte-chat model in the isolated test harness.
The local fixture accepts Chat Completions and emits one complete stop frame followed by the done marker.
Each UTF-8 byte of the final request costs one token for this fixture. It accepts 131072 tokens including the output reserve.
This rule does not apply to other models.

Enable local memory, automatic memory and recall. Send a synthetic preference through chat.
Wait for formation, then ask about the preference. Inspect the separate quoted excerpt at the local provider.
Restart and renew consent. Correct the preference and verify the new revision. Forget it and check the next request.

## Trust boundary

Main pins the offline scope and provider port. One turn grant binds the sending window, policy generation and message.
The host checks the submitted text against the serialized user message and waits for the provider completion and chat persistence.
Its journal stores message identifiers and digests. The engine stores the admitted content.
Policy changes invalidate pending work. Deleting a source retires its linked records on the active host.

The test launcher owns the local fixture. It must keep the port bound for the entire session.
Normal distribution stays disabled. Signed-in identity, other tokenizers, multi-frame responses and offline source reconciliation remain unqualified.
Never use a personal profile or external provider for these checks.

## Separate provider qualification

A live test requires a separate, trusted loopback adapter and a fresh disposable guest.
Only the launcher can select this mode. It sets AIRI_MEMORY_TEST_GEMINI_ADAPTER to a fresh random 32-byte lowercase hexadecimal challenge.
The adapter must verify the X-Memory-Test header before each request.
Use a dedicated port. Keep it bound until the app exits.
Keep provider credentials outside Electron. Never put a provider key in the challenge.
The Gemini test profile has separate storage and consent. Its adapter must limit the destination, content, token budget and request count.
It must exclude history and tools, validate each allowed synthetic message and excerpt, and reject retries.
The app includes no external adapter or provider credentials. Without the test launcher, normal builds stay disabled.
