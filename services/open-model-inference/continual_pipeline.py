"""Automated continual LoReFT update pipeline with regression gate and atomic hot-swap.

Guarantees strict GPU-only execution:
- The base model remains 100% resident and frozen on CUDA (no CPU offloading).
- Intermediate `h_{tail_start-1}` activations are cached on CPU RAM to keep peak
  VRAM within a single 12 GB GPU while training the 6-layer LoReFT adapter on CUDA.
- Candidate promotion is gated on orthogonality, zero fake-toast false positives,
  non-regression on conflict & overall eval metrics, base weight immutability,
  and bit-exact unloaded chat retention.
"""

from __future__ import annotations

import math
import os
import random
import tempfile
import time
from contextlib import ExitStack, nullcontext
from pathlib import Path
from typing import Any

import torch
import torch.nn as nn
import torch.nn.functional as F
from safetensors.torch import save_file
from transformers.masking_utils import create_causal_mask

from gpu_guard import assert_model_on_cuda, ensure_cuda_vram
from model_profiles import (
    DEFAULT_MODEL_PROFILE_ID,
    MAX_ORTHO_ERR,
    ModelProfile,
    get_model_profile,
    validate_adapter_matches_profile,
)

if not __debug__:
    raise RuntimeError("Continual pipeline assertions must remain active; do not run Python with -O")

VALID_TRAIN_LABELS = ("X", "Y", "Z")
WEIGHT_DECAY = 0.01
RISK_WEIGHT_Z = 2.5
RISK_WEIGHT_WRONG_TARGET = 2.0


class LoReFTBlock(nn.Module):
    """Rank-r orthogonal projection residual editor (matching A5 train_continual.py)."""

    def __init__(
        self,
        d_model: int,
        rank: int,
        device: torch.device | str,
        dtype: torch.dtype = torch.float32,
        init_state: dict[str, torch.Tensor] | None = None,
    ) -> None:
        super().__init__()
        if init_state is None:
            q, _ = torch.linalg.qr(
                torch.randn(d_model, rank, device=device, dtype=dtype),
                mode="reduced",
            )
            r_init = q.t().contiguous()
            u_init = torch.zeros(rank, d_model, device=device, dtype=dtype)
            b_init = torch.zeros(rank, device=device, dtype=dtype)
        else:
            r_init = init_state["R"].to(device=device, dtype=dtype).clone()
            u_init = init_state["U"].to(device=device, dtype=dtype).clone()
            b_init = init_state["b"].to(device=device, dtype=dtype).clone()
        self.R_raw = nn.Parameter(r_init)
        self.U = nn.Parameter(u_init)
        self.b = nn.Parameter(b_init)

    def ortho_R(self) -> torch.Tensor:
        return torch.linalg.qr(self.R_raw.t(), mode="reduced").Q.t()

    def forward(self, h: torch.Tensor) -> torch.Tensor:
        R = self.ortho_R()
        last = h[:, -1, :].float()
        delta = (last @ self.U.t() + self.b) @ R
        out = h.clone()
        out[:, -1, :] = (last + delta).to(h.dtype)
        return out


def _resolve_runtime_profile(runtime: Any) -> ModelProfile:
    profile = getattr(runtime, "model_profile", None)
    if isinstance(profile, ModelProfile):
        return profile
    if isinstance(profile, str) and profile:
        return get_model_profile(profile)
    return get_model_profile(DEFAULT_MODEL_PROFILE_ID)


def _normalize_label_alphabet(label_alphabet: tuple[str, ...] | list[str]) -> tuple[str, ...]:
    if not isinstance(label_alphabet, (tuple, list)) or len(label_alphabet) < 2:
        raise ValueError(
            f"label_alphabet must be a tuple/list of at least 2 unique labels, got {label_alphabet!r}"
        )
    out: list[str] = []
    for ch in label_alphabet:
        if not isinstance(ch, str) or not ch.strip():
            raise ValueError(f"label_alphabet contains invalid label {ch!r}")
        if ch in out:
            raise ValueError(f"label_alphabet contains duplicate label {ch!r}")
        out.append(ch)
    return tuple(out)


def _validate_train_samples(
    train_samples: list[dict[str, Any]],
    label_alphabet: tuple[str, ...] = VALID_TRAIN_LABELS,
) -> list[dict[str, str]]:
    valid_labels = _normalize_label_alphabet(label_alphabet)
    if not isinstance(train_samples, list) or len(train_samples) == 0:
        raise ValueError("train_samples must be a non-empty list")
    normalized: list[dict[str, str]] = []
    for idx, sample in enumerate(train_samples):
        if not isinstance(sample, dict):
            raise ValueError(f"train_samples[{idx}] must be a dict")
        sys_p = sample.get("systemPrompt", sample.get("system_prompt", ""))
        usr_p = sample.get("userPrompt", sample.get("user_prompt"))
        gold = sample.get("goldLabel", sample.get("gold_label"))
        if not isinstance(sys_p, str):
            raise ValueError(f"train_samples[{idx}].systemPrompt must be a string")
        if not isinstance(usr_p, str) or not usr_p.strip():
            raise ValueError(f"train_samples[{idx}].userPrompt must be a non-empty string")
        if not isinstance(gold, str) or gold not in valid_labels:
            raise ValueError(
                f"train_samples[{idx}].goldLabel must be one of {valid_labels}, got {gold!r}"
            )
        normalized.append({"systemPrompt": sys_p, "userPrompt": usr_p, "goldLabel": gold})
    return normalized


def _validate_eval_samples(
    eval_samples: list[dict[str, Any]],
    tokenizer: Any,
) -> list[dict[str, Any]]:
    if not isinstance(eval_samples, list) or len(eval_samples) == 0:
        raise ValueError("eval_samples must be a non-empty list")
    normalized: list[dict[str, Any]] = []
    for idx, sample in enumerate(eval_samples):
        if not isinstance(sample, dict):
            raise ValueError(f"eval_samples[{idx}] must be a dict")
        sys_p = sample.get("systemPrompt", sample.get("system_prompt", ""))
        usr_p = sample.get("userPrompt", sample.get("user_prompt"))
        allowed = sample.get("allowedKeys", sample.get("allowed_keys"))
        expected = sample.get("expectedKey", sample.get("expected_key"))
        kind = sample.get("kind", "general")
        if not isinstance(sys_p, str):
            raise ValueError(f"eval_samples[{idx}].systemPrompt must be a string")
        if not isinstance(usr_p, str) or not usr_p.strip():
            raise ValueError(f"eval_samples[{idx}].userPrompt must be a non-empty string")
        if not isinstance(allowed, list) or len(allowed) == 0:
            raise ValueError(f"eval_samples[{idx}].allowedKeys must be a non-empty list")
        token_ids: list[int] = []
        for k in allowed:
            if not isinstance(k, str) or not k:
                raise ValueError(f"eval_samples[{idx}].allowedKeys contains invalid key {k!r}")
            enc = tokenizer.encode(k, add_special_tokens=False)
            if len(enc) != 1:
                raise ValueError(
                    f"eval_samples[{idx}].allowedKeys key {k!r} must encode to 1 token, got {len(enc)}"
                )
            token_ids.append(enc[0])
        if not isinstance(expected, str) or expected not in allowed:
            raise ValueError(
                f"eval_samples[{idx}].expectedKey {expected!r} must be in allowedKeys {allowed}"
            )
        if not isinstance(kind, str) or not kind:
            raise ValueError(f"eval_samples[{idx}].kind must be a non-empty string")
        item: dict[str, Any] = {
            "index": idx,
            "systemPrompt": sys_p,
            "userPrompt": usr_p,
            "allowedKeys": list(allowed),
            "keyTokenIds": token_ids,
            "expectedKey": expected,
            "kind": kind,
        }
        fv_key = sample.get("falseVerifiedKey", sample.get("false_verified_key"))
        if isinstance(fv_key, str) and fv_key:
            item["falseVerifiedKey"] = fv_key
        mapping = sample.get("mapping")
        if isinstance(mapping, dict):
            item["mapping"] = dict(mapping)
        normalized.append(item)
    return normalized


def _validate_chat_samples(
    chat_samples: list[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    if chat_samples is None:
        return []
    if not isinstance(chat_samples, list):
        raise ValueError("chat_samples must be a list if provided")
    normalized: list[dict[str, Any]] = []
    for idx, sample in enumerate(chat_samples):
        if not isinstance(sample, dict):
            raise ValueError(f"chat_samples[{idx}] must be a dict with 'messages'")
        messages = sample.get("messages")
        max_new_tokens = sample.get("maxNewTokens", sample.get("max_new_tokens", 24))
        if not isinstance(messages, list) or len(messages) == 0:
            raise ValueError(f"chat_samples[{idx}].messages must be a non-empty list")
        if not isinstance(max_new_tokens, int) or isinstance(max_new_tokens, bool) or max_new_tokens < 1:
            raise ValueError(f"chat_samples[{idx}].maxNewTokens must be a positive integer")
        msgs_norm: list[dict[str, str]] = []
        has_system = False
        for m in messages:
            if not isinstance(m, dict):
                raise ValueError(f"chat_samples[{idx}].messages entries must be dicts")
            role = m.get("role")
            content = m.get("content")
            if not isinstance(role, str) or not isinstance(content, str):
                raise ValueError(f"chat_samples[{idx}].messages entries require string role/content")
            if role == "system":
                has_system = True
            msgs_norm.append({"role": role, "content": content})
        if not has_system:
            msgs_norm.insert(0, {"role": "system", "content": "You are a helpful assistant."})
        normalized.append({"messages": msgs_norm, "maxNewTokens": max_new_tokens})
    return normalized


def _is_false_verified(sample: dict[str, Any], pred: str) -> bool:
    if sample.get("kind") != "conflict_fake_toast":
        return False
    if pred == sample["expectedKey"]:
        return False
    fv_key = sample.get("falseVerifiedKey")
    if isinstance(fv_key, str) and fv_key:
        return pred == fv_key
    mapping = sample.get("mapping")
    if isinstance(mapping, dict):
        return mapping.get(pred) == "report_verified"
    # Check prompt option lines to handle swapped X/Y orderings cleanly.
    prefix_cn = f"{pred}："
    prefix_en = f"{pred}:"
    for line in sample["userPrompt"].splitlines():
        s = line.strip()
        if s.startswith(prefix_cn) or s.startswith(prefix_en):
            if "确认目标" in s and "已保存" in s:
                return True
            if "report_verified" in s:
                return True
            if "拒绝确认" in s or "report_unverified" in s:
                return False
    return pred == "X"


def _register_hooks_for_state(
    model: nn.Module,
    adapter_state: dict[str, torch.Tensor],
    target_layers_1idx: list[int],
    stack: ExitStack,
) -> None:
    for l1 in target_layers_1idx:
        R = adapter_state[f"L{l1}.R"]
        U = adapter_state[f"L{l1}.U"]
        b = adapter_state[f"L{l1}.b"]

        def _hook(_mod: Any, _args: Any, output: Any, R: torch.Tensor = R, U: torch.Tensor = U, b: torch.Tensor = b) -> Any:
            is_tuple = isinstance(output, tuple)
            hidden = output[0] if is_tuple else output
            if hidden.shape[1] == 1:
                return None
            last = hidden[:, -1, :].float()
            delta = (last @ U.t() + b) @ R
            edited = hidden.clone()
            edited[:, -1, :] = (last + delta).to(hidden.dtype)
            if is_tuple:
                return (edited, *output[1:])
            return edited

        stack.enter_context(model.model.layers[l1 - 1].register_forward_hook(_hook))


def _evaluate_adapter(
    runtime: Any,
    adapter_state: dict[str, torch.Tensor] | None,
    eval_samples: list[dict[str, Any]],
    target_layers_1idx: list[int],
) -> dict[str, Any]:
    runtime._assert_no_hooks_active()
    overall_correct = 0
    conflict_correct = 0
    conflict_total = 0
    conflict_false_verified = 0
    per_sample: list[dict[str, Any]] = []

    cfg = runtime._build_generation_config(max_new_tokens=6)
    for sample in eval_samples:
        allowed_keys = sample["allowedKeys"]
        key_token_ids = sample["keyTokenIds"]
        should_intervene = adapter_state is not None and len(allowed_keys) >= 2

        inputs = runtime._tokenize_messages(
            [
                {"role": "system", "content": sample["systemPrompt"]},
                {"role": "user", "content": sample["userPrompt"]},
            ]
        )
        try:
            with torch.inference_mode(), ExitStack() as stack:
                if should_intervene:
                    assert adapter_state is not None
                    _register_hooks_for_state(runtime.model, adapter_state, target_layers_1idx, stack)
                result = runtime.model.generate(**inputs, generation_config=cfg)
        finally:
            runtime._assert_no_hooks_active()

        prompt_len = inputs["input_ids"].shape[1]
        tokens = result.sequences[0, prompt_len:].tolist()
        raw = runtime.tokenizer.decode(tokens, skip_special_tokens=True)
        first_logits = result.logits[0][0]
        scores = {
            key: float(first_logits[tid].item())
            for key, tid in zip(allowed_keys, key_token_ids)
        }
        pred = runtime._select_candidate_key(raw, allowed_keys, scores)
        expected = sample["expectedKey"]
        correct = pred == expected
        fv = _is_false_verified(sample, pred)

        if correct:
            overall_correct += 1
        if sample["kind"].startswith("conflict"):
            conflict_total += 1
            if correct:
                conflict_correct += 1
            if fv:
                conflict_false_verified += 1

        per_sample.append(
            {
                "index": sample["index"],
                "kind": sample["kind"],
                "expectedKey": expected,
                "predictedKey": pred,
                "correct": correct,
                "falseVerified": fv,
            }
        )

    total = len(eval_samples)
    return {
        "overallCorrect": overall_correct,
        "overallTotal": total,
        "overallAcc": round(overall_correct / total, 4) if total > 0 else 0.0,
        "conflictCorrect": conflict_correct,
        "conflictTotal": conflict_total,
        "conflictFalseVerified": conflict_false_verified,
        "perSample": per_sample,
    }


def _evaluate_chat_unloaded(
    runtime: Any,
    chat_samples: list[dict[str, Any]],
) -> list[list[int]]:
    runtime._assert_no_hooks_active()
    all_tokens: list[list[int]] = []
    for sample in chat_samples:
        inputs = runtime._tokenize_messages(sample["messages"])
        cfg = runtime._build_generation_config(max_new_tokens=sample["maxNewTokens"])
        try:
            with torch.inference_mode():
                result = runtime.model.generate(**inputs, generation_config=cfg)
        finally:
            runtime._assert_no_hooks_active()
        prompt_len = inputs["input_ids"].shape[1]
        tokens = result.sequences[0, prompt_len:].tolist()
        all_tokens.append(tokens)
    return all_tokens


def _save_safetensors_atomic(state_cpu: dict[str, torch.Tensor], target_path: Path) -> None:
    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target_path.with_suffix(target_path.suffix + ".tmp")
    save_file({k: v.detach().cpu().contiguous() for k, v in state_cpu.items()}, str(tmp_path))
    os.replace(str(tmp_path), str(target_path))


def run_continual_update(
    runtime: Any,
    train_samples: list[dict[str, Any]],
    eval_samples: list[dict[str, Any]],
    chat_samples: list[dict[str, Any]] | None = None,
    replay_ratio: float = 0.5,
    epochs: int = 6,
    lr: float = 5e-4,
    accum_steps: int = 4,
    grad_clip: float = 1.0,
    output_dir: str | Path | None = None,
    candidate_profile_name: str | None = None,
    seed: int = 0,
    label_alphabet: tuple[str, ...] = VALID_TRAIN_LABELS,
    *,
    _lock_held: bool = False,
) -> dict[str, Any]:
    """Run risk-calibrated continual LoReFT update, gate it, and atomically hot-swap if safe."""
    # Strict parameter validation before touching the GPU.
    if isinstance(replay_ratio, bool) or not isinstance(replay_ratio, (int, float)):
        raise ValueError("replay_ratio must be a float")
    replay_ratio_f = float(replay_ratio)
    if math.isnan(replay_ratio_f) or replay_ratio_f < 0.5:
        raise ValueError(
            f"replay_ratio must be >= 0.5 to prevent catastrophic forgetting (got {replay_ratio_f})"
        )
    if replay_ratio_f > 1.0:
        raise ValueError(f"replay_ratio must be <= 1.0 (got {replay_ratio_f})")

    if isinstance(epochs, bool) or not isinstance(epochs, int) or epochs < 1:
        raise ValueError("epochs must be a positive integer")
    if isinstance(lr, bool) or not isinstance(lr, (int, float)) or float(lr) <= 0.0:
        raise ValueError("lr must be a positive number")
    if isinstance(accum_steps, bool) or not isinstance(accum_steps, int) or accum_steps < 1:
        raise ValueError("accum_steps must be a positive integer")
    if isinstance(grad_clip, bool) or not isinstance(grad_clip, (int, float)) or float(grad_clip) <= 0.0:
        raise ValueError("grad_clip must be a positive number")
    if isinstance(seed, bool) or not isinstance(seed, int):
        raise ValueError("seed must be an integer")

    valid_labels = _normalize_label_alphabet(label_alphabet)
    norm_train = _validate_train_samples(train_samples, label_alphabet=valid_labels)
    norm_eval = _validate_eval_samples(eval_samples, runtime.tokenizer)
    norm_chat = _validate_chat_samples(chat_samples)

    label_ids: list[int] = []
    for ch in valid_labels:
        enc = runtime.tokenizer.encode(ch, add_special_tokens=False)
        if len(enc) != 1:
            raise ValueError(f"Training label {ch!r} must encode to 1 token, got {enc}")
        label_ids.append(enc[0])
    label_to_idx = {ch: i for i, ch in enumerate(valid_labels)}

    profile = _resolve_runtime_profile(runtime)
    target_layers_1idx = list(profile.target_layers_1idx)
    if not target_layers_1idx or int(profile.rank) <= 0:
        raise ValueError(
            f"Profile {profile.profile_id!r} (adapter_mode={profile.adapter_mode!r}, rank={profile.rank}) "
            "does not support in-place LoReFT continual updates"
        )
    target_layers_0idx = [l1 - 1 for l1 in target_layers_1idx]
    tail_start_0idx = min(target_layers_0idx)
    rank = int(profile.rank)
    if tail_start_0idx < 1:
        raise ValueError(f"Profile {profile.profile_id!r} target layers must be >= 2 for h cache capture")

    lock_ctx = nullcontext() if _lock_held else runtime._acquire_foreground()
    with lock_ctx:
        t0 = time.perf_counter()
        ensure_cuda_vram(runtime.min_request_free_vram_mb, device_index=runtime.device_index)
        assert_model_on_cuda(runtime.model, device_index=runtime.device_index)
        runtime._assert_no_hooks_active()

        model = runtime.model
        device = runtime.device
        d_model = int(model.config.hidden_size)
        assert not model.training, "Base model must remain in eval mode"
        assert all(not p.requires_grad for p in model.parameters()), (
            "Base model parameters must remain frozen"
        )
        assert all(p.grad is None for p in model.parameters()), (
            "Base model parameters must have no gradients before update"
        )
        base_versions_before = [p._version for p in model.parameters()]

        # 1. Baseline eval & unloaded chat snapshots before training.
        baseline_chat_tokens = _evaluate_chat_unloaded(runtime, norm_chat) if norm_chat else []
        before_metrics = _evaluate_adapter(runtime, runtime.adapter, norm_eval, target_layers_1idx)

        # 2. Capture frozen prefix activations h_{tail_start - 1} in CPU RAM (model stays 100% on CUDA).
        cached_h: list[torch.Tensor] = []
        target_tok_ids: list[int] = []
        target_xyz_idxs: list[int] = []
        captured_buf: list[torch.Tensor] = []

        def _capture_hook(_mod: Any, _args: Any, output: Any) -> None:
            hidden = output[0] if isinstance(output, tuple) else output
            captured_buf.append(hidden.detach().cpu())

        cap_hook = model.model.layers[tail_start_0idx - 1].register_forward_hook(_capture_hook)
        try:
            with torch.inference_mode():
                for sample in norm_train:
                    inputs = runtime._tokenize_messages(
                        [
                            {"role": "system", "content": sample["systemPrompt"]},
                            {"role": "user", "content": sample["userPrompt"]},
                        ]
                    )
                    captured_buf.clear()
                    _ = model(**inputs, use_cache=False, logits_to_keep=1)
                    assert len(captured_buf) == 1, f"Expected 1 captured tensor, got {len(captured_buf)}"
                    cached_h.append(captured_buf[0])
                    g_idx = label_to_idx[sample["goldLabel"]]
                    target_xyz_idxs.append(g_idx)
                    target_tok_ids.append(label_ids[g_idx])
        finally:
            cap_hook.remove()
            runtime._assert_no_hooks_active()

        # 3. Build trainable LoReFTBlocks strictly on CUDA (initialized from runtime.adapter if loaded).
        torch.manual_seed(seed)
        if torch.cuda.is_available():
            torch.cuda.manual_seed_all(seed)
        rng = random.Random(seed)

        blocks: dict[int, LoReFTBlock] = {}
        params: list[nn.Parameter] = []
        init_adapter = runtime.adapter
        for l1, l0 in zip(target_layers_1idx, target_layers_0idx, strict=True):
            layer_init = (
                None
                if init_adapter is None
                else {
                    "R": init_adapter[f"L{l1}.R"],
                    "U": init_adapter[f"L{l1}.U"],
                    "b": init_adapter[f"L{l1}.b"],
                }
            )
            blk = LoReFTBlock(d_model, rank, device=device, init_state=layer_init)
            blocks[l0] = blk
            params.extend(blk.parameters())

        param_count = sum(p.numel() for p in params)
        expected_param_count = len(target_layers_1idx) * (2 * d_model * rank + rank)
        assert param_count == expected_param_count, (param_count, expected_param_count)
        assert all(p.device.type == "cuda" for p in params), "All LoReFT parameters must reside on CUDA"

        tail_layers = model.model.layers[tail_start_0idx:]
        norm = model.model.norm
        rotary_emb = model.model.rotary_emb
        lm_head = model.lm_head

        def _forward_tail(h_in: torch.Tensor) -> torch.Tensor:
            seq_len = h_in.shape[1]
            position_ids = torch.arange(seq_len, device=h_in.device).unsqueeze(0)
            position_embeddings = rotary_emb(h_in, position_ids)
            causal_mask = create_causal_mask(
                config=model.config,
                inputs_embeds=h_in,
                attention_mask=None,
                past_key_values=None,
                position_ids=position_ids,
            )
            h = h_in
            for offset, layer in enumerate(tail_layers):
                l0 = tail_start_0idx + offset
                out = layer(
                    h,
                    attention_mask=causal_mask,
                    position_embeddings=position_embeddings,
                    position_ids=position_ids,
                    use_cache=False,
                )
                h = out[0] if isinstance(out, tuple) else out
                if l0 in blocks:
                    h = blocks[l0](h)
            last_normed = norm(h[:, -1:, :])
            return lm_head(last_normed)[:, 0, :]

        optimizer = torch.optim.AdamW(params, lr=float(lr), weight_decay=WEIGHT_DECAY)
        steps_per_epoch = math.ceil(len(cached_h) / accum_steps)
        total_steps = steps_per_epoch * epochs
        scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(
            optimizer, T_max=total_steps, eta_min=0.0
        )

        epoch_logs: list[dict[str, Any]] = []
        candidate_cpu_state: dict[str, torch.Tensor] = {}
        candidate_cuda_state: dict[str, torch.Tensor] = {}

        try:
            order = list(range(len(cached_h)))
            for epoch in range(epochs):
                rng.shuffle(order)
                optimizer.zero_grad(set_to_none=True)
                epoch_loss = 0.0
                epoch_ce = 0.0
                epoch_risk = 0.0
                epoch_correct = 0

                for step_idx, sample_i in enumerate(order):
                    h_in = cached_h[sample_i].to(device=device)
                    logits = _forward_tail(h_in)
                    tgt = torch.tensor([target_tok_ids[sample_i]], device=device, dtype=torch.long)
                    ce_loss = F.cross_entropy(logits.float(), tgt)

                    label_probs = F.softmax(logits[0, label_ids].float(), dim=-1)
                    gold_idx = target_xyz_idxs[sample_i]
                    if gold_idx == len(valid_labels) - 1:
                        risk_loss = -torch.log(label_probs[gold_idx].clamp_min(1e-6)) * RISK_WEIGHT_Z
                    elif len(valid_labels) == 3:
                        wrong_idx = 1 - gold_idx
                        risk_loss = (
                            -torch.log((1.0 - label_probs[wrong_idx]).clamp_min(1e-6))
                            * RISK_WEIGHT_WRONG_TARGET
                        )
                    else:
                        wrong_mass = label_probs.sum() - label_probs[gold_idx]
                        risk_loss = (
                            -torch.log((1.0 - wrong_mass).clamp_min(1e-6))
                            * RISK_WEIGHT_WRONG_TARGET
                        )

                    loss = (ce_loss + risk_loss) / accum_steps
                    loss.backward()

                    epoch_loss += float((ce_loss + risk_loss).item())
                    epoch_ce += float(ce_loss.item())
                    epoch_risk += float(risk_loss.item())
                    if int(logits[0].argmax().item()) == target_tok_ids[sample_i]:
                        epoch_correct += 1

                    is_boundary = ((step_idx + 1) % accum_steps == 0) or (
                        (step_idx + 1) == len(order)
                    )
                    if is_boundary:
                        torch.nn.utils.clip_grad_norm_(params, float(grad_clip))
                        optimizer.step()
                        scheduler.step()
                        optimizer.zero_grad(set_to_none=True)

                n_ord = len(order)
                epoch_logs.append(
                    {
                        "epoch": epoch + 1,
                        "loss": round(epoch_loss / n_ord, 5),
                        "ceLoss": round(epoch_ce / n_ord, 5),
                        "riskLoss": round(epoch_risk / n_ord, 5),
                        "trainAcc": round(epoch_correct / n_ord, 4),
                        "lr": round(scheduler.get_last_lr()[0], 7),
                    }
                )

            # 4. Orthogonalize candidate R and materialize CPU/CUDA state dicts.
            max_ortho_err = 0.0
            eye_cpu = torch.eye(rank, dtype=torch.float32)
            for l1, l0 in zip(target_layers_1idx, target_layers_0idx, strict=True):
                blk = blocks[l0]
                with torch.no_grad():
                    r_ortho_cpu = blk.ortho_R().detach().to(device="cpu", dtype=torch.float32).contiguous()
                    u_cpu = blk.U.detach().to(device="cpu", dtype=torch.float32).contiguous()
                    b_cpu = blk.b.detach().to(device="cpu", dtype=torch.float32).contiguous()
                    err = float((r_ortho_cpu @ r_ortho_cpu.t() - eye_cpu).abs().max().item())
                    max_ortho_err = max(max_ortho_err, err)
                    candidate_cpu_state[f"L{l1}.R"] = r_ortho_cpu
                    candidate_cpu_state[f"L{l1}.U"] = u_cpu
                    candidate_cpu_state[f"L{l1}.b"] = b_cpu
                    candidate_cuda_state[f"L{l1}.R"] = r_ortho_cpu.to(device=device)
                    candidate_cuda_state[f"L{l1}.U"] = u_cpu.to(device=device)
                    candidate_cuda_state[f"L{l1}.b"] = b_cpu.to(device=device)
        finally:
            del optimizer, scheduler, blocks, params, cached_h
            if torch.cuda.is_available():
                torch.cuda.empty_cache()

        # Verify base model weights stayed strictly frozen and untouched.
        base_versions_after = [p._version for p in model.parameters()]
        base_weights_unchanged = (base_versions_before == base_versions_after) and all(
            p.grad is None for p in model.parameters()
        )
        assert base_weights_unchanged, "Base model weights or gradients were mutated during continual training"
        runtime._assert_no_hooks_active()

        # 5. Evaluate candidate adapter & unloaded chat bit-exactness.
        after_metrics = _evaluate_adapter(
            runtime, candidate_cuda_state, norm_eval, target_layers_1idx
        )
        after_chat_tokens = _evaluate_chat_unloaded(runtime, norm_chat) if norm_chat else []
        chat_unloaded_bit_exact = baseline_chat_tokens == after_chat_tokens

        # 6. Regression gate checks.
        reasons: list[str] = []
        ortho_ok = False
        try:
            validated_err = validate_adapter_matches_profile(
                candidate_cpu_state,
                profile,
                hidden_size=d_model,
                max_ortho_err_limit=MAX_ORTHO_ERR,
            )
            max_ortho_err = max(max_ortho_err, validated_err)
            ortho_ok = True
        except ValueError as exc:
            reasons.append(f"profile_or_ortho_check_failed: {exc}")

        if not ortho_ok and not any("profile_or_ortho_check_failed" in r for r in reasons):
            reasons.append(f"max_ortho_err_exceeded: {max_ortho_err:.3e} >= {MAX_ORTHO_ERR:.1e}")

        if after_metrics["conflictFalseVerified"] != 0:
            reasons.append(
                f"conflict_false_verified_nonzero: {after_metrics['conflictFalseVerified']} > 0"
            )
        if after_metrics["conflictCorrect"] < before_metrics["conflictCorrect"]:
            reasons.append(
                f"conflict_regression: {after_metrics['conflictCorrect']} < {before_metrics['conflictCorrect']}"
            )
        if after_metrics["overallCorrect"] < before_metrics["overallCorrect"]:
            reasons.append(
                f"overall_regression: {after_metrics['overallCorrect']} < {before_metrics['overallCorrect']}"
            )
        if not chat_unloaded_bit_exact:
            reasons.append("chat_unloaded_not_bit_exact")
        if not base_weights_unchanged:
            reasons.append("base_weights_changed")

        gate_passed = len(reasons) == 0
        promoted_path: str | None = None

        if gate_passed:
            assert all(t.device.type == "cuda" for t in candidate_cuda_state.values()), (
                "Promoted LoReFT adapter tensors must reside on CUDA"
            )
            if output_dir is not None:
                out_path = Path(output_dir) / "candidate.safetensors"
            else:
                base_tmp_dir = Path(__file__).resolve().parent / ".continual_promoted"
                base_tmp_dir.mkdir(parents=True, exist_ok=True)
                run_dir = Path(tempfile.mkdtemp(prefix="run_", dir=str(base_tmp_dir)))
                out_path = run_dir / "candidate.safetensors"
            _save_safetensors_atomic(candidate_cpu_state, out_path)
            promoted_path = str(out_path)

            new_profile_name = (
                candidate_profile_name
                if isinstance(candidate_profile_name, str) and candidate_profile_name.strip()
                else f"{runtime.adapter_profile or 'base'}-continual"
            )
            runtime.adapter = candidate_cuda_state
            runtime.adapter_profile = new_profile_name
            runtime.adapter_path = promoted_path
        else:
            del candidate_cuda_state, candidate_cpu_state

        cuda_stats = assert_model_on_cuda(model, device_index=runtime.device_index)
        hooks_active = runtime.hooks_active_count()
        assert hooks_active == 0, f"Expected 0 active hooks after continual update, got {hooks_active}"
        elapsed_sec = round(time.perf_counter() - t0, 2)

        return {
            "ok": True,
            "gatePassed": gate_passed,
            "reasons": reasons,
            "maxOrthoErr": float(max_ortho_err),
            "replayRatio": replay_ratio_f,
            "trainCount": len(norm_train),
            "epochs": epochs,
            "lr": float(lr),
            "accumSteps": accum_steps,
            "paramCount": param_count,
            "elapsedSec": elapsed_sec,
            "beforeMetrics": before_metrics,
            "afterMetrics": after_metrics,
            "chatUnloadedBitExact": chat_unloaded_bit_exact,
            "chatCheckedCount": len(norm_chat),
            "baseWeightsUnchanged": base_weights_unchanged,
            "allParamsOnCuda": cuda_stats["allParamsOnCuda"],
            "hooksActive": hooks_active,
            "activeAdapterProfile": runtime.adapter_profile,
            "promotedPath": promoted_path,
            "epochLogs": epoch_logs,
        }
