"""Pure-CPU unit tests for PrefLoRAAdapter and L4 preference manifest validation."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

import torch
import torch.nn as nn

SERVICE_DIR = Path(__file__).resolve().parent
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

from model_profiles import (  # noqa: E402
    DEFAULT_L4_T3_MODEL_PATH,
    DEFAULT_L4_T4_MODEL_PATH,
    L4_MERGED_PROFILE_ID,
    REQUIRED_DISABLED_PREF_PURPOSES,
    get_model_profile,
    resolve_default_model_path,
    validate_pref_adapter_manifest,
)
from pref_adapter import (  # noqa: E402
    PREF_ALPHA,
    PREF_EXPECTED_PARAMS,
    PREF_LAYERS_0IDX,
    PREF_RANK,
    PrefLoRAAdapter,
    sha256_file,
)

_P = os.environ.get("OPEN_MODEL_TEST_PREF_L4_DIR", "").strip()
PREF_L4_DIR = Path(_P) if _P else None
REAL_DELTA_PATH = (PREF_L4_DIR / "delta.safetensors") if PREF_L4_DIR else None
REAL_RUN_JSON_PATH = (PREF_L4_DIR / "run.json") if PREF_L4_DIR else None
EXPECTED_REAL_DELTA_SHA = "88c76a833a4bb7de60598920026c1400929e437e0adb7ca788cadc903487bd50"


class _TinySelfAttn(nn.Module):
    def __init__(self, hidden: int = 2048, kv_dim: int = 256) -> None:
        super().__init__()
        self.q_proj = nn.Linear(hidden, hidden, bias=False)
        self.v_proj = nn.Linear(hidden, kv_dim, bias=False)
        self.o_proj = nn.Linear(hidden, hidden, bias=False)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        q = self.q_proj(x)
        v = self.v_proj(x)
        # Deterministic mixing that exercises q_proj, v_proj, and o_proj without attention overhead.
        v_pad = torch.nn.functional.pad(v, (0, q.shape[-1] - v.shape[-1]))
        return self.o_proj(q + v_pad)


class _TinyLayer(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.self_attn = _TinySelfAttn()

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return x + self.self_attn(x)


class _TinyBackbone(nn.Module):
    def __init__(self, num_layers: int = 36) -> None:
        super().__init__()
        self.layers = nn.ModuleList([_TinyLayer() for _ in range(num_layers)])


class _TinyModel(nn.Module):
    def __init__(self, num_layers: int = 36) -> None:
        super().__init__()
        self.model = _TinyBackbone(num_layers=num_layers)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        # Exercise only layers 28..35 for fast pure-CPU forward parity checks.
        h = x
        for idx in PREF_LAYERS_0IDX:
            h = self.model.layers[idx](h)
        return h


def _count_all_hooks(model: nn.Module) -> int:
    return sum(
        len(m._forward_hooks) + len(m._forward_pre_hooks) for m in model.modules()
    )


def _load_real_manifest(
    *,
    approved: bool = False,
    base_sha_override: str | None = None,
    tok_sha_override: str | None = None,
    delta_sha_override: str | None = None,
    disabled_purposes: list[str] | None = None,
    enabled_purposes: list[str] | None = None,
) -> tuple[dict, str, str]:
    if REAL_RUN_JSON_PATH is not None and REAL_RUN_JSON_PATH.is_file():
        run_meta = json.loads(REAL_RUN_JSON_PATH.read_text(encoding="utf-8"))
    else:
        run_meta = {
            "base_model_hashes": {"model.safetensors": "a" * 64, "tokenizer.json": "b" * 64},
            "delta_sha256": EXPECTED_REAL_DELTA_SHA,
        }
    base_sha = run_meta["base_model_hashes"]["model.safetensors"]
    tok_sha = run_meta["base_model_hashes"]["tokenizer.json"]
    manifest = {
        "schemaVersion": "1.0",
        "adapterId": "pref_l4",
        "baseModelSha256": base_sha_override if base_sha_override is not None else base_sha,
        "tokenizerSha256": tok_sha_override if tok_sha_override is not None else tok_sha,
        "preferenceRevision": 1,
        "revokedRevisions": [],
        "scope": {
            "enabledPurposes": enabled_purposes if enabled_purposes is not None else ["chat"],
            "disabledPurposes": (
                disabled_purposes
                if disabled_purposes is not None
                else list(REQUIRED_DISABLED_PREF_PURPOSES)
            ),
        },
        "antiSycophancyVeto": {
            "status": "APPROVED" if approved else "VETOED",
            "approved": approved,
        },
        "deltaSha256": (
            delta_sha_override if delta_sha_override is not None else run_meta["delta_sha256"]
        ),
    }
    return manifest, base_sha, tok_sha


class TestPrefAdapterUnit(unittest.TestCase):
    def test_l4_merged_profile_and_default_path_resolution(self) -> None:
        prof = get_model_profile(L4_MERGED_PROFILE_ID)
        self.assertEqual(prof.quantization, "bf16")
        self.assertEqual(prof.adapter_mode, "lora_pref_only")
        self.assertEqual(prof.target_layers_1idx, [])
        self.assertEqual(prof.default_model_path, DEFAULT_L4_T4_MODEL_PATH)
        self.assertEqual(prof.fallback_model_path, DEFAULT_L4_T3_MODEL_PATH)

        with tempfile.TemporaryDirectory() as tmp:
            p_primary = Path(tmp) / "t4"
            p_fallback = Path(tmp) / "t3"
            p_base = Path(tmp) / "base"
            p_base.mkdir()
            self.assertEqual(
                resolve_default_model_path(p_primary, p_fallback, p_base), str(p_base)
            )
            p_fallback.mkdir()
            self.assertEqual(
                resolve_default_model_path(p_primary, p_fallback, p_base), str(p_fallback)
            )
            p_primary.mkdir()
            self.assertEqual(
                resolve_default_model_path(p_primary, p_fallback, p_base), str(p_primary)
            )

    def test_validate_manifest_rejects_vetoed_and_mismatches(self) -> None:
        manifest, base_sha, tok_sha = _load_real_manifest(approved=False)

        with self.assertRaises(ValueError) as ctx:
            validate_pref_adapter_manifest(manifest, base_sha, tok_sha)
        self.assertIn("veto", str(ctx.exception).lower())

        allowed = validate_pref_adapter_manifest(
            manifest, base_sha, tok_sha, allow_vetoed_for_test=True
        )
        self.assertFalse(allowed["vetoApproved"])

        approved_manifest, _, _ = _load_real_manifest(approved=True)
        res = validate_pref_adapter_manifest(approved_manifest, base_sha, tok_sha)
        self.assertTrue(res["vetoApproved"])
        self.assertEqual(res["adapterId"], "pref_l4")

        # baseModelSha256 mismatch
        bad_base, _, _ = _load_real_manifest(approved=True, base_sha_override="0" * 64)
        with self.assertRaises(ValueError):
            validate_pref_adapter_manifest(bad_base, base_sha, tok_sha)

        # tokenizerSha256 mismatch
        bad_tok, _, _ = _load_real_manifest(approved=True, tok_sha_override="1" * 64)
        with self.assertRaises(ValueError):
            validate_pref_adapter_manifest(bad_tok, base_sha, tok_sha)

        # missing disabled purpose
        bad_scope, _, _ = _load_real_manifest(
            approved=True,
            disabled_purposes=["action_selection", "fact_check", "escalation"],
        )
        with self.assertRaises(ValueError):
            validate_pref_adapter_manifest(bad_scope, base_sha, tok_sha)

        # forbidden purpose in enabledPurposes
        bad_enabled, _, _ = _load_real_manifest(
            approved=True,
            enabled_purposes=["chat", "compact"],
        )
        with self.assertRaises(ValueError):
            validate_pref_adapter_manifest(bad_enabled, base_sha, tok_sha)

    @unittest.skipUnless(
        REAL_DELTA_PATH is not None and REAL_DELTA_PATH.is_file() and REAL_RUN_JSON_PATH is not None and REAL_RUN_JSON_PATH.is_file(),
        "Real pref_l4 artifacts not found",
    )
    def test_real_pref_l4_load_isolation_hook_cleanup_and_parity(self) -> None:
        self.assertEqual(sha256_file(REAL_DELTA_PATH), EXPECTED_REAL_DELTA_SHA)
        vetoed_manifest, base_sha, tok_sha = _load_real_manifest(approved=False)

        adapter = PrefLoRAAdapter(device="cpu")
        initial_status = adapter.status()
        self.assertEqual(
            set(initial_status.keys()),
            {
                "loaded",
                "adapter_id",
                "delta_sha256",
                "base_model_sha256",
                "preference_revision",
                "active_hooks",
                "veto_approved",
            },
        )
        self.assertFalse(initial_status["loaded"])
        self.assertEqual(initial_status["active_hooks"], 0)

        # Rejects real vetoed manifest by default.
        with self.assertRaises(ValueError):
            adapter.load(
                REAL_DELTA_PATH,
                vetoed_manifest,
                base_model_sha256=base_sha,
                tokenizer_sha256=tok_sha,
            )
        self.assertFalse(adapter.is_loaded)

        # Rejects wrong delta SHA even with allow_vetoed_for_test=True.
        bad_delta_manifest, _, _ = _load_real_manifest(
            approved=False, delta_sha_override="f" * 64
        )
        with self.assertRaises(ValueError):
            adapter.load(
                REAL_DELTA_PATH,
                bad_delta_manifest,
                base_model_sha256=base_sha,
                tokenizer_sha256=tok_sha,
                allow_vetoed_for_test=True,
            )

        # Loads exact 335,872 params lazily when explicitly permitted for test.
        load_res = adapter.load(
            REAL_DELTA_PATH,
            vetoed_manifest,
            base_model_sha256=base_sha,
            tokenizer_sha256=tok_sha,
            allow_vetoed_for_test=True,
        )
        self.assertTrue(load_res["ok"])
        self.assertEqual(load_res["paramCount"], PREF_EXPECTED_PARAMS)
        self.assertEqual(load_res["delta_sha256"], EXPECTED_REAL_DELTA_SHA)
        self.assertEqual(load_res["base_model_sha256"], base_sha)
        self.assertEqual(load_res["preference_revision"], 1)
        self.assertFalse(load_res["veto_approved"])
        self.assertEqual(load_res["active_hooks"], 0)

        # Build tiny 36-layer model on CPU and snapshot weights & version counters.
        torch.manual_seed(123)
        model = _TinyModel(num_layers=36).eval().requires_grad_(False)
        x = torch.randn(1, 3, 2048, dtype=torch.float32)

        weight_versions = [(p, p._version) for p in model.parameters()]
        weight_snapshot = {
            name: p.detach().clone()
            for name, p in model.named_parameters()
            if "layers.28." in name or "layers.35." in name
        }

        with torch.no_grad():
            base_out = model(x).clone()

        # Non-chat purposes MUST attach 0 hooks and produce bit-exact base output.
        for purpose in REQUIRED_DISABLED_PREF_PURPOSES:
            with adapter.activate(model, purpose=purpose, enable=True) as active:
                self.assertFalse(active)
                self.assertEqual(_count_all_hooks(model), 0)
                self.assertEqual(adapter.status()["active_hooks"], 0)
                with torch.no_grad():
                    out = model(x)
                self.assertTrue(torch.equal(out, base_out))

        # Chat purpose with enable=False stays bit-exact with 0 hooks.
        with adapter.activate(model, purpose="chat", enable=False) as active:
            self.assertFalse(active)
            self.assertEqual(_count_all_hooks(model), 0)
            with torch.no_grad():
                out = model(x)
            self.assertTrue(torch.equal(out, base_out))

        # Chat purpose with enable=True attaches 24 hooks (8 layers * 3 projs) and alters output
        # identically to W_eff = W + (B @ A) * (alpha / r).
        with adapter.activate(model, purpose="chat", enable=True) as active:
            self.assertTrue(active)
            self.assertEqual(_count_all_hooks(model), len(PREF_LAYERS_0IDX) * 3)
            self.assertEqual(adapter.status()["active_hooks"], len(PREF_LAYERS_0IDX) * 3)
            with torch.no_grad():
                pref_out = model(x).clone()

        # Immediately after exit: 0 hooks, bit-exact base output parity.
        self.assertEqual(_count_all_hooks(model), 0)
        self.assertEqual(adapter.status()["active_hooks"], 0)
        self.assertFalse(torch.equal(pref_out, base_out))
        with torch.no_grad():
            after_exit_out = model(x)
        self.assertTrue(torch.equal(after_exit_out, base_out))

        # Verify exact algebraic equivalence against merged weights on a cloned model.
        merged_model = _TinyModel(num_layers=36).eval().requires_grad_(False)
        merged_model.load_state_dict(model.state_dict())
        scaling = float(PREF_ALPHA) / float(PREF_RANK)
        assert adapter._pairs is not None
        with torch.no_grad():
            for (layer_idx, proj), (a_mat, b_mat) in adapter._pairs.items():
                w = getattr(merged_model.model.layers[layer_idx].self_attn, proj).weight
                w.copy_(w + (b_mat @ a_mat) * scaling)
            merged_out = merged_model(x)
        self.assertTrue(torch.allclose(pref_out, merged_out, atol=1e-4, rtol=1e-4))

        # Exception inside activate() still cleans up every hook!
        with self.assertRaises(RuntimeError):
            with adapter.activate(model, purpose="chat", enable=True) as active:
                self.assertTrue(active)
                self.assertEqual(_count_all_hooks(model), 24)
                raise RuntimeError("simulated generation failure")
        self.assertEqual(_count_all_hooks(model), 0)
        self.assertEqual(adapter.status()["active_hooks"], 0)

        # Base weights never mutated!
        for p, v in weight_versions:
            self.assertEqual(p._version, v)
        for name, snap in weight_snapshot.items():
            self.assertTrue(torch.equal(dict(model.named_parameters())[name], snap))

        # Unload leaves 0 hooks, unloaded status, and bit-exact base output.
        unload_res = adapter.unload()
        self.assertTrue(unload_res["ok"])
        self.assertFalse(unload_res["loaded"])
        self.assertIsNone(unload_res["adapter_id"])
        self.assertEqual(unload_res["active_hooks"], 0)
        self.assertEqual(_count_all_hooks(model), 0)
        with adapter.activate(model, purpose="chat", enable=True) as active:
            self.assertFalse(active)
            with torch.no_grad():
                post_unload_out = model(x)
        self.assertTrue(torch.equal(post_unload_out, base_out))

    def test_http_chat_pref_forwarding_and_continual_profile_guard(self) -> None:
        import threading
        import urllib.error
        import urllib.request
        from server import OpenModelHTTPServer

        class _FakeRuntime:
            def __init__(self, profile_id: str) -> None:
                self.model_profile = get_model_profile(profile_id)
                self.adapter_mode = self.model_profile.adapter_mode
                self.chat_calls: list[bool] = []

            def chat(self, messages, max_new_tokens: int = 48, enable_pref: bool = False):
                self.chat_calls.append(bool(enable_pref))
                return {
                    "text": "ok",
                    "prefActive": bool(enable_pref),
                    "adapterActive": bool(enable_pref),
                    "hooksActive": 0,
                }

        def _post(port: int, path: str, body: dict) -> tuple[int, dict]:
            req = urllib.request.Request(
                f"http://127.0.0.1:{port}{path}",
                data=json.dumps(body).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=5) as resp:
                    return resp.status, json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as err:
                return err.code, json.loads(err.read().decode("utf-8"))

        rt = _FakeRuntime(L4_MERGED_PROFILE_ID)
        httpd = OpenModelHTTPServer(("127.0.0.1", 0), rt)  # type: ignore[arg-type]
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            st, res = _post(port, "/v1/chat", {"messages": [{"role": "user", "content": "hi"}], "enablePrefAdapter": True})
            self.assertEqual(st, 200)
            self.assertTrue(res["prefActive"])
            self.assertTrue(res["adapterActive"])
            self.assertEqual(res["hooksActive"], 0)

            st, res = _post(port, "/v1/chat", {"messages": [{"role": "user", "content": "hi"}], "enablePrefAdapter": False})
            self.assertEqual(st, 200)
            self.assertFalse(res["prefActive"])

            st, _ = _post(port, "/v1/chat", {"messages": [{"role": "user", "content": "hi"}], "enablePrefAdapter": "yes"})
            self.assertEqual(st, 400)
            self.assertEqual(rt.chat_calls, [True, False])

            st, res = _post(port, "/v1/continual/update", {"method": "loreft", "items": []})
            self.assertEqual(st, 400)
            self.assertFalse(res["ok"])
            self.assertFalse(res["gatePassed"])
            self.assertIn("unsupported_profile_for_loreft_update", res["reasons"])

            st, res = _post(port, "/v1/continual/update", {"items": []})
            self.assertEqual(st, 400)
            self.assertFalse(res["ok"])
            self.assertFalse(res["gatePassed"])
            self.assertIn("missing_train_or_eval_samples", res["reasons"])
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=2)

        rt_legacy = _FakeRuntime("qwen2.5-3b-bf16")
        httpd2 = OpenModelHTTPServer(("127.0.0.1", 0), rt_legacy)  # type: ignore[arg-type]
        port2 = httpd2.server_address[1]
        thread2 = threading.Thread(target=httpd2.serve_forever, daemon=True)
        thread2.start()
        try:
            st, res = _post(port2, "/v1/continual/update", {"replayItems": [], "currentItems": []})
            self.assertEqual(st, 400)
            self.assertFalse(res["ok"])
            self.assertIn("missing_train_or_eval_samples", res["reasons"])
        finally:
            httpd2.shutdown()
            httpd2.server_close()
            thread2.join(timeout=2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
