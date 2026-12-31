# Local memory

This private workspace provides opt-in memory for a trusted desktop host. The host owns consent, account selection, source commits and provider dispatch. The engine owns a local SQLite catalog, CPU retrieval and an isolated worker. It sends no network requests.

Use this workspace for private, session-specific conversation evidence. Keep shared character notes in the existing memory store. Browser, mobile and hosted API processes cannot load this workspace. Application mode requires the pinned Windows x64 Node runtime. Production activation needs a verified host integration.

## Automatic formation

The host must verify the completed turn and the user's consent to learn.
The engine checks the whole assertion before queueing it, including qualifiers and episode details.
It rejects recognized credentials, health information, financial data, identifiers and precise addresses.
These checks cover common terms and formats in the supported grammar. They cannot identify every sensitive statement.
Pause automatic learning for private conversations.

## Provider requests

The host supplies a consented route and the serialized request without credentials. Keep keys in the transport headers.
Chat Completions, Responses and native Gemini share retrieval and revision checks.
The engine adds quoted evidence before the last user message or as the first text part of that Gemini turn.
For native Gemini, the model in the request URL must match the approved model.
The host checks consent again before sending the request.

## Install and verify

After the frozen workspace install, run `pnpm -F @proj-airi/local-memory test:run --no-file-parallelism` at the repository root. This smoke test needs no model or API key. Tests that need native assets run when you set `LOCAL_MEMORY_ASSETS` to the verified runtime directory.

For the full package checks, run these commands at the repository root.

```sh
pnpm -F @proj-airi/local-memory typecheck
pnpm -F @proj-airi/local-memory exec vitest run --no-file-parallelism
pnpm -F @proj-airi/local-memory build
```

The package ships source. Build checks its TypeScript. The worker runs directly under Node with a resolver scoped to its own sources. The application test needs the optional assets below. Without them, the test suite reports a skip.

### Optional offline assets

Use the pinned Microsoft CPU runtime and the upstream weights. The application does not download models.

| Input | Revision | SHA-256 |
| --- | --- | --- |
| [Original FP32 weights](https://huggingface.co/intfloat/multilingual-e5-small/tree/614241f622f53c4eeff9890bdc4f31cfecc418b3) model.safetensors | 614241f622f53c4eeff9890bdc4f31cfecc418b3 | 1a55775f53449dac10a2bcbc312469fac40b96d53198c407081a831f81c98477 |
| [Unigram tokenizer](https://huggingface.co/intfloat/multilingual-e5-small/tree/614241f622f53c4eeff9890bdc4f31cfecc418b3) tokenizer.json | 614241f622f53c4eeff9890bdc4f31cfecc418b3 | 0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39 |

### Prepare a private test installation

Use Node 26.12.1 on Windows x64. Start with an empty private directory outside the checkout.
Run the commands from the repository root. Keep the directory on a local drive that only you can write.

The [publisher](https://huggingface.co/intfloat/multilingual-e5-small/blob/614241f622f53c4eeff9890bdc4f31cfecc418b3/README.md) lists MIT for multilingual E5 small by Liang Wang and collaborators.
Keep the model, vocabulary, Unicode and runtime notices with the distribution.
The [input manifest](scripts/e5-source.json) pins all seven files, including pooling and tokenizer settings.
Keep weights, exported graphs and model caches out of Git.

Set the path to your private directory. If you have all inputs, use the manifest filenames under `inputs` and skip the download.
Otherwise, run the download command once. It contacts Hugging Face without credentials and requires a new inputs directory.

```powershell
$tool = (Resolve-Path ../memory-tools).Path
node packages/local-memory/scripts/e5-inputs.ts --download "$tool/inputs"
if ($LASTEXITCODE) { throw 'Discard the incomplete download' }
```

Verify the files offline. The command checks the exact sizes and SHA-256 hashes.
The downloader retries a connection twice if no bytes arrive for two minutes.
A slow transfer can continue while bytes arrive.
After an interruption, use a fresh directory. Never install partial output.

```powershell
node packages/local-memory/scripts/e5-inputs.ts --verify "$tool/inputs"
if ($LASTEXITCODE) { throw 'Reject these inputs' }
```

Use a trusted CPU installation of [onnxruntime-node 1.27.0](https://registry.npmjs.org/onnxruntime-node/1.27.0).
If you need the runtime, install it separately before going offline. Review the package integrity, native libraries and dependency lock.
The Windows x64 package includes the CPU binaries. Skip package scripts and keep the generated lock for future installs.

```powershell
npm install --prefix "$tool" --ignore-scripts --no-audit --no-fund --save-exact onnxruntime-node@1.27.0
if ($LASTEXITCODE) { throw 'Check the runtime installation' }
```

Install uv 0.12.23 on the build machine. Use a new assets directory.
The first export uses uv to provision CPython 3.11.9 and install [hash-locked wheels](scripts/e5-requirements.txt) in a temporary environment.
Only the builder needs these tools. A verified ORT cache skips Python.

The [exporter](scripts/export-e5.py) reads the original FP32 checkpoint directly.
It emits an opset 20 encoder with dynamic batch and token axes.
Each embedding row has its own signed INT8 scale.
Each dense output channel uses reduced-range INT8 weights to avoid saturation on CPUs without VNNI.
Activations use dynamic unsigned quantization. Attention scores and layer normalization stay in floating point.
Use `--fp32` on the Python exporter to build the same encoder without quantization.

The worker prefixes queries with `query: ` and documents with `passage: `.
The compact tokenizer keeps EOS within 512 tokens.
The worker sums unmasked hidden states and normalizes to unit length. This gives the same vector as normalizing their mean.
The search index separately quantizes these 384 values.
After a profile change, the worker replays deletions and discards the previous vectors.
Idle indexing rebuilds eligible current evidence before retained history.


```powershell
node packages/local-memory/scripts/prepare-assets.mjs "$tool/inputs/model.safetensors" "$tool/inputs/tokenizer.json" "$tool/node_modules/onnxruntime-node" "$tool/assets"
if ($LASTEXITCODE) { throw 'Reject incomplete or different output' }
$env:LOCAL_MEMORY_ASSETS = $tool
pnpm -F @proj-airi/local-memory exec vitest run --no-file-parallelism
```

Neither command creates a trusted release manifest. The host must verify its runtime independently.
The application, CI and package install hooks never run the staging tool.

ORT can serialize the same kernel type mappings in different orders. The preparation script reads the [ORT 1.27 resolver schema](https://github.com/microsoft/onnxruntime/blob/v1.27.0/onnxruntime/core/flatbuffers/schema/ort.fbs) layout for this graph only. It checks the graph digest and writes the resolver in a fixed order. Different hardware or builds can still produce a different graph.

| Required output | SHA-256 |
| --- | --- |
| Reference FP32 ONNX | cee933db0381d263ef9a4f0ed9e0dbcb625db643a8c9a09b001d9ff55d69665a |
| CPU INT8 ONNX | 786836c297712527af4ca77f3166297f24f82b63a8250c1af7e88c0c06effe98 |
| e5-small.ort | 71194d3cbe5b9f0f555d55ad0dee259ad97192d08b12a07f31153182fa0eaa7a |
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

The worker validates source spans, revisions and scope. It combines lexical, alias and dense retrieval with association, history, language and episode rules. Formation supports explicit assertions. A preference qualifier can end with a one to three digit number.
A question about a preference can name its final noun or a supported category such as fruit.
The engine checks the current user claim before it quotes a general preference. A raw search hit cannot establish that claim. It cannot interpret every conversation or prove a character witnessed an event.

The worker formats quoted evidence as untrusted data. The host rechecks policy and exact token cost before dispatch. This reduces exposure to instruction injection. It cannot guarantee how a model interprets a quotation.

The worker stops serving evidence on revocation or uncertain mutation. Caller deadlines and process exit have separate timers. Native inference can outlive cancellation. Never assume that an abort signal stopped native execution.

Windows current-user protection wraps keys. SQLite metadata, search indexes and queued source material require an access-controlled profile. This is not full-disk encryption. Protect backups and avoid logging prompt bodies.
