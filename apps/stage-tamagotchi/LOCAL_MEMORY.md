# Local memory on desktop

Local processing starts disabled. Normal builds have no authorized local profile. Account memory uses the existing account controls and storage. Enabling account memory cannot start this worker.

## Testing the isolated catalog

Use Windows x64, a frozen dependency install and a verified local-memory test release containing its own Node runtime. In a disposable environment set AIRI_MEMORY_TEST_ROOT to the release directory. Set AIRI_MEMORY_TEST_SHA256 and MAIN_VITE_MEMORY_TEST_SHA256 to the independently verified release manifest SHA-256. From this application directory run

```sh
node node_modules/electron-vite/bin/electron-vite.js build --mode memory-test
```

Keep the test build separate from distribution builds. Launch only with disposable application and Chromium data directories, fake media, network isolation and a fresh test home. The sample profile supplies a fixed synthetic source. Open the memory settings, enable local memory, confirm the native dialog and enable formation. Search for mint in Manage memories after the worker commits the sample. Turning off recall preserves stored facts. Test correction against the displayed revision and inspect forget receipts before treating a deletion as complete.

Run the node Vitest project for memory-host, memory-settings and memory-process under src/main/services/airi with the same release variables. Verify the runtime outside asar after packaging. No Companion service is required.

## Trust boundary

The main process validates the caller and the current policy. Turn identifiers are hints. A normal profile requires independent access to durable committed content, character ownership and source retirement. Renderer session storage cannot establish these. The management process denies live provider disclosure. A production transport needs a verified model counter and authorization for the exact outgoing bytes on each attempt. Keep unsupported routes free of local context.

Do not enable normal processing until those dependencies and edit, deletion, restart, isolation and load tests have passed. Keep the sample database separate from user data. Never reuse the test approval dialog or sample authority for production.
