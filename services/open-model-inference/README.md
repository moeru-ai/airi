# open-model-inference

GPU-only local inference HTTP service running frozen `Qwen2.5-3B-Instruct` (`torch.bfloat16`) with on-demand A5 LoReFT risk-calibration hooks (`L24, L26, L28, L30, L32, L34`, `r=8`).

## Hard GPU-Only Policy

- **No CPU or host-RAM fallback**: `device_map="auto"` and CPU inference are forbidden.
- **Pre-load VRAM check**: Queries `torch.cuda.is_available()` and `torch.cuda.mem_get_info()` before loading weights; refuses to start with `InsufficientVramError` if physical free VRAM is below `--min-free-vram-mb` (default `6800` MiB).
- **Post-load CUDA residency check**: Asserts every model parameter and buffer resides on `cuda`, with `requires_grad=False` and `eval()` mode.
- **Per-request VRAM headroom**: Verifies at least `256` MiB free physical VRAM before each request (`HTTP 503` if violated).
- **Active assertions**: Always invoke Python without `-O`:
  `python -B -X utf8`

## Architecture & Files

- `gpu_guard.py`: `GpuRequiredError`, `InsufficientVramError`, `ensure_cuda_vram()`, `assert_model_on_cuda()`.
- `loreft_runtime.py`: `LoReFTRuntime` managing the frozen BF16 CUDA model, safetensors LoReFT adapter loading/unloading (`|R @ R^T - I| < 1e-5`), foreground-priority GPU locking (`propose`/`chat` vs background `compact`), and `ExitStack` + `try...finally` prefill-only hook lifecycle (`hooks_active == 0` guaranteed after every request).
- `server.py`: `ThreadingHTTPServer` HTTP API + CLI entrypoint.
- `test_gpu_server.py`: Fast `gpu_guard.py` unit tests and live-GPU subprocess end-to-end verification.

## Launch

```powershell
python -B -X utf8 services/open-model-inference/server.py `
  --host 127.0.0.1 `
  --port 0 `
  --model <MODEL_DIR> `
  --adapter <ADAPTER_PATH> `
  --profile a5-t3 `
  --min-free-vram-mb 6800
```

Once the model and optional adapter are loaded on CUDA, the server prints a single-line JSON handshake to `stdout` and flushes:

```json
{ "ready": true, "host": "127.0.0.1", "port": 54321, "gpu": "NVIDIA GeForce RTX 4070 Ti", "allParamsOnCuda": true, "vramFreeMb": 5120.0 }
```

## HTTP Endpoints

- `GET /health`: Returns `{ ok, gpu, modelPath, allParamsOnCuda, adapterLoaded, adapterProfile, minFreeVramMb, vramAllocatedMb, vramFreeMb, vramTotalMb, hooksActive }`.
- `POST /v1/propose`: Runs greedy decoding (`do_sample=False, num_beams=1`) and extracts first-token logits for `allowedKeys`. Mounts LoReFT hooks **only** when `purpose == "action_selection"`, `enableIntervention == true`, `len(allowedKeys) >= 2`, and an adapter is loaded; guarantees `hooksActiveAfter == 0`.
- `POST /v1/chat`: General conversation with **zero** hooks mounted (`adapterActive: false`, `hooksActive: 0`), defaulting to `"You are a helpful assistant."` if no system message is provided.
- `POST /v1/compact`: Background context summarization with **zero** hooks mounted; yields to waiting foreground `propose`/`chat` requests.
- `POST /v1/adapters/load`: `{ "path": "...", "profile": "..." }` loads and validates a `.safetensors` LoReFT adapter onto CUDA.
- `POST /v1/adapters/unload`: Unloads the active LoReFT adapter.

## Verification

```powershell
python -B -X utf8 services/open-model-inference/test_gpu_server.py
```
