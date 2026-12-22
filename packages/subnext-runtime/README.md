# Subnext runtime

This package runs the full pinned Subnext Rust crate behind an authenticated Eventa WebSocket service.
The web app and Electron renderer use the same browser client. It needs no Electron-specific filesystem bridge.

Use it for persistent recall of explicit AIRI memory facts, with a graph, corrections, source spans, and verified `.context` storage.
It does not replace AIRI's conversation agent, edit conversation history, or ingest every chat message automatically.
IndexedDB remains the editable fact store. The local service keeps derived native memory outside the repository.

## Run

Install workspace dependencies, then build the native host and TypeScript entry points:

```sh
pnpm -F @proj-airi/subnext-runtime build
```

The standalone distribution needs Node 24 or newer at runtime.
The native build needs Rust and network access to the pinned Git dependency.
It compiles Subnext revision `89d4fc33ac0e25f04bfc054ae3fa06eaaf773ee0`, rather than a TypeScript imitation of its planner.
Keep `native/Cargo.lock` with the integration. Subnext's upstream code is MIT licensed.

Set these environment variables before starting the service:

| Variable | Value |
| --- | --- |
| `AIRI_SUBNEXT_TOKEN` | A random secret of at least 32 characters. Use a separate token for this local service. |
| `AIRI_SUBNEXT_ORIGINS` | Comma-separated exact browser origins allowed to connect. Include the web app origin and the desktop renderer origin. |
| `AIRI_SUBNEXT_PORT` | Optional port. The default is `4467`. |
| `AIRI_SUBNEXT_DATA` | Optional private data directory. The default is `.airi/subnext` under the service user's home directory. |
| `AIRI_SUBNEXT_BINARY` | Optional absolute path to a prebuilt host for the current platform. |

The build creates `out/runtime` with the native executable, bundled server, browser client, license, and checksum manifest.
Copy this directory outside the checkout to deploy without workspace dependencies.
Start its `server/service.mjs` with Node after setting the environment variables.

Then run:

```sh
pnpm -F @proj-airi/subnext-runtime start
```

The service binds only to loopback. Browser connections require an allowed origin and the service token.
The token travels in the authentication request, outside the URL. A connection authenticates once and binds to one local AIRI profile.
This is a single-owner local service. Do not expose it as a shared public memory server.

After Cloud grants the `subnext-memory` rollout flag, enable it under experimental features.
In Settings, Memory, turn on Subnext, enter the service URL and token, then check the connection.
For a service on the same machine, use `ws://127.0.0.1:4467`.
For a browser on another machine, use an authenticated TLS reverse proxy and a `wss:` URL.
The packaged Electron check sends `file://`. Include that exact origin for file-origin desktop builds.
Some Chromium builds send `null`. Allow it only when that installation sends it.
The URL, token, and backend choice stay on the device and local profile. They never sync to the account.
Without rollout access, the integration creates no connection and sends no facts.

## Memory behavior

Each profile has separate native stores for general facts and each character's own facts.
Recall consults only the current character and general stores. Profile and character ids never become caller-supplied filesystem paths.
The application reconciles explicit facts before native recall. Updates append evidence and supersede the keyed claim.
Old revisions remain available for an explicit graph explanation, and never become current recall evidence.
Subnext estimates token costs. The host also bounds the serialized evidence, including its source spans.

`builtIn_searchMemory` uses native planning while this backend is selected.
Its hits contain AIRI memory ids, native node ids, and exact source spans with byte offsets.
`builtIn_readMemory` reads the original AIRI fact by id. `builtIn_explainMemory` reads a native node's audit path.
An explanation can include historical values. They are not current facts.
Native recall uses a complete bounded working set. The lexical backend's offset does not paginate native plans.

A selected native backend reports service failures. It never silently changes recall engines.
A fact write can reach IndexedDB before native synchronization fails. The next successful synchronization reconciles it again.
If a forget fails, the native copy is not confirmed removed. Restore the service and retry before treating deletion as complete.

Forgetting rebuilds a new native container, verifies removal from graph, indexes, and persisted bytes, then removes the retired container.
Ordinary reads never write container checkpoints. Repeating an unchanged synchronization does not create a checkpoint.
Each native command takes a profile lock. After a process crash, stop every host using that data directory before removing a stale `.lock` file.
An interrupted removal leaves `.replacement` or `.retired` directories. Inspect and recover them before changing that store.
The container is tamper-evident. This integration does not configure an external signer or claim tamper-proof storage.

## Optional semantic models

The complete upstream semantic module is compiled into the native host.
Without a semantic sidecar, Subnext uses its lexical and graph retrieval path.
To enable learned retrieval, provision the exact model bundle and Python environment described in the pinned
[Subnext setup](https://github.com/s-b-repo/subnext/tree/89d4fc33ac0e25f04bfc054ae3fa06eaaf773ee0#learned-retrieval-for-compact-evidence).
Provision the pinned files with checksum verification:

```sh
pnpm -F @proj-airi/subnext-runtime provision:semantic /home/user/subnext-models
python3 -m venv /home/user/subnext-python
/home/user/subnext-python/bin/python -m pip install -r packages/subnext-runtime/semantic-requirements.txt
```

Set `DCR_SEMANTIC_PYTHON` to that environment's Python executable before indexing and running the service.
The provisioner rejects mismatched cached files and checks each download before publishing it.
Set `AIRI_SUBNEXT_SEMANTIC_MODEL` to the model directory when running the semantic integration test.

Stop the service before creating an index. Run the native `semantic-index` command with the store path as its second argument.
Send a JSON object with the trusted operator's model directory in `model` on stdin.
The host discovers existing sidecars during recall and refreshes them after fact changes. Forgetting removes derived sidecars.
Model provisioning stays with the operator. The application never downloads or executes a model selected by chat text.

## Verify

```sh
pnpm -F @proj-airi/subnext-runtime test:native
pnpm -F @proj-airi/subnext-runtime typecheck
pnpm -F @proj-airi/subnext-runtime test:run
```

Native tests exercise the real graph, restart persistence, corrections, reversions, and verified forgetting.
TypeScript tests run the real executable and service, including authentication, profile boundaries, and corrupt-container rejection.

## Distribution checks

The Subnext workflow packages Linux x64 and arm64, macOS x64 and arm64, and Windows x64 artifacts.
Those platform checks run in CI. Local validation covers Linux x64.
The optional CPU encoder check exercises learned recall, correction, and sidecar removal with the pinned models.

The packaged renderer fixture uses the real Electron distribution, browser client, Eventa transport, and native executable:

```sh
xvfb-run --auto-servernum pnpm -F @proj-airi/subnext-runtime smoke:electron
```

It verifies packaged execution, disabled Node integration, recall, character isolation, and forgetting.
It disables Chromium's operating-system sandbox for headless CI. It does not validate the full AIRI desktop startup or production sandbox.
