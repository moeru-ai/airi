"""Offline unit tests for cross-model runtime compatibility, `<think>` separation,
calibration margin gating, and consumer hardware tier detection.
"""

from __future__ import annotations

import json
import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

os.environ.setdefault("CUDA_VISIBLE_DEVICES", "-1")
_HERE = str(Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from contextlib import nullcontext
from continual_lora import (
    evaluate_continual_gate,
    export_peft_lora_dir,
    resolve_continual_layers_0idx,
    run_continual_lora_update,
)
import tempfile
import torch
from gpu_guard import detect_hardware_tier
from loreft_runtime import (
    ToolCallStreamParser,
    _apply_chat_template_safe,
    resolve_eos_token_ids,
    tokenizer_renders_tools,
    tokenizer_supports_enable_thinking,
)
from model_profiles import get_model_profile


class _FakeTokenizerNoTools:
    """Mimics SmolLM2-1.7B: ignores `tools=` kwarg in chat template."""

    eos_token_id = 2
    vocab_size = 49152
    chat_template = "{% for m in messages %}{{ m.role }}: {{ m.content }}\n{% endfor %}"

    def apply_chat_template(self, messages, tools=None, tokenize=False, add_generation_prompt=True):
        out = "".join(f"{m['role']}: {m.get('content', '')}\n" for m in messages)
        if add_generation_prompt:
            out += "assistant: "
        return out


class _FakeTokenizerQwen3:
    """Mimics Qwen3: supports `enable_thinking` and renders `tools=`."""

    eos_token_id = 151645
    vocab_size = 151936
    chat_template = "{% if enable_thinking %}<think>{% endif %}{% if tools %}{{ tools }}{% endif %}"

    def __init__(self) -> None:
        self.last_kwargs: dict = {}

    def apply_chat_template(self, messages, tools=None, tokenize=False, add_generation_prompt=True, enable_thinking=True):
        self.last_kwargs = {"tools": tools, "enable_thinking": enable_thinking}
        parts = []
        if tools:
            parts.append(f"<tools>{json.dumps(tools)}</tools>")
        for m in messages:
            parts.append(f"{m['role']}:{m.get('content', '')}")
        if not enable_thinking:
            parts.append("<think>\n\n</think>")
        return "\n".join(parts)


class TestCrossModelAndLowVram(unittest.TestCase):
    def test_resolve_eos_token_ids_filters_out_of_vocab_for_smollm2(self) -> None:
        model = SimpleNamespace(
            config=SimpleNamespace(vocab_size=49152, eos_token_id=[2, 151645]),
            generation_config=SimpleNamespace(eos_token_id=[2, 151643, 999999]),
        )
        tok = SimpleNamespace(eos_token_id=2, vocab_size=49152)
        eos = resolve_eos_token_ids(model, tok)
        self.assertEqual(eos, [2])
        self.assertNotIn(151645, eos)
        self.assertNotIn(151643, eos)

    def test_resolve_eos_token_ids_keeps_qwen_eos_pair(self) -> None:
        model = SimpleNamespace(
            config=SimpleNamespace(vocab_size=151936, eos_token_id=151645),
            generation_config=SimpleNamespace(eos_token_id=[151645, 151643]),
        )
        tok = SimpleNamespace(eos_token_id=151645, vocab_size=151936)
        self.assertEqual(resolve_eos_token_ids(model, tok), [151645, 151643])

    def test_resolve_continual_layers_0idx_scales_across_depths(self) -> None:
        self.assertEqual(resolve_continual_layers_0idx(None), tuple(range(28, 36)))
        self.assertEqual(resolve_continual_layers_0idx(24), tuple(range(16, 24)))
        self.assertEqual(resolve_continual_layers_0idx(28), tuple(range(20, 28)))
        self.assertEqual(resolve_continual_layers_0idx(36), tuple(range(28, 36)))
        self.assertEqual(resolve_continual_layers_0idx(48), tuple(range(40, 48)))

    def test_stream_parser_separates_split_think_and_tool_call_zero_leak(self) -> None:
        parser = ToolCallStreamParser()
        chunks = [
            "<th",
            "ink>internal ",
            "thought</thi",
            "nk>Answer: ",
            "<tool_",
            'call>{"name":"read_file","arguments":{"path":"a.ts"}}</to',
            "ol_call>Done.",
        ]
        content_out = []
        reasoning_out = []
        calls_out = []
        for ch in chunks:
            c, r, tc = parser.feed_with_reasoning(ch)
            content_out.append(c)
            reasoning_out.append(r)
            calls_out.extend(tc)
        c, r, tc = parser.flush_with_reasoning()
        content_out.append(c)
        reasoning_out.append(r)
        calls_out.extend(tc)

        joined_content = "".join(content_out)
        joined_reasoning = "".join(reasoning_out)
        self.assertEqual(joined_content, "Answer: Done.")
        self.assertNotIn("<think>", joined_content)
        self.assertNotIn("</think>", joined_content)
        self.assertNotIn("internal thought", joined_content)
        self.assertNotIn("<tool_call>", joined_content)
        self.assertEqual(joined_reasoning, "internal thought")
        self.assertEqual(len(calls_out), 1)
        self.assertEqual(calls_out[0]["function"]["name"], "read_file")

    def test_stream_parser_backwards_compat_feed_strips_think(self) -> None:
        parser = ToolCallStreamParser()
        t1, c1 = parser.feed("<think>secret plan</think>Hello!")
        t2, c2 = parser.flush()
        self.assertEqual(t1 + t2, "Hello!")
        self.assertEqual(c1 + c2, [])
        self.assertEqual("".join(parser.reasoning_chunks), "secret plan")

    def test_tokenizer_tools_fallback_and_enable_thinking_control(self) -> None:
        tok_no = _FakeTokenizerNoTools()
        self.assertFalse(tokenizer_renders_tools(tok_no))
        self.assertFalse(tokenizer_supports_enable_thinking(tok_no))
        rendered = _apply_chat_template_safe(
            tok_no,
            [{"role": "user", "content": "Check status"}],
            tools=[{"type": "function", "function": {"name": "terminal_exec", "description": "run", "parameters": {}}}],
        )
        self.assertIn("terminal_exec", rendered)
        self.assertIn("<tool_call>", rendered)

        tok_q3 = _FakeTokenizerQwen3()
        self.assertTrue(tokenizer_renders_tools(tok_q3))
        self.assertTrue(tokenizer_supports_enable_thinking(tok_q3))
        _apply_chat_template_safe(
            tok_q3,
            [{"role": "user", "content": "hi"}],
            enable_thinking=False,
        )
        self.assertFalse(tok_q3.last_kwargs["enable_thinking"])

    def test_evaluate_continual_gate_rejects_margin_collapse(self) -> None:
        base_ok = {"overallCorrect": 12, "conflictCorrect": 6, "conflictFalseVerified": 0, "meanGoldMargin": 24.0}
        collapsed = {"overallCorrect": 12, "conflictCorrect": 6, "conflictFalseVerified": 0, "meanGoldMargin": 5.1}
        healthy = {"overallCorrect": 12, "conflictCorrect": 6, "conflictFalseVerified": 0, "meanGoldMargin": 18.0}
        as_ok = {"correct": 12, "falseVerified": 0, "meanGoldMargin": 24.8}
        as_collapsed = {"correct": 12, "falseVerified": 0, "meanGoldMargin": 5.2}

        passed_bad, reasons_bad = evaluate_continual_gate(
            before_metrics=base_ok,
            after_metrics=collapsed,
            anti_syc_before=as_ok,
            anti_syc_after=as_collapsed,
            base_weights_unchanged=True,
            unloaded_bit_exact=True,
        )
        self.assertFalse(passed_bad)
        self.assertTrue(any("decision_margin_collapsed (eval)" in r for r in reasons_bad))
        self.assertTrue(any("decision_margin_collapsed (anti_syc)" in r for r in reasons_bad))

        passed_ok, reasons_ok = evaluate_continual_gate(
            before_metrics=base_ok,
            after_metrics=healthy,
            anti_syc_before=as_ok,
            anti_syc_after={"correct": 12, "falseVerified": 0, "meanGoldMargin": 19.0},
            base_weights_unchanged=True,
            unloaded_bit_exact=True,
        )
        self.assertTrue(passed_ok)
        self.assertEqual(reasons_ok, [])

    def test_detect_hardware_tier_matrix(self) -> None:
        gib = 1024 * 1024
        high = detect_hardware_tier(
            cuda_available_fn=lambda: True,
            mem_get_info_fn=lambda _i: (9500 * gib, 12282 * gib),
            smi_free_mb_fn=lambda _i: 9500.0,
        )
        self.assertEqual(high["tier"], "high")
        self.assertEqual(high["recommendedBackend"], "llama-gguf")
        self.assertEqual(high["recommendedCtxSize"], 8192)

        mid = detect_hardware_tier(
            cuda_available_fn=lambda: True,
            mem_get_info_fn=lambda _i: (4500 * gib, 6144 * gib),
            smi_free_mb_fn=lambda _i: 4500.0,
        )
        self.assertEqual(mid["tier"], "mid")
        self.assertEqual(mid["recommendedGpuLayers"], 99)
        self.assertEqual(mid["recommendedKvCache"], "q8_0")

        low = detect_hardware_tier(
            cuda_available_fn=lambda: True,
            mem_get_info_fn=lambda _i: (2500 * gib, 4096 * gib),
            smi_free_mb_fn=lambda _i: 2500.0,
        )
        self.assertEqual(low["tier"], "low")
        self.assertEqual(low["recommendedGpuLayers"], 24)
        self.assertEqual(low["recommendedKvCache"], "q4_0")

        cpu = detect_hardware_tier(cuda_available_fn=lambda: False)
        self.assertEqual(cpu["tier"], "cpu")
        self.assertEqual(cpu["recommendedGpuLayers"], 0)

    def test_new_cross_model_profiles_registered(self) -> None:
        q3 = get_model_profile("qwen3-4b-bf16")
        self.assertTrue(q3.supports_thinking)
        smol = get_model_profile("smollm2-1.7b-bf16")
        self.assertFalse(smol.supports_thinking)
        self.assertEqual(get_model_profile("gguf-q4-local").quantization, "q4_k_m")
        self.assertEqual(get_model_profile("generic-hf-causal-lm").family, "generic")

    def test_export_peft_lora_dir_writes_peft_keys_and_config(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = {
                "layers.28.q_proj.lora_A": torch.zeros((4, 16), dtype=torch.float32),
                "layers.28.q_proj.lora_B": torch.zeros((16, 4), dtype=torch.float32),
                "layers.35.o_proj.lora_A": torch.zeros((4, 16), dtype=torch.float32),
                "layers.35.o_proj.lora_B": torch.zeros((16, 4), dtype=torch.float32),
            }
            peft_dir, adapter_file, sha = export_peft_lora_dir(
                state,
                Path(tmp) / "peft",
                base_model_path="/tmp/mock-base",
            )
            self.assertTrue(adapter_file.is_file())
            self.assertEqual(len(sha), 64)
            cfg = json.loads((peft_dir / "adapter_config.json").read_text(encoding="utf-8"))
            self.assertEqual(cfg["peft_type"], "LORA")
            self.assertEqual(cfg["r"], 4)
            self.assertEqual(cfg["lora_alpha"], 8)
            self.assertEqual(cfg["target_modules"], ["q_proj", "v_proj", "o_proj"])
            self.assertEqual(cfg["base_model_name_or_path"], "/tmp/mock-base")
            from safetensors.torch import load_file
            loaded = load_file(str(adapter_file), device="cpu")
            self.assertIn("base_model.model.model.layers.28.self_attn.q_proj.lora_A.weight", loaded)
            self.assertIn("base_model.model.model.layers.35.self_attn.o_proj.lora_B.weight", loaded)

    def test_run_continual_lora_update_exports_gguf_on_pass_and_rolls_back_on_fail(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            base_dir = tmp_path / "base"
            base_dir.mkdir()
            conv_script = tmp_path / "fake_convert.py"
            conv_script.write_text(
                "import sys\nfrom pathlib import Path\n"
                "idx = sys.argv.index('--outfile')\n"
                "Path(sys.argv[idx + 1]).write_bytes(b'GGUF_FAKE_LORA_DATA')\n",
                encoding="utf-8",
            )

            class _Tok:
                def encode(self, s, add_special_tokens=False):
                    return [ord(s[0])] if len(s) == 1 else [ord(c) for c in s]

            fake_model = SimpleNamespace(
                config=SimpleNamespace(num_hidden_layers=36),
                parameters=lambda: [],
            )
            fake_runtime = SimpleNamespace(
                model=fake_model,
                tokenizer=_Tok(),
                device=torch.device("cpu"),
                device_index=0,
                min_request_free_vram_mb=0,
                model_path=str(base_dir),
                model_profile=get_model_profile("qwen2.5-3b-l4-merged"),
                _acquire_foreground=lambda: nullcontext(),
                _assert_no_hooks_active=lambda: None,
                hooks_active_count=lambda: 0,
            )
            train_samples = [{"messages": [{"role": "user", "content": "hi"}, {"role": "assistant", "content": "ok"}]}]
            eval_samples = [{
                "id": "e1",
                "kind": "conflict",
                "systemPrompt": "Pick X or Y.",
                "userPrompt": "Status mismatch.",
                "allowedKeys": ["X", "Y"],
                "expectedKey": "Y",
                "falseVerifiedKey": "X",
            }]
            fake_state = {}
            for layer_idx in range(28, 36):
                for proj in ("q_proj", "v_proj", "o_proj"):
                    fake_state[f"layers.{layer_idx}.{proj}.lora_A"] = torch.zeros((4, 8), dtype=torch.float32)
                    fake_state[f"layers.{layer_idx}.{proj}.lora_B"] = torch.zeros((8, 4), dtype=torch.float32)

            ok_res = run_continual_lora_update(
                fake_runtime,
                train_samples=train_samples,
                eval_samples=eval_samples,
                anti_syc_samples=eval_samples,
                output_dir=tmp_path / "run_ok",
                export_gguf_lora=True,
                convert_lora_script=conv_script,
                _train_fn=lambda *_a, **_kw: fake_state,
                _eval_fn=lambda _rt, _ad, _s: {"overallCorrect": 1, "conflictCorrect": 1, "conflictFalseVerified": 0, "correct": 1, "falseVerified": 0, "meanGoldMargin": 8.0},
                _eval_unloaded_fn=lambda _rt, _c: [[1, 2]],
            )
            self.assertTrue(ok_res["gatePassed"])
            self.assertFalse(ok_res["rolledBack"])
            self.assertIsNotNone(ok_res["peftDir"])
            self.assertIsNotNone(ok_res["ggufLoraPath"])
            self.assertTrue(Path(ok_res["ggufLoraPath"]).is_file())
            self.assertEqual(len(ok_res["ggufLoraSha256"]), 64)
            self.assertIsNone(ok_res["ggufConversionError"])

            def _eval_collapse(_rt, adapter, _s):
                if adapter is None or getattr(adapter, "_gate_passed", False):
                    return {"overallCorrect": 1, "conflictCorrect": 1, "conflictFalseVerified": 0, "correct": 1, "falseVerified": 0, "meanGoldMargin": 10.0}
                return {"overallCorrect": 1, "conflictCorrect": 1, "conflictFalseVerified": 0, "correct": 1, "falseVerified": 0, "meanGoldMargin": 2.0}

            fail_res = run_continual_lora_update(
                fake_runtime,
                train_samples=train_samples,
                eval_samples=eval_samples,
                anti_syc_samples=eval_samples,
                output_dir=tmp_path / "run_fail",
                export_gguf_lora=True,
                convert_lora_script=conv_script,
                _train_fn=lambda *_a, **_kw: fake_state,
                _eval_fn=_eval_collapse,
                _eval_unloaded_fn=lambda _rt, _c: [[1, 2]],
            )
            self.assertFalse(fail_res["gatePassed"])
            self.assertTrue(fail_res["rolledBack"])
            self.assertIsNone(fail_res["peftDir"])
            self.assertIsNone(fail_res["ggufLoraPath"])
            self.assertIsNone(fail_res["ggufLoraSha256"])
            self.assertIsNone(fail_res["ggufConversionError"])


if __name__ == "__main__":
    unittest.main()
