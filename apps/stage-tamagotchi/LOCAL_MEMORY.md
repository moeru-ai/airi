# Local memory on desktop

Local processing starts disabled. Normal builds have no authorized local profile. Account memory uses the existing account controls and storage. Enabling account memory cannot start this worker.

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
