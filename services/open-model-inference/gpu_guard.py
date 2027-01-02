"""Strict GPU-only and physical VRAM enforcement helpers.

This module intentionally forbids any CPU or host-RAM fallback (`device_map="auto"`).
"""

from __future__ import annotations

import subprocess
from typing import Any, Callable, Literal

import torch

if not __debug__:
    raise RuntimeError("GPU runtime assertions must remain active; do not run Python with -O")

BYTES_PER_MIB = 1024 * 1024
ExecutionMode = Literal["strict-gpu", "consumer-auto"]
DEFAULT_WDDM_RESERVE_MB = 1536


class GpuRequiredError(RuntimeError):
    """Raised when CUDA is unavailable or a tensor/module is not on CUDA."""


class InsufficientVramError(RuntimeError):
    """Raised when physical free CUDA VRAM is below the required threshold."""

    def __init__(
        self,
        free_mb: float,
        required_mb: int,
        message: str | None = None,
    ) -> None:
        self.free_mb = round(float(free_mb), 2)
        self.required_mb = int(required_mb)
        detail = message or (
            f"Insufficient physical CUDA VRAM: free {self.free_mb:.2f} MiB < "
            f"required {self.required_mb} MiB (CPU/host-RAM fallback is forbidden)"
        )
        super().__init__(detail)


def _to_mib(num_bytes: int) -> float:
    return round(float(num_bytes) / BYTES_PER_MIB, 2)


def _query_nvidia_smi_free_mb(device_index: int = 0) -> float | None:
    """Query GPU-wide free physical VRAM (MiB) via nvidia-smi to avoid WDDM per-process quota masking."""
    try:
        proc = subprocess.run(
            [
                "nvidia-smi",
                f"--id={int(device_index)}",
                "--query-gpu=memory.free",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
        if proc.returncode != 0:
            return None
        first_line = proc.stdout.strip().splitlines()[0].strip()
        return float(first_line)
    except Exception:
        return None


def ensure_cuda_vram(
    required_free_mb: int = 6800,
    device_index: int = 0,
    *,
    cuda_available_fn: Callable[[], bool] | None = None,
    mem_get_info_fn: Callable[[int], tuple[int, int]] | None = None,
    smi_free_mb_fn: Callable[[int], float | None] | None = None,
) -> dict[str, object]:
    """Verify CUDA availability and physical free VRAM headroom.

    Raises:
        GpuRequiredError: If CUDA is not available.
        InsufficientVramError: If physical free VRAM is less than `required_free_mb`.
    """
    is_available = cuda_available_fn if cuda_available_fn is not None else torch.cuda.is_available
    if not is_available():
        raise GpuRequiredError(
            "CUDA GPU is required for open-model inference; CPU / host-RAM fallback is forbidden."
        )

    get_mem_info = mem_get_info_fn if mem_get_info_fn is not None else torch.cuda.mem_get_info
    free_bytes, total_bytes = get_mem_info(device_index)
    free_mb = float(free_bytes) / BYTES_PER_MIB
    total_mb = float(total_bytes) / BYTES_PER_MIB

    smi_free_mb: float | None = None
    if smi_free_mb_fn is not None:
        smi_free_mb = smi_free_mb_fn(device_index)
    elif mem_get_info_fn is None:
        smi_free_mb = _query_nvidia_smi_free_mb(device_index)

    effective_free_mb = min(free_mb, float(smi_free_mb)) if smi_free_mb is not None else free_mb

    if effective_free_mb < float(required_free_mb):
        raise InsufficientVramError(free_mb=effective_free_mb, required_mb=required_free_mb)

    return {
        "cudaAvailable": True,
        "deviceIndex": int(device_index),
        "vramFreeMb": round(effective_free_mb, 2),
        "vramCudaFreeMb": round(free_mb, 2),
        "vramSmiFreeMb": round(float(smi_free_mb), 2) if smi_free_mb is not None else None,
        "vramTotalMb": round(total_mb, 2),
        "requiredFreeMb": int(required_free_mb),
    }


def detect_hardware_tier(
    device_index: int = 0,
    *,
    cuda_available_fn: Callable[[], bool] | None = None,
    mem_get_info_fn: Callable[[int], tuple[int, int]] | None = None,
    smi_free_mb_fn: Callable[[int], float | None] | None = None,
) -> dict[str, Any]:
    """Classify local GPU VRAM into consumer inference tiers without modifying weights."""
    is_available = cuda_available_fn if cuda_available_fn is not None else torch.cuda.is_available
    if not is_available():
        return {
            "tier": "cpu",
            "cudaAvailable": False,
            "vramTotalMb": 0.0,
            "vramFreeMb": 0.0,
            "wddmReserveMb": DEFAULT_WDDM_RESERVE_MB,
            "recommendedBackend": "llama-gguf",
            "recommendedGpuLayers": 0,
            "recommendedCtxSize": 2048,
            "recommendedKvCache": "q4_0",
            "idleSleepMinutes": 0,
        }

    get_mem_info = mem_get_info_fn if mem_get_info_fn is not None else torch.cuda.mem_get_info
    free_bytes, total_bytes = get_mem_info(device_index)
    cuda_free_mb = float(free_bytes) / BYTES_PER_MIB
    total_mb = float(total_bytes) / BYTES_PER_MIB

    smi_free_mb: float | None = None
    if smi_free_mb_fn is not None:
        smi_free_mb = smi_free_mb_fn(device_index)
    elif mem_get_info_fn is None:
        smi_free_mb = _query_nvidia_smi_free_mb(device_index)

    free_mb = min(cuda_free_mb, float(smi_free_mb)) if smi_free_mb is not None else cuda_free_mb

    if total_mb >= 11500 and free_mb >= 6500:
        tier = "high"
        gpu_layers = 99
        ctx_size = 8192
        kv_cache = "q8_0"
        idle_sleep_minutes = 5
    elif total_mb >= 5800 and free_mb >= 3200:
        tier = "mid"
        gpu_layers = 99
        ctx_size = 4096
        kv_cache = "q8_0"
        idle_sleep_minutes = 3
    elif total_mb >= 3600 and free_mb >= 1800:
        tier = "low"
        gpu_layers = 24
        ctx_size = 2048
        kv_cache = "q4_0"
        idle_sleep_minutes = 2
    else:
        tier = "cpu"
        gpu_layers = 0
        ctx_size = 2048
        kv_cache = "q4_0"
        idle_sleep_minutes = 2

    return {
        "tier": tier,
        "cudaAvailable": True,
        "vramTotalMb": round(total_mb, 2),
        "vramFreeMb": round(free_mb, 2),
        "wddmReserveMb": DEFAULT_WDDM_RESERVE_MB,
        "recommendedBackend": "llama-gguf",
        "recommendedGpuLayers": gpu_layers,
        "recommendedCtxSize": ctx_size,
        "recommendedKvCache": kv_cache,
        "idleSleepMinutes": idle_sleep_minutes,
    }


def assert_model_on_cuda(model: torch.nn.Module, device_index: int = 0) -> dict[str, object]:
    """Assert that every parameter and buffer of `model` resides strictly on CUDA."""
    if not torch.cuda.is_available():
        raise GpuRequiredError(
            "CUDA GPU is required for assert_model_on_cuda; CPU / host-RAM fallback is forbidden."
        )

    params = list(model.parameters())
    buffers = list(model.buffers())

    assert all(p.device.type == "cuda" for p in params), "All model parameters must reside on CUDA"
    assert all(b.device.type == "cuda" for b in buffers), "All model buffers must reside on CUDA"

    if not all(p.device.type == "cuda" for p in params):
        raise GpuRequiredError("Model has non-CUDA parameters")
    if not all(b.device.type == "cuda" for b in buffers):
        raise GpuRequiredError("Model has non-CUDA buffers")

    free_bytes, total_bytes = torch.cuda.mem_get_info(device_index)
    allocated_bytes = torch.cuda.memory_allocated(device_index)

    return {
        "allParamsOnCuda": True,
        "vramAllocatedMb": _to_mib(allocated_bytes),
        "vramFreeMb": _to_mib(free_bytes),
        "vramTotalMb": _to_mib(total_bytes),
    }
