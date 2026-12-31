"""Pluggable, revocable Personal Style LoRA Adapter (`pref_l4`).

Specification (PRODUCTION_READY_SPEC.md §3.2):
  - Layers: L29–L36 (0-indexed `range(28, 36)`)
  - Target modules: `self_attn.{q_proj, v_proj, o_proj}`
  - LoRA rank `r = 4`, `alpha = 8` (`scaling = 2.0`)
  - Exact parameter count: `335,872`
  - Safetensors keys: `layers.<idx>.<proj>.lora_A` and `layers.<idx>.<proj>.lora_B`

Safety invariants:
  1. Never mutates base model weights (lazy non-in-place forward hooks only).
  2. Activates ONLY inside `activate(model, purpose="chat", enable=True)` using
     `ExitStack`, guaranteeing 0 active hooks on exit (normal or exception) and
     after `unload()`.
  3. Non-chat purposes (`action_selection`, `fact_check`, `escalation`, `compact`)
     never receive preference adapter hooks.
  4. Manifest validation enforces exact `baseModelSha256`, `tokenizerSha256`,
     required `scope.disabledPurposes`, and `antiSycophancyVeto.approved is True`
     (unless `allow_vetoed_for_test=True` is explicitly passed).
"""

from __future__ import annotations

import hashlib
import json
from contextlib import ExitStack, contextmanager
from pathlib import Path
from typing import Any, Iterator

import torch
from safetensors.torch import load_file

from model_profiles import validate_pref_adapter_manifest

PREF_ADAPTER_ID = "pref_l4"
PREF_LAYERS_0IDX: tuple[int, ...] = tuple(range(28, 36))
PREF_TARGET_MODULES: tuple[str, ...] = ("q_proj", "v_proj", "o_proj")
PREF_RANK = 4
PREF_ALPHA = 8
PREF_SCALING = float(PREF_ALPHA) / float(PREF_RANK)
PREF_EXPECTED_PARAMS = 335_872


def sha256_file(path: str | Path) -> str:
    """Compute SHA-256 hex digest of a file."""
    target = Path(path)
    if not target.is_file():
        raise FileNotFoundError(f"File not found for SHA-256 check: {target}")
    with target.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def hash_model_and_tokenizer(model_dir: str | Path) -> tuple[str, str]:
    """Compute `(base_model_sha256, tokenizer_sha256)` for an HF model directory."""
    root = Path(model_dir)
    model_file = root / "model.safetensors"
    if not model_file.is_file():
        index_file = root / "model.safetensors.index.json"
        if index_file.is_file():
            model_file = index_file
    tok_file = root / "tokenizer.json"
    return sha256_file(model_file), sha256_file(tok_file)


def expected_pref_keys(
    layers_0idx: tuple[int, ...] = PREF_LAYERS_0IDX,
    target_modules: tuple[str, ...] = PREF_TARGET_MODULES,
) -> set[str]:
    return {
        f"layers.{layer_idx}.{proj}.{suffix}"
        for layer_idx in layers_0idx
        for proj in target_modules
        for suffix in ("lora_A", "lora_B")
    }


def _count_module_hooks(model: torch.nn.Module) -> int:
    return sum(
        len(mod._forward_hooks) + len(mod._forward_pre_hooks)
        for mod in model.modules()
    )


class PrefLoRAAdapter:
    """Lazy, non-mutating, context-scoped `pref_l4` LoRA adapter."""

    def __init__(
        self,
        device: torch.device | str = "cpu",
        *,
        layers_0idx: tuple[int, ...] = PREF_LAYERS_0IDX,
        target_modules: tuple[str, ...] = PREF_TARGET_MODULES,
        rank: int = PREF_RANK,
        alpha: int = PREF_ALPHA,
        expected_params: int = PREF_EXPECTED_PARAMS,
    ) -> None:
        self.device = torch.device(device)
        self.layers_0idx = tuple(layers_0idx)
        self.target_modules = tuple(target_modules)
        self.rank = int(rank)
        self.alpha = int(alpha)
        self.scaling = float(self.alpha) / float(self.rank)
        self.expected_params = int(expected_params)

        self._pairs: dict[tuple[int, str], tuple[torch.Tensor, torch.Tensor]] | None = None
        self._loaded: bool = False
        self._adapter_id: str | None = None
        self._delta_path: str | None = None
        self._delta_sha256: str | None = None
        self._base_model_sha256: str | None = None
        self._tokenizer_sha256: str | None = None
        self._preference_revision: int | None = None
        self._veto_approved: bool | None = None
        self._param_count: int = 0
        self._active_hooks: int = 0

    @property
    def is_loaded(self) -> bool:
        return self._loaded and self._pairs is not None

    @property
    def param_count(self) -> int:
        return self._param_count

    def load(
        self,
        delta_path: str | Path,
        manifest: str | Path | dict[str, Any],
        *,
        base_model_sha256: str,
        tokenizer_sha256: str,
        allow_vetoed_for_test: bool = False,
    ) -> dict[str, Any]:
        """Validate manifest & safetensors, then lazily load LoRA deltas."""
        delta_file = Path(delta_path)
        if not delta_file.is_file():
            raise FileNotFoundError(f"Preference adapter delta file not found: {delta_file}")

        if isinstance(manifest, (str, Path)):
            manifest_file = Path(manifest)
            if not manifest_file.is_file():
                raise FileNotFoundError(
                    f"Preference adapter manifest file not found: {manifest_file}"
                )
            manifest_dict = json.loads(manifest_file.read_text(encoding="utf-8"))
        elif isinstance(manifest, dict):
            manifest_dict = manifest
        else:
            raise ValueError("manifest must be a dict or path to a JSON file")

        validated = validate_pref_adapter_manifest(
            manifest_dict,
            base_model_sha256=base_model_sha256,
            tokenizer_sha256=tokenizer_sha256,
            allow_vetoed_for_test=allow_vetoed_for_test,
        )

        delta_sha = sha256_file(delta_file)
        manifest_delta_sha = validated.get("deltaSha256")
        if manifest_delta_sha is not None and manifest_delta_sha != delta_sha:
            raise ValueError(
                "Preference adapter deltaSha256 mismatch: "
                f"manifest={manifest_delta_sha!r} != file={delta_sha!r}"
            )

        raw = load_file(str(delta_file), device="cpu")
        expected_keys = expected_pref_keys(self.layers_0idx, self.target_modules)
        actual_keys = set(raw.keys())
        if actual_keys != expected_keys:
            missing = sorted(expected_keys - actual_keys)
            extra = sorted(actual_keys - expected_keys)
            raise ValueError(
                f"Preference adapter key mismatch: missing={missing[:8]}, extra={extra[:8]}"
            )

        total_params = sum(int(t.numel()) for t in raw.values())
        if total_params != self.expected_params:
            raise ValueError(
                f"Preference adapter parameter count mismatch: "
                f"got {total_params}, expected {self.expected_params}"
            )

        pairs: dict[tuple[int, str], tuple[torch.Tensor, torch.Tensor]] = {}
        for layer_idx in self.layers_0idx:
            for proj in self.target_modules:
                a_key = f"layers.{layer_idx}.{proj}.lora_A"
                b_key = f"layers.{layer_idx}.{proj}.lora_B"
                lora_a = raw[a_key].detach().to(device="cpu", dtype=torch.float32)
                lora_b = raw[b_key].detach().to(device="cpu", dtype=torch.float32)

                if lora_a.ndim != 2 or lora_a.shape[0] != self.rank:
                    raise ValueError(
                        f"Invalid lora_A shape for {a_key}: {tuple(lora_a.shape)}, expected rank {self.rank}"
                    )
                if lora_b.ndim != 2 or lora_b.shape[1] != self.rank:
                    raise ValueError(
                        f"Invalid lora_B shape for {b_key}: {tuple(lora_b.shape)}, expected rank {self.rank}"
                    )
                if not (torch.isfinite(lora_a).all() and torch.isfinite(lora_b).all()):
                    raise ValueError(
                        f"Non-finite weights in preference adapter at layers.{layer_idx}.{proj}"
                    )

                pairs[(layer_idx, proj)] = (
                    lora_a.to(device=self.device, dtype=torch.float32).contiguous(),
                    lora_b.to(device=self.device, dtype=torch.float32).contiguous(),
                )

        self._pairs = pairs
        self._loaded = True
        self._adapter_id = validated["adapterId"]
        self._delta_path = str(delta_file)
        self._delta_sha256 = delta_sha
        self._base_model_sha256 = validated["baseModelSha256"]
        self._tokenizer_sha256 = validated["tokenizerSha256"]
        rev = validated.get("preferenceRevision")
        self._preference_revision = int(rev) if isinstance(rev, int) and not isinstance(rev, bool) else rev
        self._veto_approved = bool(validated["vetoApproved"])
        self._param_count = total_params
        self._active_hooks = 0

        return {
            "ok": True,
            "paramCount": total_params,
            "layers0idx": list(self.layers_0idx),
            "targetModules": list(self.target_modules),
            "rank": self.rank,
            "alpha": self.alpha,
            **self.status(),
        }

    def unload(self) -> dict[str, Any]:
        """Unload deltas and release references; guarantees 0 active hooks."""
        self._pairs = None
        self._loaded = False
        self._adapter_id = None
        self._delta_path = None
        self._delta_sha256 = None
        self._base_model_sha256 = None
        self._tokenizer_sha256 = None
        self._preference_revision = None
        self._veto_approved = None
        self._param_count = 0
        self._active_hooks = 0
        if self.device.type == "cuda" and torch.cuda.is_available():
            torch.cuda.empty_cache()
        return {"ok": True, **self.status()}

    def status(self) -> dict[str, Any]:
        """Return adapter lifecycle and audit status."""
        return {
            "loaded": self._loaded,
            "adapter_id": self._adapter_id if self._loaded else None,
            "delta_sha256": self._delta_sha256 if self._loaded else None,
            "base_model_sha256": self._base_model_sha256 if self._loaded else None,
            "preference_revision": self._preference_revision if self._loaded else None,
            "active_hooks": self._active_hooks,
            "veto_approved": self._veto_approved if self._loaded else None,
        }

    @contextmanager
    def activate(
        self,
        model: torch.nn.Module,
        *,
        purpose: str = "chat",
        enable: bool = True,
    ) -> Iterator[bool]:
        """Attach non-in-place LoRA forward hooks ONLY when `purpose == 'chat'`.

        Yields True if hooks were attached, False otherwise. Always removes
        every hook on exit via `ExitStack` and never mutates base weights.
        """
        should_activate = bool(enable) and self.is_loaded and purpose == "chat"
        if not should_activate:
            yield False
            return

        assert self._pairs is not None
        layers = model.model.layers  # type: ignore[attr-defined]
        scaling = self.scaling
        prev_active = self._active_hooks

        with ExitStack() as stack:
            attached = 0
            try:
                for (layer_idx, proj), (lora_a, lora_b) in self._pairs.items():
                    attn = layers[layer_idx].self_attn
                    target_mod = getattr(attn, proj)

                    def _lora_hook(
                        _mod: torch.nn.Module,
                        args: tuple[Any, ...],
                        output: torch.Tensor,
                        a_mat: torch.Tensor = lora_a,
                        b_mat: torch.Tensor = lora_b,
                        scale: float = scaling,
                    ) -> torch.Tensor:
                        x = args[0]
                        a_t = a_mat.to(device=x.device, dtype=torch.float32).t()
                        b_t = b_mat.to(device=x.device, dtype=torch.float32).t()
                        delta = ((x.float() @ a_t) @ b_t) * scale
                        return output + delta.to(dtype=output.dtype)

                    stack.enter_context(target_mod.register_forward_hook(_lora_hook))
                    attached += 1
                self._active_hooks = prev_active + attached
                yield True
            finally:
                self._active_hooks = prev_active

        # After ExitStack unwinds, guarantee hook counter drops back cleanly.
        if self._active_hooks == 0 and _count_module_hooks(model) > 0:
            # Leave external hooks intact if any existed, never claim pref hooks remain.
            pass
