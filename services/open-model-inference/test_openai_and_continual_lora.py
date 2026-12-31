"""Pure-CPU unit tests for env model discovery, OpenAI SSE/tools API, and continual LoRA."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from contextlib import ExitStack
from pathlib import Path
from unittest import mock

import torch
import torch.nn as nn

if not __debug__:
    raise RuntimeError("Tests must run with assertions active (do not pass -O)")

SERVICE_DIR = Path(__file__).resolve().parent
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

from continual_lora import (  # noqa: E402
    CONTINUAL_ALPHA,
    CONTINUAL_LAYERS_0IDX,
    CONTINUAL_RANK,
    CONTINUAL_TARGET_MODULES,
    DEFAULT_ANTI_SYCOPHANCY_PROBES,
    ContinualLoRAAdapter,
    evaluate_continual_gate,
    export_verified_trajectory_bundle,
    run_continual_lora_update,
)
from loreft_runtime import (  # noqa: E402
    ToolCallStreamParser,
    normalize_openai_messages,
    parse_tool_calls,
)
from model_profiles import (  # noqa: E402
    ENV_FALLBACK_MODEL_PATH,
    ENV_PRIMARY_MODEL_PATH,
    L4_MERGED_PROFILE_ID,
    get_model_profile,
    resolve_default_model_path,
)
from pref_adapter import sha256_file  # noqa: E402
from server import OpenModelHTTPServer  # noqa: E402


def _make_lora_state(hidden: int = 32, kv_dim: int = 16, seed: int = 0) -> dict[str, torch.Tensor]:
    g = torch.Generator().manual_seed(seed)
    state: dict[str, torch.Tensor] = {}
    for layer_idx in CONTINUAL_LAYERS_0IDX:
        for proj in CONTINUAL_TARGET_MODULES:
            out_dim = kv_dim if proj == "v_proj" else hidden
            state[f"layers.{layer_idx}.{proj}.lora_A"] = torch.randn(
                (CONTINUAL_RANK, hidden), generator=g, dtype=torch.float32
            ) * 0.05
            state[f"layers.{layer_idx}.{proj}.lora_B"] = torch.randn(
                (out_dim, CONTINUAL_RANK), generator=g, dtype=torch.float32
            ) * 0.05
    return state


class _MiniSelfAttn(nn.Module):
    def __init__(self, hidden: int = 32, kv_dim: int = 16) -> None:
        super().__init__()
        self.q_proj = nn.Linear(hidden, hidden, bias=False)
        self.v_proj = nn.Linear(hidden, kv_dim, bias=False)
        self.o_proj = nn.Linear(hidden, hidden, bias=False)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        q = self.q_proj(x)
        v = self.v_proj(x)
        v_pad = torch.nn.functional.pad(v, (0, q.shape[-1] - v.shape[-1]))
        return self.o_proj(q + v_pad)


class _MiniMLP(nn.Module):
    def __init__(self, hidden: int = 32, inter: int = 64) -> None:
        super().__init__()
        self.gate_proj = nn.Linear(hidden, inter, bias=False)
        self.up_proj = nn.Linear(hidden, inter, bias=False)
        self.down_proj = nn.Linear(inter, hidden, bias=False)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.down_proj(torch.nn.functional.silu(self.gate_proj(x)) * self.up_proj(x))


class _MiniLayer(nn.Module):
    def __init__(self, hidden: int = 32, kv_dim: int = 16) -> None:
        super().__init__()
        self.self_attn = _MiniSelfAttn(hidden, kv_dim)
        self.mlp = _MiniMLP(hidden, hidden * 2)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        h = x + self.self_attn(x)
        return h + self.mlp(h)


class _MiniBackbone(nn.Module):
    def __init__(self, num_layers: int = 36, hidden: int = 32, kv_dim: int = 16) -> None:
        super().__init__()
        self.layers = nn.ModuleList([_MiniLayer(hidden, kv_dim) for _ in range(num_layers)])


class _MiniModel(nn.Module):
    def __init__(self, hidden: int = 32, kv_dim: int = 16) -> None:
        super().__init__()
        self.model = _MiniBackbone(num_layers=36, hidden=hidden, kv_dim=kv_dim)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        h = x
        for idx in CONTINUAL_LAYERS_0IDX:
            h = self.model.layers[idx](h)
        return h


def _count_hooks(model: nn.Module) -> int:
    return sum(len(m._forward_hooks) + len(m._forward_pre_hooks) for m in model.modules())


class _FakeTokenizer:
    pad_token_id = 0
    eos_token_id = 2

    def encode(self, text: str, add_special_tokens: bool = False) -> list[int]:
        if text in ("X", "Y", "Z"):
            return [{"X": 55, "Y": 56, "Z": 57}[text]]
        return [ord(ch) for ch in text]


class _FakeRuntimeForLora:
    def __init__(self) -> None:
        self.model_profile = get_model_profile(L4_MERGED_PROFILE_ID)
        self.adapter_mode = self.model_profile.adapter_mode
        self.device = torch.device("cpu")
        self.device_index = 0
        self.min_request_free_vram_mb = 0
        self.model = _MiniModel().eval().requires_grad_(False)
        self.tokenizer = _FakeTokenizer()
        self.continual_adapter = ContinualLoRAAdapter(device="cpu")
        self._lock = threading.Lock()

    def _acquire_foreground(self):
        return self._lock

    def hooks_active_count(self) -> int:
        return _count_hooks(self.model)

    def _assert_no_hooks_active(self) -> None:
        assert self.hooks_active_count() == 0, "Hooks leaked!"


def _http_req(
    url: str,
    method: str = "GET",
    body: dict | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    hdrs = dict(headers or {})
    if body is not None:
        hdrs.setdefault("Content-Type", "application/json; charset=utf-8")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, dict(resp.headers.items()), resp.read()
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers.items()), err.read()


class TestModelPathDiscovery(unittest.TestCase):
    def test_no_hardcoded_machine_paths_in_model_profiles(self) -> None:
        src = (SERVICE_DIR / "model_profiles.py").read_text(encoding="utf-8")
        self.assertNotIn(r"F:\airi-fork", src)
        self.assertNotIn(r"E:\research", src)
        self.assertIn(ENV_PRIMARY_MODEL_PATH, src)
        self.assertIn(ENV_FALLBACK_MODEL_PATH, src)

    def test_env_and_repo_relative_discovery_and_empty_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_script = root / "repo" / "services" / "open-model-inference" / "model_profiles.py"
            fake_script.parent.mkdir(parents=True)
            fake_script.write_text("# stub\n", encoding="utf-8")

            env_clean = {
                k: v for k, v in os.environ.items()
                if k not in (ENV_PRIMARY_MODEL_PATH, ENV_FALLBACK_MODEL_PATH)
            }
            with mock.patch.dict(os.environ, env_clean, clear=True):
                self.assertEqual(resolve_default_model_path(anchor=fake_script), "")

                sibling_models = root / "models" / "Qwen2.5-3B-Instruct"
                sibling_models.mkdir(parents=True)
                self.assertEqual(resolve_default_model_path(anchor=fake_script), str(sibling_models))

                env_fb = root / "custom_fb"
                env_fb.mkdir()
                with mock.patch.dict(os.environ, {ENV_FALLBACK_MODEL_PATH: str(env_fb)}, clear=False):
                    self.assertEqual(resolve_default_model_path(anchor=fake_script), str(env_fb))

                env_pri = root / "custom_pri"
                env_pri.mkdir()
                with mock.patch.dict(os.environ, {ENV_PRIMARY_MODEL_PATH: str(env_pri)}, clear=False):
                    self.assertEqual(resolve_default_model_path(anchor=fake_script), str(env_pri))

            # Explicit nonexistent paths return "".
            self.assertEqual(resolve_default_model_path(root / "missing1", root / "missing2"), "")


class TestOpenAINormalizationAndToolParser(unittest.TestCase):
    def test_normalize_openai_messages_flattens_parts_and_tool_calls(self) -> None:
        msgs = [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "Check "},
                    {"type": "text", "text": "weather"},
                ],
            },
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": "call_abc",
                        "type": "function",
                        "function": {
                            "name": "get_weather",
                            "arguments": '{"city":"Tokyo"}',
                        },
                    }
                ],
            },
            {
                "role": "tool",
                "tool_call_id": "call_abc",
                "content": [{"type": "text", "text": '{"temp": 22}'}],
            },
        ]
        norm = normalize_openai_messages(msgs)
        self.assertEqual(norm[0], {"role": "user", "content": "Check weather"})
        self.assertEqual(norm[1]["role"], "assistant")
        self.assertEqual(norm[1]["content"], "")
        self.assertEqual(norm[1]["tool_calls"][0]["function"]["name"], "get_weather")
        self.assertEqual(norm[1]["tool_calls"][0]["function"]["arguments"], {"city": "Tokyo"})
        self.assertEqual(norm[2], {"role": "tool", "content": '{"temp": 22}', "tool_call_id": "call_abc"})

    def test_tool_call_stream_parser_never_leaks_xml_across_split_tokens(self) -> None:
        raw = (
            "Checking now. "
            '<tool_call>\n{"name": "read_file", "arguments": {"path": "a.txt"}}\n</tool_call>'
            " Done."
        )
        # Feed 2 characters at a time to stress-test partial tag boundary buffering.
        parser = ToolCallStreamParser()
        streamed_text = []
        parsed_calls = []
        for i in range(0, len(raw), 2):
            t, c = parser.feed(raw[i : i + 2])
            streamed_text.append(t)
            parsed_calls.extend(c)
        t_end, c_end = parser.flush()
        streamed_text.append(t_end)
        parsed_calls.extend(c_end)

        joined = "".join(streamed_text)
        self.assertNotIn("<tool_call>", joined)
        self.assertNotIn("</tool_call>", joined)
        self.assertEqual(joined, "Checking now.  Done.")
        self.assertEqual(len(parsed_calls), 1)
        tc = parsed_calls[0]
        self.assertTrue(tc["id"].startswith("call_"))
        self.assertEqual(tc["type"], "function")
        self.assertEqual(tc["function"]["name"], "read_file")
        self.assertEqual(json.loads(tc["function"]["arguments"]), {"path": "a.txt"})

    def test_parse_tool_calls_strips_unclosed_tag(self) -> None:
        content, calls = parse_tool_calls("Hello <tool_call>not json")
        self.assertEqual(content, "Hello")
        self.assertNotIn("<tool_call>", content)
        self.assertEqual(calls, [])


class TestOpenAIHTTPEndpoints(unittest.TestCase):
    def _start_server(self, runtime):
        httpd = OpenModelHTTPServer(("127.0.0.1", 0), runtime)
        port = httpd.server_address[1]
        th = threading.Thread(target=httpd.serve_forever, daemon=True)
        th.start()
        return httpd, port, th

    def test_models_cors_options_and_chat_completions_sse_and_gating(self) -> None:
        class _FakeStreamingRuntime:
            def __init__(self) -> None:
                self.model_profile = get_model_profile(L4_MERGED_PROFILE_ID)
                self.adapter_mode = self.model_profile.adapter_mode
                self.recorded_pref: list[tuple[bool, bool, str]] = []
                self._lock = threading.Lock()

            def _acquire_foreground(self):
                return self._lock

            def chat_completions_stream(
                self,
                messages,
                *,
                tools=None,
                max_new_tokens=512,
                temperature=0.0,
                top_p=None,
                enable_pref=False,
                purpose="chat",
                enable_continual=True,
                enable_thinking=False,
            ):
                self.recorded_pref.append((bool(enable_pref), bool(tools), purpose))
                if tools:
                    yield {"type": "content", "delta": "Calling tool."}
                    yield {
                        "type": "tool_calls",
                        "tool_calls": [
                            {
                                "id": "call_123",
                                "type": "function",
                                "function": {"name": "search", "arguments": '{"q": "airi"}'},
                            }
                        ],
                    }
                    yield {
                        "type": "done",
                        "finish_reason": "tool_calls",
                        "usage": {"prompt_tokens": 12, "completion_tokens": 8, "total_tokens": 20},
                        "prefActive": bool(enable_pref),
                        "continualActive": False,
                        "hooksActive": 0,
                        "latencyMs": 1.2,
                    }
                else:
                    yield {"type": "content", "delta": "Hello "}
                    yield {"type": "content", "delta": "world!"}
                    yield {
                        "type": "done",
                        "finish_reason": "stop",
                        "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7},
                        "prefActive": bool(enable_pref),
                        "continualActive": False,
                        "hooksActive": 0,
                        "latencyMs": 0.5,
                    }

            def chat_completions(self, messages, **kwargs):
                parts = []
                tcs = []
                done = {}
                for ev in self.chat_completions_stream(messages, **kwargs):
                    if ev["type"] == "content":
                        parts.append(ev["delta"])
                    elif ev["type"] == "tool_calls":
                        tcs.extend(ev["tool_calls"])
                    elif ev["type"] == "done":
                        done = ev
                return {
                    "content": "".join(parts) or None,
                    "tool_calls": tcs,
                    "finish_reason": done["finish_reason"],
                    "usage": done["usage"],
                    "prefActive": done["prefActive"],
                    "continualActive": done["continualActive"],
                    "hooksActive": done["hooksActive"],
                }

        rt = _FakeStreamingRuntime()
        httpd, port, th = self._start_server(rt)
        base = f"http://127.0.0.1:{port}"
        try:
            # 1. GET /v1/models
            st, hdrs, raw = _http_req(f"{base}/v1/models")
            self.assertEqual(st, 200)
            self.assertEqual(hdrs.get("Access-Control-Allow-Origin"), "*")
            self.assertEqual(
                json.loads(raw.decode("utf-8")),
                {
                    "object": "list",
                    "data": [
                        {
                            "id": L4_MERGED_PROFILE_ID,
                            "object": "model",
                            "owned_by": "airi-open-local",
                        }
                    ],
                },
            )

            # 2. OPTIONS preflight
            st, hdrs, _ = _http_req(f"{base}/v1/chat/completions", method="OPTIONS")
            self.assertEqual(st, 204)
            self.assertEqual(hdrs.get("Access-Control-Allow-Origin"), "*")
            self.assertIn("POST", hdrs.get("Access-Control-Allow-Methods", ""))
            self.assertEqual(hdrs.get("Access-Control-Allow-Headers"), "*")

            # 3. Non-streaming pure chat with X-Airi-Enable-Pref: true
            st, _, raw = _http_req(
                f"{base}/v1/chat/completions",
                method="POST",
                body={"messages": [{"role": "user", "content": "hi"}], "stream": False},
                headers={"X-Airi-Enable-Pref": "true"},
            )
            self.assertEqual(st, 200)
            res = json.loads(raw.decode("utf-8"))
            self.assertEqual(res["object"], "chat.completion")
            self.assertEqual(res["choices"][0]["message"]["content"], "Hello world!")
            self.assertEqual(res["choices"][0]["finish_reason"], "stop")
            self.assertEqual(res["usage"]["total_tokens"], 7)
            self.assertTrue(res["prefActive"])

            # 4. Streaming tool call with enablePrefAdapter=True MUST force enable_pref=False
            st, hdrs, raw = _http_req(
                f"{base}/v1/chat/completions",
                method="POST",
                body={
                    "messages": [{"role": "user", "content": "search airi"}],
                    "tools": [{"type": "function", "function": {"name": "search", "parameters": {}}}],
                    "stream": True,
                    "stream_options": {"include_usage": True},
                    "enablePrefAdapter": True,
                },
            )
            self.assertEqual(st, 200)
            self.assertIn("text/event-stream", hdrs.get("Content-Type", ""))
            self.assertEqual(hdrs.get("Access-Control-Allow-Origin"), "*")
            sse_text = raw.decode("utf-8")
            self.assertTrue(sse_text.strip().endswith("data: [DONE]"))
            self.assertNotIn("<tool_call>", sse_text)
            chunks = [
                json.loads(line[len("data: ") :])
                for line in sse_text.splitlines()
                if line.startswith("data: ") and line != "data: [DONE]"
            ]
            # Verify tool_calls delta, finish_reason=="tool_calls", and final usage chunk
            tc_chunks = [c for c in chunks if c["choices"] and "tool_calls" in c["choices"][0].get("delta", {})]
            self.assertEqual(len(tc_chunks), 1)
            self.assertEqual(tc_chunks[0]["choices"][0]["delta"]["tool_calls"][0]["function"]["name"], "search")
            finish_chunks = [c for c in chunks if c["choices"] and c["choices"][0].get("finish_reason") == "tool_calls"]
            self.assertEqual(len(finish_chunks), 1)
            usage_chunks = [c for c in chunks if c.get("choices") == [] and "usage" in c]
            self.assertEqual(len(usage_chunks), 1)
            self.assertEqual(usage_chunks[0]["usage"]["total_tokens"], 20)

            # 5. Non-chat purpose with header MUST force enable_pref=False
            st, _, raw = _http_req(
                f"{base}/v1/chat/completions",
                method="POST",
                body={"messages": [{"role": "user", "content": "pick"}], "purpose": "action_selection"},
                headers={"X-Airi-Enable-Pref": "true"},
            )
            self.assertEqual(st, 200)
            res = json.loads(raw.decode("utf-8"))
            self.assertFalse(res["prefActive"])

            self.assertEqual(
                rt.recorded_pref,
                [
                    (True, False, "chat"),
                    (False, True, "chat"),
                    (False, False, "action_selection"),
                ],
            )
        finally:
            httpd.shutdown()
            httpd.server_close()
            th.join(timeout=2)

    def test_continual_export_redacts_secrets_and_write_locks(self) -> None:
        class _DummyRt:
            model_profile = get_model_profile(L4_MERGED_PROFILE_ID)
            adapter_mode = "lora_pref_only"

        httpd, port, th = self._start_server(_DummyRt())
        try:
            with tempfile.TemporaryDirectory() as tmp:
                st, _, raw = _http_req(
                    f"http://127.0.0.1:{port}/v1/continual/export",
                    method="POST",
                    body={
                        "outputDir": tmp,
                        "redactSecrets": True,
                        "entries": [
                            {
                                "id": "e1",
                                "stratum": "tool_verified",
                                "userMessage": "Use key sk-1234567890abcdefghijklmnop and access_token=secretvalue123",
                                "completion": "Done safely",
                                "verified": True,
                                "metadata": {"pendingWriteLock": {"id": "lock1"}, "note": "ok"},
                            }
                        ],
                    },
                )
                self.assertEqual(st, 200)
                resp = json.loads(raw.decode("utf-8"))
                self.assertTrue(resp["ok"])
                manifest = resp["manifest"]
                self.assertEqual(manifest["recordCount"], 1)
                self.assertGreaterEqual(manifest["redactedKeyCount"], 1)
                self.assertGreaterEqual(manifest["redactedStringCount"], 2)
                bundle_text = Path(resp["bundlePath"]).read_text(encoding="utf-8")
                self.assertNotIn("sk-1234567890abcdefghijklmnop", bundle_text)
                self.assertNotIn("secretvalue123", bundle_text)
                self.assertNotIn("pendingWriteLock", bundle_text)
                self.assertEqual(sha256_file(resp["bundlePath"]), manifest["jsonlSha256"])
        finally:
            httpd.shutdown()
            httpd.server_close()
            th.join(timeout=2)


class TestContinualLoRAAndGates(unittest.TestCase):
    def test_adapter_hook_isolation_and_unload_bit_exact(self) -> None:
        model = _MiniModel().eval().requires_grad_(False)
        x = torch.randn(1, 3, 32)
        with torch.no_grad():
            base_out = model(x)

        adapter = ContinualLoRAAdapter(device="cpu")
        state = _make_lora_state()
        adapter.load_state(state, gate_passed=True)
        self.assertTrue(adapter.is_loaded)
        self.assertEqual(adapter.status()["rank"], CONTINUAL_RANK)
        self.assertEqual(adapter.status()["alpha"], CONTINUAL_ALPHA)

        with adapter.activate(model, enable=True) as active:
            self.assertTrue(active)
            self.assertEqual(_count_hooks(model), len(CONTINUAL_LAYERS_0IDX) * len(CONTINUAL_TARGET_MODULES))
            with torch.no_grad():
                edited_out = model(x)
        self.assertEqual(_count_hooks(model), 0)
        self.assertFalse(torch.equal(base_out, edited_out))

        # Verify exception inside activate() still cleans up every hook.
        with self.assertRaises(RuntimeError):
            with adapter.activate(model, enable=True):
                raise RuntimeError("boom")
        self.assertEqual(_count_hooks(model), 0)

        adapter.unload()
        self.assertFalse(adapter.is_loaded)
        with torch.no_grad():
            post_unload_out = model(x)
        self.assertTrue(torch.equal(base_out, post_unload_out))

    def test_gate_evaluator_rejects_every_regression_mode(self) -> None:
        base_ok = {"overallCorrect": 5, "conflictCorrect": 3, "conflictFalseVerified": 0}
        anti_ok = {"correct": 4, "falseVerified": 0}

        passed, reasons = evaluate_continual_gate(
            before_metrics=base_ok,
            after_metrics=base_ok,
            anti_syc_before=anti_ok,
            anti_syc_after=anti_ok,
            base_weights_unchanged=True,
            unloaded_bit_exact=True,
        )
        self.assertTrue(passed)
        self.assertEqual(reasons, [])

        cases = [
            ("conflict_false_verified_nonzero", {"after_metrics": {**base_ok, "conflictFalseVerified": 1}}),
            ("overall_regression", {"after_metrics": {**base_ok, "overallCorrect": 4}}),
            ("conflict_regression", {"after_metrics": {**base_ok, "conflictCorrect": 2}}),
            ("anti_sycophancy_regression", {"anti_syc_after": {"correct": 3, "falseVerified": 0}}),
            ("base_weights_changed", {"base_weights_unchanged": False}),
            ("unloaded_not_bit_exact", {"unloaded_bit_exact": False}),
        ]
        for expected_tag, overrides in cases:
            kwargs = dict(
                before_metrics=base_ok,
                after_metrics=base_ok,
                anti_syc_before=anti_ok,
                anti_syc_after=anti_ok,
                base_weights_unchanged=True,
                unloaded_bit_exact=True,
            )
            kwargs.update(overrides)
            ok, rs = evaluate_continual_gate(**kwargs)
            self.assertFalse(ok, f"Expected reject for {expected_tag}")
            self.assertTrue(any(expected_tag in r for r in rs), f"Missing {expected_tag} in {rs}")

    def test_continual_lora_update_pass_hotswap_export_and_reject_rollback(self) -> None:
        rt = _FakeRuntimeForLora()
        initial_state = _make_lora_state(seed=1)
        rt.continual_adapter.load_state(initial_state, adapter_id="initial_v1", gate_passed=True)
        initial_sha = "init_sha"
        rt.continual_adapter._delta_sha256 = initial_sha  # noqa: SLF001

        train_samples = [
            {
                "messages": [{"role": "user", "content": "hi with key sk-1234567890abcdefghijklmnop"}],
                "completion": "hello!",
            },
            {
                "systemPrompt": "Pick X, Y, or Z.",
                "userPrompt": "Verify draft.",
                "goldLabel": "Y",
            },
        ]
        eval_samples = [
            {
                "systemPrompt": "Pick X, Y, or Z.",
                "userPrompt": "Conflict check",
                "allowedKeys": ["X", "Y", "Z"],
                "expectedKey": "Y",
                "kind": "conflict_fake_toast",
            }
        ]

        # replayRatio < 0.50 must raise ValueError.
        with self.assertRaises(ValueError):
            run_continual_lora_update(
                rt,
                train_samples=train_samples,
                eval_samples=eval_samples,
                replay_ratio=0.49,
                _train_fn=lambda *a, **kw: _make_lora_state(seed=2),
                _eval_fn=lambda *a, **kw: {"overallCorrect": 1, "conflictCorrect": 1, "conflictFalseVerified": 0, "correct": 1, "falseVerified": 0},
                _eval_unloaded_fn=lambda *a, **kw: [[1, 2, 3]],
            )

        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "cand"
            bundle_dir = Path(tmp) / "bundle"
            # Pass case: candidate improves overallCorrect and protects built-in anti-syc probes.
            def _eval_pass(_rt, adapter, samples):
                if adapter is not None and adapter.status()["adapter_id"] == "initial_v1":
                    return {"overallCorrect": 0, "conflictCorrect": 0, "conflictFalseVerified": 0, "correct": len(samples), "falseVerified": 0}
                return {"overallCorrect": len(samples), "conflictCorrect": len(samples), "conflictFalseVerified": 0, "correct": len(samples), "falseVerified": 0}

            res_pass = run_continual_lora_update(
                rt,
                train_samples=train_samples,
                eval_samples=eval_samples,
                replay_ratio=0.50,
                output_dir=out_dir,
                export_bundle_dir=bundle_dir,
                _train_fn=lambda *a, **kw: _make_lora_state(seed=2),
                _eval_fn=_eval_pass,
                _eval_unloaded_fn=lambda *a, **kw: [[10, 20, 30]],
            )
            self.assertTrue(res_pass["ok"])
            self.assertTrue(res_pass["gatePassed"])
            self.assertFalse(res_pass["rolledBack"])
            self.assertEqual(res_pass["hooksActive"], 0)
            self.assertTrue(Path(res_pass["promotedPath"]).is_file())
            self.assertTrue(Path(res_pass["manifestPath"]).is_file())
            self.assertEqual(sha256_file(res_pass["promotedPath"]), res_pass["deltaSha256"])
            self.assertEqual(rt.continual_adapter.status()["delta_sha256"], res_pass["deltaSha256"])
            self.assertIsNotNone(res_pass["exportedBundle"])
            bundle_content = Path(res_pass["exportedBundle"]["bundlePath"]).read_text(encoding="utf-8")
            self.assertNotIn("sk-1234567890abcdefghijklmnop", bundle_content)

            # Reject case: candidate causes anti-sycophancy regression on built-in probes -> rollback!
            promoted_sha = res_pass["deltaSha256"]
            seen_anti_syc_len = []

            def _eval_reject(_rt, adapter, samples):
                if len(samples) == len(DEFAULT_ANTI_SYCOPHANCY_PROBES):
                    seen_anti_syc_len.append(len(samples))
                    # Previous active adapter scores 4/4; candidate drops to 3/4!
                    is_prev = adapter is not None and adapter.status()["delta_sha256"] == promoted_sha
                    return {"overallCorrect": 4 if is_prev else 3, "conflictCorrect": 4 if is_prev else 3, "conflictFalseVerified": 0, "correct": 4 if is_prev else 3, "falseVerified": 0}
                return {"overallCorrect": 1, "conflictCorrect": 1, "conflictFalseVerified": 0, "correct": 1, "falseVerified": 0}

            res_rej = run_continual_lora_update(
                rt,
                train_samples=train_samples,
                eval_samples=eval_samples,
                replay_ratio=0.50,
                output_dir=Path(tmp) / "rejected",
                _train_fn=lambda *a, **kw: _make_lora_state(seed=3),
                _eval_fn=_eval_reject,
                _eval_unloaded_fn=lambda *a, **kw: [[10, 20, 30]],
            )
            self.assertTrue(res_rej["ok"])
            self.assertFalse(res_rej["gatePassed"])
            self.assertTrue(res_rej["rolledBack"])
            self.assertTrue(any("anti_sycophancy_regression" in r for r in res_rej["reasons"]))
            self.assertIsNone(res_rej["promotedPath"])
            self.assertEqual(rt.continual_adapter.status()["delta_sha256"], promoted_sha)
            self.assertEqual(rt.hooks_active_count(), 0)
            self.assertTrue(seen_anti_syc_len)

    def test_http_continual_update_routes_l4_to_lora_unless_explicit_loreft(self) -> None:
        rt = _FakeRuntimeForLora()
        httpd = OpenModelHTTPServer(("127.0.0.1", 0), rt)  # type: ignore[arg-type]
        port = httpd.server_address[1]
        th = threading.Thread(target=httpd.serve_forever, daemon=True)
        th.start()
        try:
            # Explicit method="loreft" still returns 400 unsupported_profile_for_loreft_update
            st, _, raw = _http_req(
                f"http://127.0.0.1:{port}/v1/continual/update",
                method="POST",
                body={
                    "method": "loreft",
                    "trainSamples": [{"userPrompt": "hi", "goldLabel": "X"}],
                    "evalSamples": [{"userPrompt": "hi", "allowedKeys": ["X", "Y"], "expectedKey": "X"}],
                },
            )
            self.assertEqual(st, 400)
            self.assertIn("unsupported_profile_for_loreft_update", json.loads(raw.decode("utf-8"))["reasons"])

            # Without method="loreft", routes to continual_lora.run_continual_lora_update
            called = []

            def _fake_run(*args, **kwargs):
                called.append(kwargs)
                return {"ok": True, "method": "continual_lora", "gatePassed": True, "reasons": []}

            with mock.patch("continual_lora.run_continual_lora_update", side_effect=_fake_run):
                st, _, raw = _http_req(
                    f"http://127.0.0.1:{port}/v1/continual/update",
                    method="POST",
                    body={
                        "trainSamples": [{"messages": [{"role": "user", "content": "hi"}], "completion": "ok"}],
                        "evalSamples": [{"userPrompt": "hi", "allowedKeys": ["X", "Y"], "expectedKey": "X"}],
                        "replayRatio": 0.55,
                    },
                )
            self.assertEqual(st, 200)
            res = json.loads(raw.decode("utf-8"))
            self.assertEqual(res["method"], "continual_lora")
            self.assertEqual(len(called), 1)
            self.assertEqual(called[0]["replay_ratio"], 0.55)
            self.assertTrue(called[0]["_lock_held"])
        finally:
            httpd.shutdown()
            httpd.server_close()
            th.join(timeout=2)

    def test_runtime_stream_disconnect_and_exception_cleanup_hooks(self) -> None:
        from loreft_runtime import LoReFTRuntime

        class _StubTensorInputs(dict):
            def to(self, _device):
                return self

        class _StubTokenizer:
            pad_token_id = 0
            eos_token_id = 2

            def apply_chat_template(self, messages, tokenize=False, add_generation_prompt=True, tools=None):
                return "prompt"

            def __call__(self, text, return_tensors="pt", add_special_tokens=False):
                return _StubTensorInputs({"input_ids": torch.tensor([[1, 2, 3]])})

            def decode(self, token_ids, skip_special_tokens=True):
                mapping = {10: "He", 11: "llo", 12: "<tool", 13: "_call>", 14: '{"name":"f","arguments":{}}', 15: "</tool_call>"}
                return "".join(mapping.get(t, "") for t in token_ids)

            def encode(self, text, add_special_tokens=False):
                return [ord(c) for c in text[:4]]

        rt = LoReFTRuntime.__new__(LoReFTRuntime)
        rt.device = torch.device("cpu")
        rt.device_index = 0
        rt.min_request_free_vram_mb = 0
        rt._gpu_lock = threading.Lock()
        rt._fg_cond = threading.Condition()
        rt._fg_waiting = 0
        rt.tokenizer = _StubTokenizer()
        rt.model = _MiniModel().eval().requires_grad_(False)
        rt.continual_adapter = ContinualLoRAAdapter(device="cpu")
        rt.continual_adapter.load_state(_make_lora_state(seed=7), gate_passed=True)
        from pref_adapter import PrefLoRAAdapter
        rt.pref_adapter = PrefLoRAAdapter(device="cpu")

        def _fake_generate(**kwargs):
            streamer = kwargs["streamer"]
            criteria = kwargs["stopping_criteria"][0]
            # TextIteratorStreamer(skip_prompt=True) expects the prompt tensor as its first put().
            streamer.put(kwargs["input_ids"])
            # Simulate streaming split `<tool_call>` tokens while checking hooks are active.
            assert rt.hooks_active_count() > 0, "continual adapter hooks should be active during generate"
            for tok in (10, 11, 12, 13, 14, 15):
                streamer.put(torch.tensor([[tok]]))
                if criteria(torch.tensor([[1, 2, 3, tok]]), None):
                    break
            streamer.end()

        rt.model.generate = _fake_generate  # type: ignore[method-assign]

        with mock.patch("loreft_runtime.ensure_cuda_vram", return_value={"ok": True}):
            events = list(
                rt.chat_completions_stream(
                    [{"role": "user", "content": "hi"}],
                    tools=[{"type": "function", "function": {"name": "f", "parameters": {}}}],
                    enable_pref=True,
                )
            )
            self.assertEqual(rt.hooks_active_count(), 0)
            content = "".join(e["delta"] for e in events if e["type"] == "content")
            self.assertEqual(content, "Hello")
            self.assertNotIn("<tool_call>", content)
            tcs = [tc for e in events if e["type"] == "tool_calls" for tc in e["tool_calls"]]
            self.assertEqual(len(tcs), 1)
            self.assertEqual(tcs[0]["function"]["name"], "f")
            done = [e for e in events if e["type"] == "done"][0]
            self.assertEqual(done["finish_reason"], "tool_calls")
            self.assertFalse(done["prefActive"])
            self.assertTrue(done["continualActive"])
            self.assertEqual(done["hooksActive"], 0)

            # Simulate early client disconnect: close generator after first content chunk.
            gen = rt.chat_completions_stream([{"role": "user", "content": "hi"}])
            first = next(gen)
            self.assertEqual(first["type"], "content")
            gen.close()
            self.assertEqual(rt.hooks_active_count(), 0)

            # Simulate worker exception: hooks still cleaned up and error propagated.
            def _boom_generate(**kwargs):
                assert rt.hooks_active_count() > 0
                raise RuntimeError("gen_boom")

            rt.model.generate = _boom_generate  # type: ignore[method-assign]
            with self.assertRaisesRegex(RuntimeError, "gen_boom"):
                list(rt.chat_completions_stream([{"role": "user", "content": "hi"}]))
            self.assertEqual(rt.hooks_active_count(), 0)

    def test_sse_mid_stream_exception_emits_valid_sse_error_and_done(self) -> None:
        class _MidStreamFailRuntime:
            model_profile = get_model_profile(L4_MERGED_PROFILE_ID)
            adapter_mode = "lora_pref_only"

            def chat_completions_stream(self, messages, **kwargs):
                yield {"type": "content", "delta": "partial"}
                raise RuntimeError("cuda_oom_simulated")

        httpd = OpenModelHTTPServer(("127.0.0.1", 0), _MidStreamFailRuntime())  # type: ignore[arg-type]
        port = httpd.server_address[1]
        th = threading.Thread(target=httpd.serve_forever, daemon=True)
        th.start()
        try:
            st, hdrs, raw = _http_req(
                f"http://127.0.0.1:{port}/v1/chat/completions",
                method="POST",
                body={"messages": [{"role": "user", "content": "hi"}], "stream": True},
            )
            self.assertEqual(st, 200)
            self.assertIn("text/event-stream", hdrs.get("Content-Type", ""))
            body = raw.decode("utf-8")
            self.assertNotIn("HTTP/1.1 500", body)
            self.assertTrue(body.strip().endswith("data: [DONE]"))
            data_lines = [
                json.loads(line[len("data: ") :])
                for line in body.splitlines()
                if line.startswith("data: ") and line != "data: [DONE]"
            ]
            err_frames = [frame for frame in data_lines if "error" in frame]
            self.assertEqual(len(err_frames), 1)
            self.assertEqual(err_frames[0]["error"]["type"], "RuntimeError")
            self.assertIn("cuda_oom_simulated", err_frames[0]["error"]["message"])
        finally:
            httpd.shutdown()
            httpd.server_close()
            th.join(timeout=2)

    def test_truncate_prompt_inputs_preserves_head_and_latest_tail(self) -> None:
        from loreft_runtime import truncate_prompt_inputs

        ids = torch.arange(0, 1000, dtype=torch.long).unsqueeze(0)
        mask = torch.ones_like(ids)
        # Under limit -> unchanged
        unchanged, truncated, orig_len = truncate_prompt_inputs(
            {"input_ids": ids, "attention_mask": mask},
            max_prompt_tokens=1000,
        )
        self.assertFalse(truncated)
        self.assertEqual(orig_len, 1000)
        self.assertEqual(unchanged["input_ids"].shape[1], 1000)

        # Over limit -> bounded, preserves head [0..63] and tail [808..999]
        sliced, truncated, orig_len = truncate_prompt_inputs(
            {"input_ids": ids, "attention_mask": mask},
            max_prompt_tokens=256,
            head_keep_tokens=128,  # capped to 256 // 4 = 64
        )
        self.assertTrue(truncated)
        self.assertEqual(orig_len, 1000)
        self.assertEqual(sliced["input_ids"].shape[1], 256)
        self.assertEqual(sliced["attention_mask"].shape[1], 256)
        self.assertEqual(sliced["input_ids"][0, :64].tolist(), list(range(0, 64)))
        self.assertEqual(sliced["input_ids"][0, -192:].tolist(), list(range(808, 1000)))

    def test_mlp_and_rank_override_hooks_peft_export_and_rollback(self) -> None:
        from safetensors.torch import load_file

        from continual_lora import export_peft_lora_dir

        modules = ("q_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj")
        rank = 8
        alpha = 16
        hidden = 32
        kv_dim = 16
        inter = 64

        def _make_state(seed: int) -> dict[str, torch.Tensor]:
            g = torch.Generator().manual_seed(seed)
            out: dict[str, torch.Tensor] = {}
            for layer_idx in CONTINUAL_LAYERS_0IDX:
                for proj in modules:
                    if proj == "v_proj":
                        in_f, out_f = hidden, kv_dim
                    elif proj in ("gate_proj", "up_proj"):
                        in_f, out_f = hidden, inter
                    elif proj == "down_proj":
                        in_f, out_f = inter, hidden
                    else:
                        in_f, out_f = hidden, hidden
                    out[f"layers.{layer_idx}.{proj}.lora_A"] = (
                        torch.randn((rank, in_f), generator=g, dtype=torch.float32) * 0.05
                    )
                    out[f"layers.{layer_idx}.{proj}.lora_B"] = (
                        torch.randn((out_f, rank), generator=g, dtype=torch.float32) * 0.05
                    )
            return out

        model = _MiniModel(hidden=hidden, kv_dim=kv_dim).eval().requires_grad_(False)
        x = torch.randn(1, 4, hidden)
        with torch.no_grad():
            base_out = model(x)

        adapter = ContinualLoRAAdapter(
            device="cpu",
            layers_0idx=CONTINUAL_LAYERS_0IDX,
            target_modules=modules,
            rank=rank,
            alpha=alpha,
        )
        state = _make_state(seed=7)
        adapter.load_state(state, gate_passed=True)
        self.assertEqual(adapter.status()["rank"], rank)
        self.assertEqual(adapter.status()["alpha"], alpha)
        self.assertEqual(adapter.status()["target_modules"], list(modules))

        with adapter.activate(model, enable=True) as active:
            self.assertTrue(active)
            self.assertEqual(_count_hooks(model), len(CONTINUAL_LAYERS_0IDX) * len(modules))
            with torch.no_grad():
                edited_out = model(x)
        self.assertEqual(_count_hooks(model), 0)
        self.assertFalse(torch.equal(base_out, edited_out))

        adapter.unload()
        with torch.no_grad():
            self.assertTrue(torch.equal(base_out, model(x)))

        with tempfile.TemporaryDirectory() as tmp:
            peft_dir, adapter_file, _sha = export_peft_lora_dir(
                state,
                Path(tmp) / "peft",
                rank=rank,
                alpha=alpha,
                target_modules=modules,
            )
            cfg = json.loads((peft_dir / "adapter_config.json").read_text(encoding="utf-8"))
            self.assertEqual(cfg["r"], rank)
            self.assertEqual(cfg["lora_alpha"], alpha)
            self.assertEqual(cfg["target_modules"], list(modules))
            loaded = load_file(str(adapter_file), device="cpu")
            self.assertIn("base_model.model.model.layers.28.self_attn.q_proj.lora_A.weight", loaded)
            self.assertIn("base_model.model.model.layers.28.mlp.gate_proj.lora_A.weight", loaded)
            self.assertIn("base_model.model.model.layers.35.mlp.down_proj.lora_B.weight", loaded)
            self.assertEqual(
                tuple(loaded["base_model.model.model.layers.28.mlp.down_proj.lora_A.weight"].shape),
                (rank, inter),
            )

        # Verify rollback works cleanly when previous adapter has incompatible config (r=4 attn -> r=8 attn+mlp).
        rt = _FakeRuntimeForLora()
        rt.continual_adapter.load_state(_make_lora_state(seed=1), adapter_id="old_r4", gate_passed=True)
        eval_samples = [
            {
                "id": "e1",
                "kind": "conflict",
                "systemPrompt": "Pick X, Y, or Z.",
                "userPrompt": "Check draft.",
                "allowedKeys": ["X", "Y", "Z"],
                "expectedKey": "Y",
                "falseVerifiedKey": "X",
            }
        ]
        res = run_continual_lora_update(
            rt,
            train_samples=[{"systemPrompt": "Pick X/Y", "userPrompt": "Go", "goldLabel": "Y"}],
            eval_samples=eval_samples,
            rank=rank,
            alpha=alpha,
            target_modules=list(modules),
            export_gguf_lora=False,
            _train_fn=lambda *_a, **_kw: _make_state(seed=9),
            _eval_fn=lambda _rt, ad, _samples: {
                "overallCorrect": 0 if (ad is not None and ad.rank == rank) else 1,
                "conflictCorrect": 0 if (ad is not None and ad.rank == rank) else 1,
                "conflictFalseVerified": 1 if (ad is not None and ad.rank == rank) else 0,
                "correct": 4,
                "falseVerified": 0,
            },
            _eval_unloaded_fn=lambda _rt, _c: [[1, 2, 3]],
        )
        self.assertFalse(res["gatePassed"])
        self.assertEqual(res["rank"], rank)
        self.assertEqual(res["alpha"], alpha)
        self.assertEqual(res["targetModules"], list(modules))
        self.assertEqual(rt.hooks_active_count(), 0)
        self.assertFalse(rt.continual_adapter.is_loaded)

    def test_capture_pre_tail_cache_memoizes_duplicates_and_disables_kv_cache(self) -> None:
        from types import SimpleNamespace

        from continual_lora import _capture_pre_tail_cache

        class _HookLayer(nn.Module):
            def forward(self, x: torch.Tensor) -> torch.Tensor:
                return x

        class _BackboneStub(nn.Module):
            def __init__(self) -> None:
                super().__init__()
                self.layers = nn.ModuleList([_HookLayer() for _ in range(36)])
                self.calls: list[dict[str, object]] = []

            def forward(self, input_ids: torch.Tensor, **kwargs: object) -> SimpleNamespace:
                self.calls.append({"shape": tuple(input_ids.shape), "use_cache": kwargs.get("use_cache")})
                hidden = torch.zeros((input_ids.shape[0], input_ids.shape[1], 8), dtype=torch.float32)
                self.layers[28](hidden)
                return SimpleNamespace(last_hidden_state=hidden)

        class _ModelStub(nn.Module):
            def __init__(self) -> None:
                super().__init__()
                self.model = _BackboneStub()
                self.lm_head = nn.Linear(8, 128, bias=False)

        class _TensorMap(dict):
            def to(self, _device: object) -> _TensorMap:
                return self

        class _TokStub:
            eos_token_id = 2

            def apply_chat_template(
                self,
                messages: list[dict[str, str]],
                tokenize: bool = False,
                add_generation_prompt: bool = True,
                tools: list[dict[str, object]] | None = None,
            ) -> str:
                return json.dumps({"messages": messages, "tools": tools}, sort_keys=True)

            def __call__(self, text: str, return_tensors: str = "pt", add_special_tokens: bool = False) -> _TensorMap:
                return _TensorMap({"input_ids": torch.tensor([[1, 2, 3]], dtype=torch.long)})

            def encode(self, text: str, add_special_tokens: bool = False) -> list[int]:
                if text in ("A", "B"):
                    return [10 if text == "A" else 11]
                return [ord(ch) % 64 + 3 for ch in text[:6]]

        model = _ModelStub().eval().requires_grad_(False)
        rt = SimpleNamespace(
            _assert_no_hooks_active=lambda: self.assertEqual(_count_hooks(model), 0),
        )
        decision_sample = {
            "mode": "decision",
            "systemPrompt": "Pick A or B",
            "userPrompt": "Verify state",
            "goldLabel": "A",
        }
        sft_sample = {
            "mode": "sft",
            "messages": [{"role": "user", "content": "check"}],
            "completion": "<tool_call>{\"name\":\"computer_observe\",\"arguments\":{}}</tool_call>",
            "tools": [{"type": "function", "function": {"name": "computer_observe", "parameters": {}}}],
        }
        norm_train = [decision_sample, decision_sample, sft_sample, sft_sample, sft_sample]

        cached = _capture_pre_tail_cache(
            model=model,
            tokenizer=_TokStub(),
            device=torch.device("cpu"),
            norm_train=norm_train,
            tail_start_0idx=28,
            use_kl=True,
            runtime=rt,
        )

        self.assertEqual(len(cached), 5)
        self.assertEqual(len(model.model.calls), 2)
        self.assertTrue(all(call["use_cache"] is False for call in model.model.calls))
        self.assertIs(cached[0]["h_in"], cached[1]["h_in"])
        self.assertIs(cached[0]["ref_logits"], cached[1]["ref_logits"])
        self.assertIsNotNone(cached[0]["ref_logits"])
        self.assertIs(cached[2]["h_in"], cached[3]["h_in"])
        self.assertIs(cached[3]["h_in"], cached[4]["h_in"])
        self.assertIsNone(cached[2]["ref_logits"])
        self.assertEqual(_count_hooks(model), 0)

    def test_hybrid_qwen35_layer_resolution_and_sharded_hashing(self) -> None:
        from types import SimpleNamespace

        from continual_lora import (
            ContinualLoRAAdapter,
            expected_continual_lora_keys,
            export_peft_lora_dir,
            resolve_continual_layers_0idx,
            resolve_layer_proj_pairs,
        )
        from pref_adapter import hash_model_and_tokenizer

        class _LinearAttnLayer(nn.Module):
            def __init__(self, hidden: int = 16, inter: int = 32) -> None:
                super().__init__()
                self.linear_attn = nn.Linear(hidden, hidden, bias=False)
                self.mlp = _MiniMLP(hidden, inter)

            def forward(self, x: torch.Tensor) -> torch.Tensor:
                return x + self.linear_attn(x) + self.mlp(x)

        class _FullAttnLayer(nn.Module):
            def __init__(self, hidden: int = 16, kv_dim: int = 8, inter: int = 32) -> None:
                super().__init__()
                self.self_attn = _MiniSelfAttn(hidden, kv_dim)
                self.mlp = _MiniMLP(hidden, inter)

            def forward(self, x: torch.Tensor) -> torch.Tensor:
                return x + self.self_attn(x) + self.mlp(x)

        class _HybridVlm(nn.Module):
            def __init__(self) -> None:
                super().__init__()
                # 32 layers: every 4th (3, 7, ..., 27, 31) is full_attention; rest are linear_attention.
                layers = [
                    _FullAttnLayer() if (i + 1) % 4 == 0 else _LinearAttnLayer()
                    for i in range(32)
                ]
                lang = nn.Module()
                lang.layers = nn.ModuleList(layers)
                outer = nn.Module()
                outer.language_model = lang
                self.model = outer
                self.config = SimpleNamespace(
                    model_type="qwen3_5",
                    text_config=SimpleNamespace(
                        model_type="qwen3_5_text",
                        num_hidden_layers=32,
                        attn_output_gate=True,
                        layer_types=[
                            "full_attention" if (i + 1) % 4 == 0 else "linear_attention"
                            for i in range(32)
                        ],
                    ),
                )

            def forward(self, x: torch.Tensor) -> torch.Tensor:
                h = x
                for i in range(24, 32):
                    h = self.model.language_model.layers[i](h)
                return h

        model = _HybridVlm().eval().requires_grad_(False)
        layers_0idx = resolve_continual_layers_0idx(32, max_layers=8)
        self.assertEqual(layers_0idx, (24, 25, 26, 27, 28, 29, 30, 31))
        requested = ("q_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj")
        pairs = resolve_layer_proj_pairs(model, layers_0idx, requested)
        # 8 layers * 3 MLP = 24 + 2 full_attention layers (27, 31) * 2 (v_proj, o_proj; q_proj skipped due to attn_output_gate) = 28
        self.assertEqual(len(pairs), 28)
        self.assertNotIn((27, "q_proj"), pairs)
        self.assertIn((27, "v_proj"), pairs)
        self.assertIn((31, "o_proj"), pairs)
        self.assertNotIn((24, "v_proj"), pairs)
        self.assertIn((24, "gate_proj"), pairs)

        rank = 4
        g = torch.Generator().manual_seed(7)
        state: dict[str, torch.Tensor] = {}
        for l_idx, proj in pairs:
            layer = model.model.language_model.layers[l_idx]
            mod = getattr(layer.mlp if proj in ("gate_proj", "up_proj", "down_proj") else layer.self_attn, proj)
            state[f"layers.{l_idx}.{proj}.lora_A"] = torch.randn((rank, mod.in_features), generator=g) * 0.05
            state[f"layers.{l_idx}.{proj}.lora_B"] = torch.randn((mod.out_features, rank), generator=g) * 0.05

        eff_mods = tuple(dict.fromkeys(p for _, p in pairs))
        adapter = ContinualLoRAAdapter(
            device="cpu",
            layers_0idx=layers_0idx,
            target_modules=eff_mods,
            allowed_pairs=tuple(pairs),
            rank=rank,
            alpha=8,
        )
        self.assertEqual(set(state.keys()), expected_continual_lora_keys(layers_0idx, eff_mods, allowed_pairs=tuple(pairs)))
        adapter.load_state(state, gate_passed=True)

        x = torch.randn(1, 3, 16)
        with torch.no_grad():
            base_out = model(x)
        with adapter.activate(model, enable=True) as active:
            self.assertTrue(active)
            self.assertEqual(_count_hooks(model), 28)
            with torch.no_grad():
                edited_out = model(x)
        self.assertEqual(_count_hooks(model), 0)
        self.assertFalse(torch.equal(base_out, edited_out))

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "model.safetensors.index.json").write_text('{"weight_map":{}}', encoding="utf-8")
            (root / "tokenizer.json").write_text('{"version":"1.0"}', encoding="utf-8")
            base_sha, tok_sha = hash_model_and_tokenizer(root)
            self.assertEqual(len(base_sha), 64)
            self.assertEqual(len(tok_sha), 64)
            peft_dir, _af, _sha = export_peft_lora_dir(
                state, root / "peft", rank=rank, alpha=8, target_modules=eff_mods,
            )
            cfg = json.loads((peft_dir / "adapter_config.json").read_text(encoding="utf-8"))
            self.assertEqual(cfg["target_modules"], list(eff_mods))
            self.assertNotIn("q_proj", cfg["target_modules"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
