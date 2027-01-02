"""Multi-model LoReFT profile registry and strict compatibility validators.

CPU and host-RAM offloading (`device_map="auto"`) are strictly forbidden across
all profiles. Every profile enforces its own physical CUDA VRAM threshold and
optional dependency check (such as `bitsandbytes` for INT4-NF4).
"""

from __future__ import annotations

import importlib.util
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import torch

from gpu_guard import ensure_cuda_vram

if not __debug__:
    raise RuntimeError("GPU runtime assertions must remain active; do not run Python with -O")

DEFAULT_MODEL_PROFILE_ID = "qwen2.5-3b-bf16"
L4_MERGED_PROFILE_ID = "qwen2.5-3b-l4-merged"

ENV_PRIMARY_MODEL_PATH = "AIRI_OPEN_LOCAL_MODEL_PATH"
ENV_FALLBACK_MODEL_PATH = "AIRI_OPEN_LOCAL_FALLBACK_MODEL_PATH"

_L4_T4_REL_PARTS = ("browser-draft-p0", "p2", "routing", "l4_breakthrough", "exported_l4_t4_model")
_L4_T3_REL_PARTS = ("browser-draft-p0", "p2", "b3_cot_continual", "exported_l4_t3_model")
_BASE_3B_REL_PARTS = ("models", "Qwen2.5-3B-Instruct")
_L4_MERGED_SIBLING_REL_PARTS = ("models", "qwen2.5-3b-l4-merged")


def _discover_repo_relative_dir(*rel_parts: str, anchor: Path | None = None) -> str:
    """Search repo-relative parent directories for an existing model directory."""
    here = (anchor or Path(__file__)).resolve()
    parents = here.parents
    # parents[2] = repository root, parents[3] = sibling workspace container (when present)
    for idx in (2, 3):
        if len(parents) > idx:
            candidate = parents[idx].joinpath(*rel_parts)
            if candidate.is_dir():
                return str(candidate)
    return ""


def _env_dir(var_name: str) -> str:
    raw = os.environ.get(var_name, "").strip()
    if raw and Path(raw).is_dir():
        return str(Path(raw))
    return ""


DEFAULT_L4_T4_MODEL_PATH = (
    _env_dir(ENV_PRIMARY_MODEL_PATH)
    or _discover_repo_relative_dir(*_L4_T4_REL_PARTS)
    or _discover_repo_relative_dir(*_L4_MERGED_SIBLING_REL_PARTS)
)
DEFAULT_L4_T3_MODEL_PATH = (
    _env_dir(ENV_FALLBACK_MODEL_PATH)
    or _discover_repo_relative_dir(*_L4_T3_REL_PARTS)
)
DEFAULT_BASE_3B_MODEL_PATH = _discover_repo_relative_dir(*_BASE_3B_REL_PARTS)
REQUIRED_DISABLED_PREF_PURPOSES = (
    "action_selection",
    "fact_check",
    "escalation",
    "compact",
)
MAX_ORTHO_ERR = 1e-5


@dataclass(frozen=True)
class ModelProfile:
    """Declarative hardware, quantization, and adapter layout specification."""

    profile_id: str
    family: str
    min_free_vram_mb: int
    target_layers_1idx: list[int]
    rank: int
    quantization: str
    requires_bitsandbytes: bool
    notes: str
    adapter_mode: str = "loreft"
    default_model_path: str | None = None
    fallback_model_path: str | None = None
    supports_thinking: bool = False


MODEL_PROFILES: dict[str, ModelProfile] = {
    "qwen2.5-3b-l4-merged": ModelProfile(
        profile_id="qwen2.5-3b-l4-merged",
        family="qwen2.5",
        min_free_vram_mb=6800,
        target_layers_1idx=[],
        rank=0,
        quantization="bf16",
        requires_bitsandbytes=False,
        adapter_mode="lora_pref_only",
        default_model_path=DEFAULT_L4_T4_MODEL_PATH,
        fallback_model_path=DEFAULT_L4_T3_MODEL_PATH,
        supports_thinking=False,
        notes="Standalone merged L4 BF16 runtime (no LoReFT hooks; optional revocable pref_l4 LoRA for chat only).",
    ),
    "qwen2.5-3b-bf16": ModelProfile(
        profile_id="qwen2.5-3b-bf16",
        family="qwen2.5",
        min_free_vram_mb=6800,
        target_layers_1idx=[24, 26, 28, 30, 32, 34],
        rank=8,
        quantization="bf16",
        requires_bitsandbytes=False,
        adapter_mode="loreft",
        default_model_path=DEFAULT_BASE_3B_MODEL_PATH,
        supports_thinking=False,
        notes="Historical 3B BF16 LoReFT runtime retained for regression comparison.",
    ),
    "qwen3-4b-bf16": ModelProfile(
        profile_id="qwen3-4b-bf16",
        family="qwen3",
        min_free_vram_mb=8500,
        target_layers_1idx=[],
        rank=0,
        quantization="bf16",
        requires_bitsandbytes=False,
        adapter_mode="lora_pref_only",
        supports_thinking=True,
        notes="Qwen3-4B BF16 runtime with explicit enable_thinking control (default off) and streaming <think> separation.",
    ),
    "qwen3.5-9b-int4-bnb": ModelProfile(
        profile_id="qwen3.5-9b-int4-bnb",
        family="qwen3.5",
        min_free_vram_mb=7200,
        target_layers_1idx=[],
        rank=0,
        quantization="int4-nf4",
        requires_bitsandbytes=True,
        adapter_mode="lora_pref_only",
        supports_thinking=True,
        notes="Qwen3.5-9B hybrid INT4-NF4 QLoRA GPU-only runtime (requires bitsandbytes; fits 12 GB VRAM; no CPU offload).",
    ),
    "smollm2-1.7b-bf16": ModelProfile(
        profile_id="smollm2-1.7b-bf16",
        family="smollm2",
        min_free_vram_mb=4000,
        target_layers_1idx=[],
        rank=0,
        quantization="bf16",
        requires_bitsandbytes=False,
        adapter_mode="lora_pref_only",
        supports_thinking=False,
        notes="SmolLM2-1.7B BF16 low-VRAM runtime (24L, dynamic EOS, JSON tool framing fallback).",
    ),
    "generic-hf-causal-lm": ModelProfile(
        profile_id="generic-hf-causal-lm",
        family="generic",
        min_free_vram_mb=2400,
        target_layers_1idx=[],
        rank=0,
        quantization="bf16",
        requires_bitsandbytes=False,
        adapter_mode="lora_pref_only",
        supports_thinking=False,
        notes="Generic HF causal LM BF16 runtime using dynamic EOS, layer count, and template capability detection.",
    ),
    "gguf-q4-local": ModelProfile(
        profile_id="gguf-q4-local",
        family="gguf",
        min_free_vram_mb=2400,
        target_layers_1idx=[],
        rank=0,
        quantization="q4_k_m",
        requires_bitsandbytes=False,
        adapter_mode="gguf_lora",
        supports_thinking=False,
        notes="Consumer low-VRAM GGUF Q4_K_M profile served via llama.cpp llama-server.",
    ),
    "qwen2.5-7b-bf16": ModelProfile(
        profile_id="qwen2.5-7b-bf16",
        family="qwen2.5",
        min_free_vram_mb=15800,
        target_layers_1idx=[18, 20, 22, 24, 26, 28],
        rank=8,
        quantization="bf16",
        requires_bitsandbytes=False,
        supports_thinking=False,
        notes="7B BF16 GPU-only runtime (requires >=16 GB+ physical free VRAM, e.g. 24 GB GPU).",
    ),
    "qwen2.5-7b-int4-bnb": ModelProfile(
        profile_id="qwen2.5-7b-int4-bnb",
        family="qwen2.5",
        min_free_vram_mb=6200,
        target_layers_1idx=[18, 20, 22, 24, 26, 28],
        rank=8,
        quantization="int4-nf4",
        requires_bitsandbytes=True,
        supports_thinking=False,
        notes="7B INT4-NF4 quantized GPU-only runtime (requires bitsandbytes; no CPU offload).",
    ),
}


def is_bitsandbytes_installed() -> bool:
    """Return True if the `bitsandbytes` package can be located in the active env."""
    return importlib.util.find_spec("bitsandbytes") is not None


def get_model_profile(profile_id: str) -> ModelProfile:
    """Look up a registered `ModelProfile` by ID, raising ValueError if unknown."""
    if not isinstance(profile_id, str) or profile_id not in MODEL_PROFILES:
        available = ", ".join(sorted(MODEL_PROFILES.keys()))
        raise ValueError(f"Unknown model profile {profile_id!r}. Available profiles: {available}")
    return MODEL_PROFILES[profile_id]


def resolve_default_model_path(
    primary: str | Path | None = None,
    fallback: str | Path | None = None,
    base_fallback: str | Path | None = None,
    *,
    anchor: Path | None = None,
) -> str:
    """Resolve the default local BF16 model path using env vars and repo-relative discovery.

    Priority when no explicit paths are supplied:
      1. ``AIRI_OPEN_LOCAL_MODEL_PATH`` (if set and exists on disk)
      2. ``AIRI_OPEN_LOCAL_FALLBACK_MODEL_PATH`` (if set and exists on disk)
      3. Repo-relative sibling directories (``browser-draft-p0/...``, ``models/...``)
      4. ``""`` if none exist on disk.
    """
    if primary is not None or fallback is not None or base_fallback is not None:
        explicit_candidates = (primary, fallback, base_fallback)
        for candidate in explicit_candidates:
            if candidate is None:
                continue
            text = str(candidate).strip()
            if text and Path(text).is_dir():
                return str(Path(text))
        return ""

    candidates: list[str] = [
        _env_dir(ENV_PRIMARY_MODEL_PATH),
        _env_dir(ENV_FALLBACK_MODEL_PATH),
        _discover_repo_relative_dir(*_L4_T4_REL_PARTS, anchor=anchor),
        _discover_repo_relative_dir(*_L4_T3_REL_PARTS, anchor=anchor),
        _discover_repo_relative_dir(*_L4_MERGED_SIBLING_REL_PARTS, anchor=anchor),
        _discover_repo_relative_dir(*_BASE_3B_REL_PARTS, anchor=anchor),
    ]
    for cand in candidates:
        if cand and Path(cand).is_dir():
            return str(Path(cand))
    return ""


def validate_pref_adapter_manifest(
    manifest: dict[str, Any],
    base_model_sha256: str,
    tokenizer_sha256: str,
    allow_vetoed_for_test: bool = False,
) -> dict[str, Any]:
    """Validate a `pref_l4` manifest against active base model hashes and safety gates.

    Enforces:
      1. Exact `baseModelSha256` match.
      2. Exact `tokenizerSha256` match.
      3. `scope.disabledPurposes` contains all non-chat purposes
         (`action_selection`, `fact_check`, `escalation`, `compact`) and none
         of them appear in `scope.enabledPurposes`.
      4. `antiSycophancyVeto.approved is True` unless `allow_vetoed_for_test=True`.
    """
    if not isinstance(manifest, dict):
        raise ValueError("Preference adapter manifest must be a JSON object")
    if not isinstance(base_model_sha256, str) or not base_model_sha256.strip():
        raise ValueError("base_model_sha256 must be a non-empty string")
    if not isinstance(tokenizer_sha256, str) or not tokenizer_sha256.strip():
        raise ValueError("tokenizer_sha256 must be a non-empty string")

    manifest_base_sha = manifest.get("baseModelSha256")
    if not isinstance(manifest_base_sha, str) or manifest_base_sha != base_model_sha256:
        raise ValueError(
            "Preference adapter baseModelSha256 mismatch: "
            f"manifest={manifest_base_sha!r} != runtime={base_model_sha256!r}"
        )

    manifest_tok_sha = manifest.get("tokenizerSha256")
    if not isinstance(manifest_tok_sha, str) or manifest_tok_sha != tokenizer_sha256:
        raise ValueError(
            "Preference adapter tokenizerSha256 mismatch: "
            f"manifest={manifest_tok_sha!r} != runtime={tokenizer_sha256!r}"
        )

    scope = manifest.get("scope")
    if not isinstance(scope, dict):
        raise ValueError("Preference adapter manifest missing 'scope' object")

    raw_disabled = scope.get("disabledPurposes")
    if not isinstance(raw_disabled, list) or not all(isinstance(x, str) for x in raw_disabled):
        raise ValueError("Preference adapter scope.disabledPurposes must be a list of strings")
    disabled_set = set(raw_disabled)
    missing_disabled = [p for p in REQUIRED_DISABLED_PREF_PURPOSES if p not in disabled_set]
    if missing_disabled:
        raise ValueError(
            "Preference adapter scope.disabledPurposes missing required non-chat purposes: "
            f"{missing_disabled}"
        )

    raw_enabled = scope.get("enabledPurposes", ["chat"])
    if not isinstance(raw_enabled, list) or not all(isinstance(x, str) for x in raw_enabled):
        raise ValueError("Preference adapter scope.enabledPurposes must be a list of strings")
    forbidden_enabled = [p for p in REQUIRED_DISABLED_PREF_PURPOSES if p in raw_enabled]
    if forbidden_enabled:
        raise ValueError(
            "Preference adapter scope.enabledPurposes must not include non-chat purposes: "
            f"{forbidden_enabled}"
        )

    veto = manifest.get("antiSycophancyVeto")
    if not isinstance(veto, dict):
        raise ValueError("Preference adapter manifest missing 'antiSycophancyVeto' object")
    veto_approved = veto.get("approved") is True
    if not veto_approved and not allow_vetoed_for_test:
        veto_status = veto.get("status", "UNAPPROVED")
        raise ValueError(
            f"Preference adapter rejected by antiSycophancyVeto (status={veto_status!r}, "
            "approved is not True). Pass allowVetoedForTest=True only for isolated testing."
        )

    return {
        "adapterId": str(manifest.get("adapterId", "pref_l4")),
        "baseModelSha256": manifest_base_sha,
        "tokenizerSha256": manifest_tok_sha,
        "preferenceRevision": manifest.get("preferenceRevision"),
        "deltaSha256": manifest.get("deltaSha256"),
        "enabledPurposes": list(raw_enabled),
        "disabledPurposes": list(raw_disabled),
        "vetoApproved": veto_approved,
    }


def list_profiles(
    *,
    bitsandbytes_installed_fn: Callable[[], bool] | None = None,
) -> list[dict[str, Any]]:
    """Return JSON-serializable metadata for all registered model profiles."""
    bnb_check = (
        bitsandbytes_installed_fn if bitsandbytes_installed_fn is not None else is_bitsandbytes_installed
    )
    bnb_installed = bool(bnb_check())
    result: list[dict[str, Any]] = []
    for profile in MODEL_PROFILES.values():
        result.append(
            {
                "profileId": profile.profile_id,
                "family": profile.family,
                "minFreeVramMb": int(profile.min_free_vram_mb),
                "targetLayers1idx": list(profile.target_layers_1idx),
                "rank": int(profile.rank),
                "quantization": profile.quantization,
                "adapterMode": profile.adapter_mode,
                "requiresBitsandbytes": bool(profile.requires_bitsandbytes),
                "bitsandbytesInstalled": bnb_installed,
                "defaultModelPath": profile.default_model_path,
                "fallbackModelPath": profile.fallback_model_path,
                "supportsThinking": bool(profile.supports_thinking),
                "notes": profile.notes,
            }
        )
    return result


def validate_profile_requirements(
    profile: ModelProfile | str,
    *,
    bitsandbytes_installed_fn: Callable[[], bool] | None = None,
    ensure_vram_fn: Callable[[int], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Validate optional dependencies and strict physical CUDA VRAM for `profile`.

    Raises:
        RuntimeError: If `profile.requires_bitsandbytes` is True and bitsandbytes is missing.
        GpuRequiredError / InsufficientVramError: If CUDA or required physical VRAM is unavailable.
    """
    resolved = get_model_profile(profile) if isinstance(profile, str) else profile
    bnb_check = (
        bitsandbytes_installed_fn if bitsandbytes_installed_fn is not None else is_bitsandbytes_installed
    )
    vram_check = ensure_vram_fn if ensure_vram_fn is not None else ensure_cuda_vram

    if resolved.requires_bitsandbytes and not bnb_check():
        raise RuntimeError(
            f"Model profile '{resolved.profile_id}' ({resolved.quantization}) requires "
            "'bitsandbytes', which is not installed in the current Python environment. "
            "CPU/host-RAM fallback is strictly forbidden."
        )

    return vram_check(resolved.min_free_vram_mb)


def validate_adapter_matches_profile(
    state_dict: dict[str, torch.Tensor],
    profile: ModelProfile | str,
    *,
    hidden_size: int | None = None,
    max_ortho_err_limit: float = MAX_ORTHO_ERR,
) -> float:
    """Validate that a LoReFT adapter state dict strictly matches `profile`.

    Checks:
      1. Exact tensor key set `L{l}.{R,U,b}` for `l in profile.target_layers_1idx`.
      2. Exact rank `R.shape[0] == profile.rank` (and matching `U`/`b` shapes, plus
         optional `hidden_size` match).
      3. Orthogonality `max(|R @ R.T - I|) < 1e-5` (float32).

    Raises:
        ValueError: On any key mismatch, shape mismatch, or orthogonality failure.

    Returns:
        Maximum orthogonality error across all target layers.
    """
    resolved = get_model_profile(profile) if isinstance(profile, str) else profile
    if not resolved.target_layers_1idx or resolved.rank <= 0:
        raise ValueError(
            f"LoReFT adapters are not supported for profile '{resolved.profile_id}' "
            f"(adapter_mode={resolved.adapter_mode!r})"
        )

    expected_keys = {
        f"L{l1}.{suffix}"
        for l1 in resolved.target_layers_1idx
        for suffix in ("R", "U", "b")
    }
    actual_keys = set(state_dict.keys())
    if actual_keys != expected_keys:
        missing = sorted(expected_keys - actual_keys)
        extra = sorted(actual_keys - expected_keys)
        raise ValueError(
            f"Adapter key mismatch for profile '{resolved.profile_id}' "
            f"(expected layers {resolved.target_layers_1idx}): "
            f"missing={missing}, extra={extra}"
        )

    eye = torch.eye(resolved.rank, dtype=torch.float32)
    max_ortho_err = 0.0

    for l1 in resolved.target_layers_1idx:
        R = state_dict[f"L{l1}.R"].detach().to(device="cpu", dtype=torch.float32)
        U = state_dict[f"L{l1}.U"].detach().to(device="cpu", dtype=torch.float32)
        b = state_dict[f"L{l1}.b"].detach().to(device="cpu", dtype=torch.float32)

        if R.ndim != 2 or R.shape[0] != resolved.rank:
            raise ValueError(
                f"Adapter shape mismatch for profile '{resolved.profile_id}': "
                f"L{l1}.R has shape {tuple(R.shape)}, expected rank {resolved.rank}"
            )
        if hidden_size is not None and R.shape[1] != int(hidden_size):
            raise ValueError(
                f"Adapter hidden_size mismatch for profile '{resolved.profile_id}': "
                f"L{l1}.R has shape {tuple(R.shape)}, expected hidden_size {int(hidden_size)}"
            )
        if U.shape != R.shape:
            raise ValueError(
                f"Adapter shape mismatch for profile '{resolved.profile_id}': "
                f"L{l1}.U has shape {tuple(U.shape)}, expected {tuple(R.shape)}"
            )
        if b.shape != (resolved.rank,):
            raise ValueError(
                f"Adapter shape mismatch for profile '{resolved.profile_id}': "
                f"L{l1}.b has shape {tuple(b.shape)}, expected {(resolved.rank,)}"
            )

        if not (torch.isfinite(R).all() and torch.isfinite(U).all() and torch.isfinite(b).all()):
            raise ValueError(f"Adapter contains non-finite values at layer L{l1}")

        ortho_err = float((R @ R.t() - eye).abs().max().item())
        if not (ortho_err < max_ortho_err_limit):
            raise ValueError(
                f"Orthogonality check failed for profile '{resolved.profile_id}' layer L{l1}.R: "
                f"{ortho_err:.3e} >= {max_ortho_err_limit:.1e}"
            )
        max_ortho_err = max(max_ortho_err, ortho_err)

    return max_ortho_err
