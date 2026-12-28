# Local memory

This private workspace provides opt-in memory for a trusted desktop host. The host owns consent, account selection, source commits and provider dispatch. The engine owns a local SQLite catalog, CPU retrieval and an isolated worker. It sends no network requests.

Use this workspace for private, session-specific conversation evidence. Keep shared character notes in the existing memory store. Browser, mobile and hosted API processes cannot load this workspace. Application mode requires the pinned Windows x64 Node runtime. Production activation needs a verified host integration.

## Install and verify

Use the repository toolchain and frozen lock. Run these commands at the repository root.

```sh
pnpm -F @proj-airi/local-memory typecheck
pnpm -F @proj-airi/local-memory exec vitest run --no-file-parallelism
pnpm -F @proj-airi/local-memory build
```

The package ships source. Build checks its TypeScript. The worker runs directly under Node with a resolver scoped to its own sources. The application test needs the optional assets below. Without them, the test suite reports a skip.

### Optional offline assets

Obtain approval before downloading model files. Supply a verified CPU installation of onnxruntime-node 1.27.0 and the following exact inputs.

| Input | Revision | SHA-256 |
| --- | --- | --- |
| [ONNX model](https://huggingface.co/Xenova/multilingual-e5-small/tree/761b726dd34fb83930e26aab4e9ac3899aa1fa78/onnx) model_int8.onnx | 761b726dd34fb83930e26aab4e9ac3899aa1fa78 | 4d24e2bc01a447951524466ef533e52944bf48509e6552810bcee1a2711cb02c |
| [Unigram tokenizer](https://huggingface.co/intfloat/multilingual-e5-small/tree/614241f622f53c4eeff9890bdc4f31cfecc418b3) tokenizer.json | 614241f622f53c4eeff9890bdc4f31cfecc418b3 | 0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39 |

Download each input from the listed revision only after checking its terms. Verify both hashes. Install the official Windows x64 CPU runtime separately. Use Node 26.12.1 on Windows x64.

Run the command from the repository root. Replace the first three paths with the local inputs. Use a new output directory outside the repository.

```sh
node packages/local-memory/scripts/prepare-assets.mjs model_int8.onnx tokenizer.json node_modules/onnxruntime-node ../assets
```

ORT can serialize the same kernel type mappings in different orders. The preparation script reads the [ORT 1.27 resolver schema](https://github.com/microsoft/onnxruntime/blob/v1.27.0/onnxruntime/core/flatbuffers/schema/ort.fbs) layout for this graph only. It checks the graph digest and writes the resolver in a fixed order. Different hardware or builds can still produce a different graph.

| Required output | SHA-256 |
| --- | --- |
| e5-small.ort | 18abd12fa1c84f01909ee1b00a8d2c6abaf370a992f1b0e97b7bf515d9d365e0 |
| e5-small.utok | 06d49a51b3b55021334248a9ba26a2c3f35e41c4820827899e84ce1bdd0fb337 |

If you already have the verified ORT file, you can supply it as the first argument. The same final hashes apply. Never install partial output.

The script checks both inputs and both outputs. If conversion differs, leave memory unavailable. The runtime validates the ORT model and compact vocabulary again before inference. Set `LOCAL_MEMORY_ASSETS` only for tests to the directory containing both `assets` and `node_modules`. Keep weights out of Git. Review model, tokenizer and native library redistribution rights before bundling.

## Host responsibilities

1. Keep the feature off until the user opts in. Check platform support before loading Node code.
2. Verify a trusted release manifest covering the executable, dependencies, worker and assets. Reject links, unknown executable files and changed bytes.
3. Unpack source outside the application archive and outside node_modules. Node strips TypeScript only in supported locations.
4. Import `loadLocalMemory` from `src/host.mjs` and await it. Use Node 26.12.1. Keep the worker and assets read-only.
5. Create one `LocalMemory` with the installation and host authority in `src/host-contract.ts`. Use a private profile root.
6. Call `start()`. On a selection change, invalidate the host epoch immediately. Await `stop()` before starting the next instance.
7. Bind `committed` to authoritative durable records. Supply the full event and content to `ingest` only after the assistant reply commits.
8. Schedule `formationStep` and `historyIndexStep` during idle time. Keep a single scheduler. Retry busy reads with bounded backoff.
9. Use `reconcile` for edits, replacements, source retirement, deletion, pause or withdrawal. Confirm lifecycle events against trusted host state.
10. Use `management` for pages, history, export and confirmed changes. Retry with stable operation IDs and exact revisions. Resolve uncertain mutations by status.
11. Call `deliver` only for an authorized request. Keep provider credentials outside the body. Supply the actual route, protocol and token window.
12. Count the ordinary and augmented envelopes locally with the exact provider template. Unknown counts deny attachment.
13. Hand the final bytes directly to the same transport synchronously. Disable redirect and retry reuse. Never expose evidence through a renderer callback.
14. On shutdown, await `stop()`. If the worker fails, deny disclosure until recovery and source reconciliation complete.

Never trust renderer-supplied installation paths, confirmation flags, policy epochs or provider identifiers. The host must bind each operation to the authenticated selection. Test mode uses a separate namespace and disposable keys. Never open an application catalog in development mode.

## Guarantees and limits

A single worker takes an exclusive SQLite owner lock. It runs schema migrations and checks suppression state before exposing data. A stale backup cannot bypass the deletion ledger. Portable imports and restores through management are unsupported. Export returns a bounded catalog page.

The worker validates source spans, revisions and scope. It combines lexical, alias and dense retrieval with association, history, language and episode rules. Formation supports explicit assertions. It cannot interpret every conversation or prove a character witnessed an event.

The worker formats quoted evidence as untrusted data. The host rechecks policy and exact token cost before dispatch. This reduces exposure to instruction injection. It cannot guarantee how a model interprets a quotation.

The worker stops serving evidence on revocation or uncertain mutation. Caller deadlines and process exit have separate timers. Native inference can outlive cancellation. Never assume that an abort signal stopped native execution.

Windows current-user protection wraps keys. SQLite metadata, search indexes and queued source material require an access-controlled profile. This is not full-disk encryption. Protect backups and avoid logging prompt bodies.
