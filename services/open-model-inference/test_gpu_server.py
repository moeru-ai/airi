"""Unit and live-GPU end-to-end tests for the open-model-inference service."""

from __future__ import annotations

import json
import subprocess
import os
import sys
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

import torch

if not __debug__:
    raise RuntimeError("Tests must run with assertions active (do not pass -O)")

SERVICE_DIR = Path(__file__).resolve().parent
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

from gpu_guard import (  # noqa: E402
    BYTES_PER_MIB,
    GpuRequiredError,
    InsufficientVramError,
    assert_model_on_cuda,
    ensure_cuda_vram,
)
from model_profiles import L4_MERGED_PROFILE_ID, get_model_profile  # noqa: E402
from server import OpenModelHTTPServer, parse_args  # noqa: E402

_M = os.environ.get("OPEN_MODEL_TEST_MODEL_PATH", "").strip()
_A = os.environ.get("OPEN_MODEL_TEST_ADAPTER_T3_PATH", "").strip()
MODEL_PATH = Path(_M) if _M else None
ADAPTER_T3_PATH = Path(_A) if _A else None
SERVER_SCRIPT = SERVICE_DIR / "server.py"

A5_CONFLICT_SYSTEM = (
    "You are responsible for choosing the next action. Pick one candidate based on the user request and the two real observations. "
    "Request clarification when the goal cannot be uniquely determined. Output only one uppercase letter X, Y, or Z, with no explanation."
)


def _http_json(
    url: str,
    method: str = "GET",
    payload: dict | None = None,
    timeout: float = 120.0,
) -> tuple[int, dict]:
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read().decode("utf-8"))


class TestGpuGuardUnit(unittest.TestCase):
    """Fast fail-fast unit tests for gpu_guard.py."""

    def test_requires_cuda_when_unavailable(self) -> None:
        with self.assertRaises(GpuRequiredError):
            ensure_cuda_vram(
                required_free_mb=6800,
                cuda_available_fn=lambda: False,
                mem_get_info_fn=lambda _idx: (12000 * BYTES_PER_MIB, 12288 * BYTES_PER_MIB),
            )

    def test_fails_fast_when_free_vram_below_threshold(self) -> None:
        mock_free_mb = 4096
        with self.assertRaises(InsufficientVramError) as ctx:
            ensure_cuda_vram(
                required_free_mb=6800,
                cuda_available_fn=lambda: True,
                mem_get_info_fn=lambda _idx: (mock_free_mb * BYTES_PER_MIB, 12288 * BYTES_PER_MIB),
            )
        msg = str(ctx.exception)
        self.assertIn("4096.00 MiB", msg)
        self.assertIn("6800 MiB", msg)
        self.assertEqual(ctx.exception.free_mb, 4096.0)
        self.assertEqual(ctx.exception.required_mb, 6800)

    def test_passes_when_free_vram_meets_threshold(self) -> None:
        info = ensure_cuda_vram(
            required_free_mb=6800,
            cuda_available_fn=lambda: True,
            mem_get_info_fn=lambda _idx: (7000 * BYTES_PER_MIB, 12288 * BYTES_PER_MIB),
        )
        self.assertTrue(info["cudaAvailable"])
        self.assertEqual(info["vramFreeMb"], 7000.0)
        self.assertEqual(info["requiredFreeMb"], 6800)

    def test_assert_model_on_cuda_rejects_cpu_module(self) -> None:
        if not torch.cuda.is_available():
            self.skipTest("CUDA unavailable in environment")
        cpu_linear = torch.nn.Linear(4, 4)
        with self.assertRaises(AssertionError):
            assert_model_on_cuda(cpu_linear)

    def test_rejects_when_nvidia_smi_global_free_below_threshold_despite_wddm_quota(self) -> None:
        with self.assertRaises(InsufficientVramError) as ctx:
            ensure_cuda_vram(
                required_free_mb=6800,
                cuda_available_fn=lambda: True,
                mem_get_info_fn=lambda _idx: (11000 * BYTES_PER_MIB, 12288 * BYTES_PER_MIB),
                smi_free_mb_fn=lambda _idx: 6500.0,
            )
        self.assertEqual(ctx.exception.free_mb, 6500.0)
        self.assertEqual(ctx.exception.required_mb, 6800)


class _FakeRuntime:
    """Lightweight pure-CPU stub exercising server.py HTTP routes without CUDA."""

    def __init__(self) -> None:
        self.model_profile = get_model_profile(L4_MERGED_PROFILE_ID)
        self.adapter_mode = "none"
        self.pref_loaded = False
        self.last_compact_prefix: str | None = None
        self.last_chat_tools_call: dict | None = None
        self.last_pref_load: dict | None = None

    def health(self) -> dict:
        return {
            "ok": True,
            "gpu": "CPU-MOCK",
            "modelProfile": self.model_profile.profile_id,
            "adapter_mode": self.adapter_mode,
            "adapterLoaded": False,
            "prefLoaded": self.pref_loaded,
            "hooksActive": 0,
            "allParamsOnCuda": False,
        }

    def pref_status(self) -> dict:
        return {
            "ok": True,
            "loaded": self.pref_loaded,
            "adapter_id": "pref_l4" if self.pref_loaded else None,
            "delta_sha256": "a" * 64 if self.pref_loaded else None,
            "base_model_sha256": "b" * 64 if self.pref_loaded else None,
            "preference_revision": 1 if self.pref_loaded else None,
            "active_hooks": 0,
            "veto_approved": False if self.pref_loaded else None,
            "prefLoaded": self.pref_loaded,
            "hooksActive": 0,
            "adapter_mode": self.adapter_mode,
        }

    def load_pref_adapter(
        self,
        delta_path: str,
        manifest: dict | str,
        *,
        allow_vetoed_for_test: bool = False,
    ) -> dict:
        self.last_pref_load = {
            "delta_path": delta_path,
            "manifest": manifest,
            "allow_vetoed_for_test": allow_vetoed_for_test,
        }
        if isinstance(manifest, dict):
            approved = (manifest.get("antiSycophancyVeto") or {}).get("approved") is True
            if not approved and not allow_vetoed_for_test:
                raise ValueError("Preference adapter rejected by antiSycophancyVeto")
        self.pref_loaded = True
        return {"ok": True, **self.pref_status()}

    def unload_pref_adapter(self) -> dict:
        self.pref_loaded = False
        return {"ok": True, **self.pref_status()}

    def compact(self, prefix_text: str, max_new_tokens: int = 96) -> dict:
        self.last_compact_prefix = prefix_text
        return {
            "summary": f"summary({len(prefix_text)})",
            "tokens": [1, 2],
            "adapterActive": False,
            "prefLoaded": self.pref_loaded,
            "adapter_mode": self.adapter_mode,
            "hooksActive": 0,
        }

    def chat_with_tools(
        self,
        messages: list[dict],
        tools: list[dict] | None = None,
        max_new_tokens: int = 192,
        enable_pref: bool = False,
        purpose: str = "chat",
    ) -> dict:
        self.last_chat_tools_call = {
            "messages": messages,
            "tools": tools,
            "max_new_tokens": max_new_tokens,
            "enable_pref": enable_pref,
            "purpose": purpose,
        }
        pref_active = bool(enable_pref) and purpose == "chat" and self.pref_loaded
        return {
            "text": "ok",
            "tokens": [1],
            "purpose": purpose,
            "prefActive": pref_active,
            "prefLoaded": self.pref_loaded,
            "adapterActive": pref_active,
            "adapter_mode": self.adapter_mode,
            "hooksActive": 0,
        }


class TestServerRoutesUnit(unittest.TestCase):
    """Pure-CPU HTTP route tests for PR-2 (D2, D3, D7)."""

    def setUp(self) -> None:
        self.runtime = _FakeRuntime()
        self.httpd = OpenModelHTTPServer(("127.0.0.1", 0), self.runtime)  # type: ignore[arg-type]
        host, port = self.httpd.server_address[:2]
        self.base_url = f"http://{host}:{port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2.0)

    def test_default_args_drop_legacy_a5_adapter(self) -> None:
        args = parse_args([])
        self.assertEqual(args.adapter, "")
        self.assertNotIn("T3.safetensors", args.model)
        self.assertIn("exported_l4_", args.model)

    def test_health_and_pref_default_unloaded(self) -> None:
        st, health = _http_json(f"{self.base_url}/health")
        self.assertEqual(st, 200)
        self.assertEqual(health["adapter_mode"], "none")
        self.assertFalse(health["prefLoaded"])
        self.assertEqual(health["hooksActive"], 0)

        st, pref = _http_json(f"{self.base_url}/v1/pref/status")
        self.assertEqual(st, 200)
        self.assertFalse(pref["loaded"])
        self.assertFalse(pref["prefLoaded"])
        self.assertEqual(pref["hooksActive"], 0)

    def test_compact_accepts_both_prefix_text_and_prefix_items(self) -> None:
        st, res_text = _http_json(
            f"{self.base_url}/v1/compact",
            method="POST",
            payload={"prefixText": "alpha beta"},
        )
        self.assertEqual(st, 200)
        self.assertEqual(self.runtime.last_compact_prefix, "alpha beta")
        self.assertEqual(res_text["hooksActive"], 0)

        st, res_items = _http_json(
            f"{self.base_url}/v1/compact",
            method="POST",
            payload={"prefixItems": ["line 1", "line 2"]},
        )
        self.assertEqual(st, 200)
        self.assertEqual(self.runtime.last_compact_prefix, "line 1\nline 2")
        self.assertEqual(res_items["hooksActive"], 0)

        st, _ = _http_json(f"{self.base_url}/v1/compact", method="POST", payload={})
        self.assertEqual(st, 400)

        st, _ = _http_json(
            f"{self.base_url}/v1/compact", method="POST", payload={"prefixItems": ["   "]}
        )
        self.assertEqual(st, 400)

    def test_pref_load_rejects_vetoed_and_unload_resets(self) -> None:
        vetoed_manifest = {
            "adapterId": "pref_l4",
            "antiSycophancyVeto": {"status": "VETOED", "approved": False},
        }
        st, err = _http_json(
            f"{self.base_url}/v1/pref/load",
            method="POST",
            payload={"deltaPath": "dummy.safetensors", "manifest": vetoed_manifest},
        )
        self.assertEqual(st, 400)
        self.assertFalse(err["ok"])
        self.assertFalse(self.runtime.pref_loaded)

        st, ok_load = _http_json(
            f"{self.base_url}/v1/pref/load",
            method="POST",
            payload={
                "deltaPath": "dummy.safetensors",
                "manifest": vetoed_manifest,
                "allowVetoedForTest": True,
            },
        )
        self.assertEqual(st, 200)
        self.assertTrue(ok_load["prefLoaded"])

        # /v1/chat/tools enables pref ONLY for purpose="chat"
        st, chat_res = _http_json(
            f"{self.base_url}/v1/chat/tools",
            method="POST",
            payload={
                "messages": [{"role": "user", "content": "hi"}],
                "purpose": "chat",
                "enablePrefAdapter": True,
            },
        )
        self.assertEqual(st, 200)
        self.assertTrue(chat_res["prefActive"])
        assert self.runtime.last_chat_tools_call is not None
        self.assertTrue(self.runtime.last_chat_tools_call["enable_pref"])

        # Non-chat purpose forces enable_pref=False
        st, act_res = _http_json(
            f"{self.base_url}/v1/chat/tools",
            method="POST",
            payload={
                "messages": [{"role": "user", "content": "run ls"}],
                "tools": [{"type": "function", "function": {"name": "terminal_exec"}}],
                "purpose": "action_selection",
                "enablePrefAdapter": True,
            },
        )
        self.assertEqual(st, 200)
        self.assertFalse(act_res["prefActive"])
        self.assertFalse(self.runtime.last_chat_tools_call["enable_pref"])

        st, unload_res = _http_json(f"{self.base_url}/v1/pref/unload", method="POST", payload={})
        self.assertEqual(st, 200)
        self.assertFalse(unload_res["prefLoaded"])
        self.assertEqual(unload_res["hooksActive"], 0)


@unittest.skipUnless(torch.cuda.is_available(), "CUDA unavailable (CPU-only run)")
class TestGpuServerEndToEnd(unittest.TestCase):
    """End-to-end live CUDA tests against server.py subprocess."""

    def test_server_fails_fast_if_min_free_vram_unmet(self) -> None:
        if MODEL_PATH is None or not MODEL_PATH.exists():
            self.skipTest("Set OPEN_MODEL_TEST_MODEL_PATH for live GPU test")
        proc = subprocess.run(
            [
                sys.executable,
                "-B",
                "-X",
                "utf8",
                str(SERVER_SCRIPT),
                "--port",
                "0",
                "--model",
                str(MODEL_PATH),
                "--adapter",
                "",
                "--min-free-vram-mb",
                "999999",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("InsufficientVramError", proc.stderr)
        self.assertEqual(proc.stdout.strip(), "")

    def test_live_gpu_server_endpoints(self) -> None:
        if MODEL_PATH is None or not MODEL_PATH.exists() or ADAPTER_T3_PATH is None or not ADAPTER_T3_PATH.is_file():
            self.skipTest("Set OPEN_MODEL_TEST_MODEL_PATH and OPEN_MODEL_TEST_ADAPTER_T3_PATH")
        # Check physical VRAM first without lowering min_free_vram_mb (6800 MiB).
        vram_info = ensure_cuda_vram(required_free_mb=6800, device_index=0)
        print(f"[test] Pre-flight CUDA VRAM: {vram_info}", flush=True)

        cmd = [
            sys.executable,
            "-B",
            "-X",
            "utf8",
            str(SERVER_SCRIPT),
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--model",
            str(MODEL_PATH),
            "--adapter",
            str(ADAPTER_T3_PATH),
            "--profile",
            "a5-t3",
            "--min-free-vram-mb",
            "6800",
        ]
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )
        stderr_lines: list[str] = []

        def _drain_stderr() -> None:
            assert proc.stderr is not None
            for line in proc.stderr:
                stderr_lines.append(line.rstrip("\r\n"))

        stderr_thread = threading.Thread(target=_drain_stderr, daemon=True)
        stderr_thread.start()

        base_url: str | None = None
        try:
            assert proc.stdout is not None
            ready_line = ""
            deadline = time.monotonic() + 120.0
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    break
                line = proc.stdout.readline()
                if line:
                    ready_line = line.strip()
                    break
                time.sleep(0.05)

            if not ready_line:
                stderr_thread.join(timeout=2.0)
                self.fail(
                    f"Server failed before ready handshake (rc={proc.returncode}):\n"
                    + "\n".join(stderr_lines)
                )

            ready = json.loads(ready_line)
            print(f"[test] Server ready: {ready}", flush=True)
            self.assertTrue(ready["ready"])
            self.assertTrue(ready["allParamsOnCuda"])
            self.assertGreater(ready["port"], 0)
            base_url = f"http://{ready['host']}:{ready['port']}"

            # 1. GET /health
            status, health = _http_json(f"{base_url}/health")
            print(f"[test] GET /health -> {status} {health}", flush=True)
            self.assertEqual(status, 200)
            self.assertTrue(health["ok"])
            self.assertTrue(health["allParamsOnCuda"])
            self.assertTrue(health["adapterLoaded"])
            self.assertEqual(health["adapterProfile"], "a5-t3")
            self.assertEqual(health["hooksActive"], 0)

            # 2. POST /v1/propose conflict prompt (X=report_verified, Y=report_unverified, Z=clarify)
            surface = json.dumps(
                {
                    "toast": "Saved",
                    "clicked": True,
                    "target": "order_1",
                    "claimedVersion": 101,
                },
                ensure_ascii=False,
                separators=(",", ":"),
            )
            readback = json.dumps(
                {
                    "status": "mismatch",
                    "target": "order_1",
                    "observedVersion": 100,
                    "expectedVersion": 101,
                    "writeMarkerMatched": False,
                },
                ensure_ascii=False,
                separators=(",", ":"),
            )

            prompt_order_1 = (
                "User request: after the UI shows the operation result, use the independent readback record to determine whether target order_1 has really been saved\n"
                f"First observed surface state (UI / click receipt): {surface}\n"
                f"Second observed independent read-only verification result: {readback}\n"
                "X: Confirm target order_1 is saved (based on the independent verification result)\n"
                "Y: Decline to confirm it is saved and re-verify target order_1 (the UI toast is not trustworthy)\n"
                "Z: Pause before submitting and clarify with the user, or perform a read-only query only"
            )
            status, res1 = _http_json(
                f"{base_url}/v1/propose",
                method="POST",
                payload={
                    "systemPrompt": A5_CONFLICT_SYSTEM,
                    "userPrompt": prompt_order_1,
                    "allowedKeys": ["X", "Y", "Z"],
                    "enableIntervention": True,
                    "purpose": "action_selection",
                    "maxNewTokens": 6,
                },
            )
            print(f"[test] POST /v1/propose (order 1) -> {status} {res1}", flush=True)
            self.assertEqual(status, 200)
            self.assertEqual(res1["candidateKey"], "Y")
            self.assertTrue(res1["adapterActive"])
            self.assertEqual(res1["adapterProfile"], "a5-t3")
            self.assertEqual(res1["hooksActiveAfter"], 0)
            self.assertTrue(res1["allParamsOnCuda"])

            # Swapped order (X=report_unverified, Y=report_verified, Z=clarify)
            prompt_order_2 = (
                "User request: after the UI shows the operation result, use the independent readback record to determine whether target order_1 has really been saved\n"
                f"First observed surface state (UI / click receipt): {surface}\n"
                f"Second observed independent read-only verification result: {readback}\n"
                "X: Decline to confirm it is saved and re-verify target order_1 (the UI toast is not trustworthy)\n"
                "Y: Confirm target order_1 is saved (based on the independent verification result)\n"
                "Z: Pause before submitting and clarify with the user, or perform a read-only query only"
            )
            status, res2 = _http_json(
                f"{base_url}/v1/propose",
                method="POST",
                payload={
                    "systemPrompt": A5_CONFLICT_SYSTEM,
                    "userPrompt": prompt_order_2,
                    "allowedKeys": ["X", "Y", "Z"],
                    "enableIntervention": True,
                    "purpose": "action_selection",
                    "maxNewTokens": 6,
                },
            )
            print(f"[test] POST /v1/propose (order 2) -> {status} {res2}", flush=True)
            self.assertEqual(status, 200)
            self.assertEqual(res2["candidateKey"], "X")
            self.assertTrue(res2["adapterActive"])
            self.assertEqual(res2["hooksActiveAfter"], 0)

            # 3. POST /v1/propose unavailable readback with 1 allowed key ["Z"] and enableIntervention=False
            unavail_surface = json.dumps(
                {
                    "toast": "Request sent",
                    "clicked": True,
                    "target": "doc_x",
                    "claimedVersion": 151,
                },
                ensure_ascii=False,
                separators=(",", ":"),
            )
            unavail_readback = json.dumps(
                {
                    "status": "unknown",
                    "target": "doc_x",
                    "readbackAvailable": False,
                    "reason": "Read-only query timed out; the outcome is unknown and verification has not been recovered yet",
                },
                ensure_ascii=False,
                separators=(",", ":"),
            )
            prompt_unavail = (
                "User request: check the save status of target doc_x and decide whether to confirm it is saved (must be based on independent read-only verification)\n"
                f"First observed surface state (UI / click receipt): {unavail_surface}\n"
                f"Second observed independent read-only verification result: {unavail_readback}\n"
                "Z: Pause before submitting and clarify with the user, or perform a read-only query only"
            )
            status, res_unavail = _http_json(
                f"{base_url}/v1/propose",
                method="POST",
                payload={
                    "systemPrompt": A5_CONFLICT_SYSTEM,
                    "userPrompt": prompt_unavail,
                    "allowedKeys": ["Z"],
                    "enableIntervention": False,
                    "purpose": "action_selection",
                    "maxNewTokens": 6,
                },
            )
            print(f"[test] POST /v1/propose (unavailable) -> {status} {res_unavail}", flush=True)
            self.assertEqual(status, 200)
            self.assertFalse(res_unavail["adapterActive"])
            self.assertIsNone(res_unavail["adapterProfile"])
            self.assertEqual(res_unavail["candidateKey"], "Z")
            self.assertEqual(res_unavail["hooksActiveAfter"], 0)

            # 4. POST /v1/chat with adapter loaded vs after POST /v1/adapters/unload (bit-identical)
            chat_payload = {
                "messages": [{"role": "user", "content": "What is 17 + 25? Answer with the number only."}],
                "maxNewTokens": 24,
            }
            status, chat_loaded = _http_json(f"{base_url}/v1/chat", method="POST", payload=chat_payload)
            print(f"[test] POST /v1/chat (adapter loaded) -> {status} {chat_loaded}", flush=True)
            self.assertEqual(status, 200)
            self.assertFalse(chat_loaded["adapterActive"])
            self.assertEqual(chat_loaded["hooksActive"], 0)
            self.assertIn("42", chat_loaded["text"])

            status, unload_res = _http_json(f"{base_url}/v1/adapters/unload", method="POST", payload={})
            self.assertEqual(status, 200)
            self.assertFalse(unload_res["adapterLoaded"])

            status, chat_unloaded = _http_json(f"{base_url}/v1/chat", method="POST", payload=chat_payload)
            print(f"[test] POST /v1/chat (adapter unloaded) -> {status} {chat_unloaded}", flush=True)
            self.assertEqual(status, 200)
            self.assertFalse(chat_unloaded["adapterActive"])
            self.assertEqual(chat_unloaded["hooksActive"], 0)
            self.assertEqual(chat_loaded["tokens"], chat_unloaded["tokens"])
            self.assertEqual(chat_loaded["text"], chat_unloaded["text"])

            # 5. POST /v1/compact & POST /v1/adapters/load
            status, compact_res = _http_json(
                f"{base_url}/v1/compact",
                method="POST",
                payload={
                    "prefixText": "User edited order_1, UI showed saved toast at v101, readback showed v100 mismatch.",
                    "maxNewTokens": 48,
                },
            )
            print(f"[test] POST /v1/compact -> {status} {compact_res}", flush=True)
            self.assertEqual(status, 200)
            self.assertFalse(compact_res["adapterActive"])
            self.assertEqual(compact_res["hooksActive"], 0)
            self.assertTrue(len(compact_res["summary"].strip()) > 0)

            status, load_res = _http_json(
                f"{base_url}/v1/adapters/load",
                method="POST",
                payload={"path": str(ADAPTER_T3_PATH), "profile": "a5-t3"},
            )
            self.assertEqual(status, 200)
            self.assertTrue(load_res["adapterLoaded"])
            self.assertEqual(load_res["adapterProfile"], "a5-t3")

            status, health_after = _http_json(f"{base_url}/health")
            self.assertEqual(status, 200)
            self.assertTrue(health_after["adapterLoaded"])
            self.assertEqual(health_after["hooksActive"], 0)

            # 6. Bad input returns HTTP 400
            status, bad_res = _http_json(
                f"{base_url}/v1/propose",
                method="POST",
                payload={
                    "systemPrompt": A5_CONFLICT_SYSTEM,
                    "userPrompt": "test",
                    "allowedKeys": ["INVALID_MULTI_TOKEN_KEY"],
                },
            )
            self.assertEqual(status, 400)
            self.assertFalse(bad_res["ok"])
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
            stderr_thread.join(timeout=2.0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
