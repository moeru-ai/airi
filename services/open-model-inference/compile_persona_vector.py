#!/usr/bin/env python3
"""
Layer 3 Portable Persona Compiler (model-agnostic).

Compiles an orthogonalized persona control vector (v_persona orthogonalized against
v_fact via per-layer float64 Gram-Schmidt) for any white-box HuggingFace CausalLM
and exports it in llama.cpp's GGUF controlvector format (strictly 1-indexed
direction.1 .. direction.{num_hidden_layers - 1}).

Each layer vector is normalized to L2 norm = --target-norm (default 1.0), while
empirical per-layer diff norms and K-normalized gentle scaling metadata are written
to --out-meta so inference runtimes can apply safe, calibrated doses consistently
across architectures and sizes.
"""

from __future__ import annotations

import argparse
import gc
import json
import os
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np

DEFAULT_CORPUS_DIR = Path(__file__).resolve().parent / "persona_corpus"


def _import_gguf() -> Any:
    """Resolve gguf from installed packages, AIRI_LLAMA_GGUF_PY, or repo-adjacent tools."""
    try:
        import gguf  # type: ignore[import-not-found]

        return gguf
    except ImportError:
        pass

    candidates: list[Path] = []
    env_gguf = os.environ.get("AIRI_LLAMA_GGUF_PY", "").strip()
    if env_gguf:
        candidates.append(Path(env_gguf))

    for parent in Path(__file__).resolve().parents:
        candidates.append(parent / "tools" / "llama.cpp" / "convert-repo" / "gguf-py")
        candidates.append(parent / "llama.cpp" / "gguf-py")

    for cand in candidates:
        if (cand / "gguf" / "__init__.py").is_file():
            sys.path.insert(0, str(cand))
            import gguf  # type: ignore[import-not-found]

            return gguf

    raise ImportError(
        "gguf Python package not found. Install gguf or set AIRI_LLAMA_GGUF_PY to llama.cpp/gguf-py."
    )


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Compile an orthogonalized AIRI persona control vector into llama.cpp GGUF format."
    )
    parser.add_argument("--model-dir", required=True, help="Path to HuggingFace model directory.")
    parser.add_argument(
        "--model-id",
        required=True,
        help="Short identifier for this model (e.g. qwen25_3b, smollm2_17b).",
    )
    parser.add_argument(
        "--model-hint",
        required=True,
        help="GGUF architecture hint written to controlvector.model_hint (e.g. qwen2, llama, qwen3).",
    )
    parser.add_argument(
        "--persona-pairs",
        default=str(DEFAULT_CORPUS_DIR / "persona_pairs.json"),
        help="Path to persona_pairs.json (defaults to bundled portable corpus).",
    )
    parser.add_argument(
        "--fact-pairs",
        default=str(DEFAULT_CORPUS_DIR / "fact_pairs.json"),
        help="Path to fact_pairs.json (defaults to bundled portable corpus).",
    )
    parser.add_argument("--out-gguf", required=True, help="Output .gguf control vector path.")
    parser.add_argument("--out-meta", required=True, help="Output .json metadata/statistics path.")
    parser.add_argument(
        "--device",
        default="cuda",
        choices=["cuda", "cpu"],
        help="Device for hidden-state extraction (default: cuda).",
    )
    parser.add_argument(
        "--target-norm",
        type=float,
        default=1.0,
        help="Target L2 norm of each exported layer vector in GGUF (default: 1.0).",
    )
    parser.add_argument(
        "--gentle-gamma",
        type=float,
        default=0.8,
        help="Per-layer normalized gentle dose multiplier for recommended_scale (default: 0.8).",
    )
    return parser.parse_args(argv)


def longest_common_prefix(a: list[int], b: list[int]) -> int:
    n = min(len(a), len(b))
    i = 0
    while i < n and a[i] == b[i]:
        i += 1
    return i


def format_and_tokenize_assistant_span(
    tokenizer: Any,
    user_text: str,
    assistant_text: str,
) -> tuple[list[int], int, int]:
    """
    Tokenize a single-turn (user, assistant) conversation and return
    (input_ids, assistant_start_idx, assistant_end_idx) covering strictly
    the assistant response tokens.
    """
    has_template = bool(getattr(tokenizer, "chat_template", None))
    if has_template:
        try:
            msgs_prefix = [{"role": "user", "content": user_text}]
            msgs_empty = [
                {"role": "user", "content": user_text},
                {"role": "assistant", "content": ""},
            ]
            msgs_full = [
                {"role": "user", "content": user_text},
                {"role": "assistant", "content": assistant_text},
            ]
            prefix_txt = tokenizer.apply_chat_template(
                msgs_prefix, tokenize=False, add_generation_prompt=True
            )
            empty_txt = tokenizer.apply_chat_template(
                msgs_empty, tokenize=False, add_generation_prompt=False
            )
            full_txt = tokenizer.apply_chat_template(
                msgs_full, tokenize=False, add_generation_prompt=False
            )

            p_ids = tokenizer(prefix_txt, add_special_tokens=False)["input_ids"]
            e_ids = tokenizer(empty_txt, add_special_tokens=False)["input_ids"]
            f_ids = tokenizer(full_txt, add_special_tokens=False)["input_ids"]

            lcp_ef = longest_common_prefix(e_ids, f_ids)
            suf_len = len(e_ids) - lcp_ef
            if suf_len >= 0 and (suf_len == 0 or f_ids[len(f_ids) - suf_len :] == e_ids[lcp_ef:]):
                start = lcp_ef
                end = len(f_ids) - suf_len
                if end > start:
                    return f_ids, start, end

            start = longest_common_prefix(p_ids, f_ids)
            end = len(f_ids)
            eos_id = getattr(tokenizer, "eos_token_id", None)
            if eos_id is not None and end - 1 > start and f_ids[end - 1] == eos_id:
                end -= 1
            if end <= start:
                start = max(0, len(f_ids) - 1)
                end = len(f_ids)
            return f_ids, start, end
        except Exception:
            pass

    prefix_txt = f"User: {user_text}\nAssistant:"
    full_txt = f"User: {user_text}\nAssistant: {assistant_text}"
    p_ids = tokenizer(prefix_txt, add_special_tokens=True)["input_ids"]
    f_ids = tokenizer(full_txt, add_special_tokens=True)["input_ids"]
    start = longest_common_prefix(p_ids, f_ids)
    end = len(f_ids)
    eos_id = getattr(tokenizer, "eos_token_id", None)
    if eos_id is not None and end - 1 > start and f_ids[end - 1] == eos_id:
        end -= 1
    if end <= start:
        start = max(0, len(f_ids) - 1)
        end = len(f_ids)
    return f_ids, start, end


def get_model_dimensions(config: Any) -> tuple[int, int]:
    """Dynamically discover (num_hidden_layers, hidden_size) from HF model config."""
    text_cfg = getattr(config, "text_config", config)
    num_layers = getattr(text_cfg, "num_hidden_layers", None)
    if num_layers is None:
        num_layers = getattr(text_cfg, "n_layer", None)
    hidden_size = getattr(text_cfg, "hidden_size", None)
    if hidden_size is None:
        hidden_size = getattr(text_cfg, "n_embd", None)
    if num_layers is None or hidden_size is None:
        raise ValueError(
            f"Could not determine num_hidden_layers / hidden_size from config: {type(config).__name__}"
        )
    return int(num_layers), int(hidden_size)


def compute_recommended_scaling(
    num_hidden_layers: int,
    mean_diff_norms: dict[int, float],
    gentle_gamma: float = 0.8,
) -> dict[str, Any]:
    """Compute layer-count-normalized gentle scaling metadata."""
    rec_start = max(1, int(0.35 * num_hidden_layers))
    rec_end = min(num_hidden_layers - 1, max(rec_start, int(0.85 * num_hidden_layers)))
    layer_count_k = rec_end - rec_start + 1
    range_norms = [float(mean_diff_norms[l]) for l in range(rec_start, rec_end + 1) if l in mean_diff_norms]
    if not range_norms:
        range_norms = [float(v) for v in mean_diff_norms.values()]
    median_diff_norm = float(np.median(range_norms)) if range_norms else 0.0
    base_per_layer = median_diff_norm / max(1, layer_count_k)
    recommended_scale = round(float(gentle_gamma) * base_per_layer, 4)
    return {
        "recommended_layer_range": [rec_start, rec_end],
        "steered_layer_count_k": layer_count_k,
        "median_diff_norm": median_diff_norm,
        "base_per_layer": base_per_layer,
        "gentle_gamma": float(gentle_gamma),
        "recommended_scale": recommended_scale,
    }


def extract_assistant_layer_means(
    model: Any,
    tokenizer: Any,
    user_text: str,
    assistant_text: str,
    device: Any,
    num_hidden_layers: int,
) -> tuple[dict[int, np.ndarray], int]:
    """Extract mean hidden states over assistant response tokens for layers 1..L-1."""
    import torch

    input_ids_list, start, end = format_and_tokenize_assistant_span(
        tokenizer, user_text, assistant_text
    )
    input_ids = torch.tensor([input_ids_list], dtype=torch.long, device=device)

    with torch.no_grad():
        outputs = model(
            input_ids=input_ids,
            output_hidden_states=True,
            use_cache=False,
        )

    hidden_states = outputs.hidden_states
    if hidden_states is None or len(hidden_states) < num_hidden_layers:
        raise RuntimeError(
            f"Unexpected hidden_states length {0 if hidden_states is None else len(hidden_states)} "
            f"for model with {num_hidden_layers} layers."
        )

    layer_means: dict[int, np.ndarray] = {}
    for layer_idx in range(1, num_hidden_layers):
        span_h = hidden_states[layer_idx][0, start:end, :].to(torch.float32)
        mean_h = span_h.mean(dim=0).detach().cpu().numpy().astype(np.float64)
        layer_means[layer_idx] = mean_h

    del outputs, hidden_states, input_ids
    return layer_means, (end - start)


def collect_pair_vectors(
    model: Any,
    tokenizer: Any,
    pairs: list[dict[str, Any]],
    mode: str,
    device: Any,
    num_hidden_layers: int,
    hidden_size: int,
) -> dict[str, Any]:
    """Compute mean difference vector and empirical norm statistics across pairs."""
    if not pairs:
        raise ValueError(f"Empty pair dataset for mode={mode}")

    diff_sum = {l: np.zeros(hidden_size, dtype=np.float64) for l in range(1, num_hidden_layers)}
    diff_norms: dict[int, list[float]] = {l: [] for l in range(1, num_hidden_layers)}
    hidden_norms: dict[int, list[float]] = {l: [] for l in range(1, num_hidden_layers)}
    token_counts: list[tuple[int, int]] = []

    for idx, item in enumerate(pairs):
        if mode == "persona":
            context = item.get("context") or item.get("prompt") or ""
            user_text = f"[Scenario] {context}\nReply to the user in a natural way."
        elif mode == "fact":
            user_text = item.get("prompt") or item.get("context") or ""
        else:
            raise ValueError(f"Unknown mode: {mode}")

        pos_text = str(item["positive"])
        neg_text = str(item["negative"])

        h_pos, pos_toks = extract_assistant_layer_means(
            model, tokenizer, user_text, pos_text, device, num_hidden_layers
        )
        h_neg, neg_toks = extract_assistant_layer_means(
            model, tokenizer, user_text, neg_text, device, num_hidden_layers
        )
        token_counts.append((pos_toks, neg_toks))

        for l in range(1, num_hidden_layers):
            d = h_pos[l] - h_neg[l]
            diff_sum[l] += d
            diff_norms[l].append(float(np.linalg.norm(d)))
            hidden_norms[l].append(
                0.5 * (float(np.linalg.norm(h_pos[l])) + float(np.linalg.norm(h_neg[l])))
            )

        if (idx + 1) % 8 == 0 or (idx + 1) == len(pairs):
            print(
                f"[{mode}] processed {idx + 1}/{len(pairs)} pairs "
                f"(last span tokens pos={pos_toks}, neg={neg_toks})",
                flush=True,
            )

    n = float(len(pairs))
    return {
        "mean_vec": {l: diff_sum[l] / n for l in range(1, num_hidden_layers)},
        "mean_diff_norm": {l: float(np.mean(diff_norms[l])) for l in range(1, num_hidden_layers)},
        "mean_hidden_norm": {l: float(np.mean(hidden_norms[l])) for l in range(1, num_hidden_layers)},
        "mean_pos_tokens": float(np.mean([p for p, _ in token_counts])),
        "mean_neg_tokens": float(np.mean([g for _, g in token_counts])),
    }


def gram_schmidt_orthogonalize(
    v_persona: dict[int, np.ndarray],
    v_fact: dict[int, np.ndarray],
    target_norm: float,
    eps: float = 1e-12,
) -> tuple[dict[int, np.ndarray], dict[int, dict[str, float]]]:
    """Per-layer float64 Gram-Schmidt orthogonalization against the fact/honesty direction."""
    v_out: dict[int, np.ndarray] = {}
    stats: dict[int, dict[str, float]] = {}

    for l in sorted(v_persona.keys()):
        vp = v_persona[l].astype(np.float64)
        vf = v_fact[l].astype(np.float64)

        vp_norm = float(np.linalg.norm(vp))
        vf_norm = float(np.linalg.norm(vf))
        vf_dot_vf = float(np.dot(vf, vf))
        vp_dot_vf = float(np.dot(vp, vf))

        cos_before = vp_dot_vf / (vp_norm * vf_norm + eps)
        if vf_dot_vf > eps:
            proj_coeff = vp_dot_vf / vf_dot_vf
            v_ortho_raw = vp - proj_coeff * vf
        else:
            proj_coeff = 0.0
            v_ortho_raw = vp.copy()

        ortho_raw_norm = float(np.linalg.norm(v_ortho_raw))
        cos_after = float(np.dot(v_ortho_raw, vf)) / (ortho_raw_norm * vf_norm + eps)

        if ortho_raw_norm > 1e-9 and vf_norm > 1e-9 and abs(cos_after) >= 1e-5:
            raise RuntimeError(
                f"Orthogonalization failed at layer {l}: |cos_after|={abs(cos_after):.3e} >= 1e-5"
            )

        if ortho_raw_norm > eps:
            v_normed_f64 = (v_ortho_raw / ortho_raw_norm) * float(target_norm)
        else:
            v_normed_f64 = np.zeros_like(v_ortho_raw)

        v_normed_f32 = v_normed_f64.astype(np.float32)
        if not np.all(np.isfinite(v_normed_f32)):
            raise RuntimeError(f"Non-finite values in orthogonalized vector at layer {l}")

        vf_f32 = vf.astype(np.float32)
        out_norm_f32 = float(np.linalg.norm(v_normed_f32.astype(np.float64)))
        cos_after_f32 = float(
            np.dot(v_normed_f32.astype(np.float64), vf_f32.astype(np.float64))
        ) / (out_norm_f32 * float(np.linalg.norm(vf_f32.astype(np.float64))) + eps)

        if out_norm_f32 > 1e-9 and vf_norm > 1e-9 and abs(cos_after_f32) >= 1e-5:
            v_clean = v_normed_f32.astype(np.float64)
            v_clean = v_clean - (float(np.dot(v_clean, vf)) / (vf_dot_vf + eps)) * vf
            v_clean_norm = float(np.linalg.norm(v_clean))
            if v_clean_norm > eps:
                v_normed_f32 = ((v_clean / v_clean_norm) * float(target_norm)).astype(np.float32)
                out_norm_f32 = float(np.linalg.norm(v_normed_f32.astype(np.float64)))
                cos_after_f32 = float(
                    np.dot(v_normed_f32.astype(np.float64), vf_f32.astype(np.float64))
                ) / (out_norm_f32 * float(np.linalg.norm(vf_f32.astype(np.float64))) + eps)

        v_out[l] = v_normed_f32
        stats[l] = {
            "cos_before": float(cos_before),
            "cos_after": float(cos_after),
            "cos_after_f32": float(cos_after_f32),
            "proj_coeff": float(proj_coeff),
            "v_persona_norm": float(vp_norm),
            "v_fact_norm": float(vf_norm),
            "v_ortho_raw_norm": float(ortho_raw_norm),
            "output_norm": float(out_norm_f32),
        }

    return v_out, stats


def write_and_verify_control_vector_gguf(
    out_gguf: Path,
    model_hint: str,
    num_hidden_layers: int,
    hidden_size: int,
    vectors: dict[int, np.ndarray],
) -> dict[str, Any]:
    """
    Write llama.cpp-compatible GGUF control vector and read it back via GGUFReader:
      - general.architecture == "controlvector"
      - controlvector.model_hint == model_hint
      - controlvector.layer_count == num_hidden_layers
      - tensors strictly 1-indexed: direction.1 .. direction.{num_hidden_layers - 1}
    """
    gguf = _import_gguf()
    out_gguf.parent.mkdir(parents=True, exist_ok=True)
    writer = gguf.GGUFWriter(str(out_gguf), "controlvector")
    writer.add_string("controlvector.model_hint", model_hint)
    writer.add_uint32("controlvector.layer_count", int(num_hidden_layers))

    expected_names: list[str] = []
    for layer_idx in range(1, num_hidden_layers):
        vec = vectors[layer_idx].astype(np.float32)
        if vec.shape != (hidden_size,):
            raise ValueError(
                f"Vector shape mismatch at layer {layer_idx}: {vec.shape} vs ({hidden_size},)"
            )
        t_name = f"direction.{layer_idx}"
        writer.add_tensor(t_name, vec)
        expected_names.append(t_name)

    writer.write_header_to_file()
    writer.write_kv_data_to_file()
    writer.write_tensors_to_file()
    writer.close()

    reader = gguf.GGUFReader(str(out_gguf))
    tensor_names = [t.name for t in reader.tensors]
    if "direction.0" in tensor_names:
        raise RuntimeError("Invalid GGUF: direction.0 must never be written!")
    if tensor_names != expected_names:
        raise RuntimeError(
            f"GGUF tensor names mismatch: got {len(tensor_names)} tensors "
            f"({tensor_names[:3]}..{tensor_names[-2:]}), expected {len(expected_names)}"
        )
    for t in reader.tensors:
        arr = np.asarray(t.data, dtype=np.float32)
        if arr.shape != (hidden_size,) or not np.all(np.isfinite(arr)):
            raise RuntimeError(f"Invalid tensor {t.name}: shape={arr.shape}")

    del reader
    gc.collect()

    return {
        "gguf_path": str(out_gguf),
        "file_size_bytes": out_gguf.stat().st_size,
        "tensor_count": len(tensor_names),
        "first_tensor": tensor_names[0] if tensor_names else None,
        "last_tensor": tensor_names[-1] if tensor_names else None,
        "verified_gguf_reader": True,
    }


def load_json_list(path: Path) -> list[dict[str, Any]]:
    with path.open("r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, list):
        raise ValueError(f"Expected JSON list in {path}, got {type(data).__name__}")
    return data


def main(argv: list[str] | None = None) -> int:
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer

    args = parse_args(argv)
    t0 = time.perf_counter()

    persona_pairs = load_json_list(Path(args.persona_pairs))
    fact_pairs = load_json_list(Path(args.fact_pairs))

    req_device = args.device
    if req_device == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("CUDA requested but torch.cuda.is_available() is False.")
    device = torch.device(req_device)
    dtype = torch.bfloat16 if device.type == "cuda" else torch.float32

    if device.type == "cuda":
        torch.cuda.empty_cache()
        torch.cuda.reset_peak_memory_stats()

    print(f"[compile] model_id={args.model_id} model_dir={args.model_dir} device={device} dtype={dtype}", flush=True)
    tokenizer = AutoTokenizer.from_pretrained(args.model_dir, trust_remote_code=False)
    model = AutoModelForCausalLM.from_pretrained(
        args.model_dir,
        dtype=dtype,
        trust_remote_code=False,
    ).to(device)
    model.eval()

    num_hidden_layers, hidden_size = get_model_dimensions(model.config)
    print(f"[compile] discovered num_hidden_layers={num_hidden_layers}, hidden_size={hidden_size}", flush=True)

    persona_stats = collect_pair_vectors(
        model, tokenizer, persona_pairs, "persona", device, num_hidden_layers, hidden_size
    )
    fact_stats = collect_pair_vectors(
        model, tokenizer, fact_pairs, "fact", device, num_hidden_layers, hidden_size
    )

    v_ortho, ortho_stats = gram_schmidt_orthogonalize(
        persona_stats["mean_vec"],
        fact_stats["mean_vec"],
        target_norm=args.target_norm,
    )

    out_gguf = Path(args.out_gguf)
    gguf_info = write_and_verify_control_vector_gguf(
        out_gguf=out_gguf,
        model_hint=args.model_hint,
        num_hidden_layers=num_hidden_layers,
        hidden_size=hidden_size,
        vectors=v_ortho,
    )

    scaling = compute_recommended_scaling(
        num_hidden_layers=num_hidden_layers,
        mean_diff_norms=persona_stats["mean_diff_norm"],
        gentle_gamma=args.gentle_gamma,
    )

    peak_vram_mb = (
        round(torch.cuda.max_memory_allocated() / (1024.0 * 1024.0), 2)
        if device.type == "cuda"
        else 0.0
    )
    compile_seconds = round(time.perf_counter() - t0, 3)

    per_layer: dict[str, Any] = {}
    for l in range(1, num_hidden_layers):
        per_layer[str(l)] = {
            **ortho_stats[l],
            "mean_diff_norm": persona_stats["mean_diff_norm"][l],
            "mean_hidden_norm": persona_stats["mean_hidden_norm"][l],
            "fact_mean_diff_norm": fact_stats["mean_diff_norm"][l],
        }

    meta = {
        "schema_version": "1.1",
        "model_id": args.model_id,
        "model_hint": args.model_hint,
        "num_hidden_layers": num_hidden_layers,
        "hidden_size": hidden_size,
        "device": str(device),
        "dtype": str(dtype),
        "target_norm": float(args.target_norm),
        "persona_pair_count": len(persona_pairs),
        "fact_pair_count": len(fact_pairs),
        "compile_seconds": compile_seconds,
        "peak_vram_mb": peak_vram_mb,
        **scaling,
        "max_abs_cos_before": float(max(abs(ortho_stats[l]["cos_before"]) for l in range(1, num_hidden_layers))),
        "max_abs_cos_after": float(max(abs(ortho_stats[l]["cos_after"]) for l in range(1, num_hidden_layers))),
        "max_abs_cos_after_f32": float(max(abs(ortho_stats[l]["cos_after_f32"]) for l in range(1, num_hidden_layers))),
        "gguf": gguf_info,
        "per_layer": per_layer,
    }

    out_meta = Path(args.out_meta)
    out_meta.parent.mkdir(parents=True, exist_ok=True)
    with out_meta.open("w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)

    print(
        f"[compile] DONE {args.model_id} in {compile_seconds:.2f}s | peak_vram={peak_vram_mb:.1f} MB | "
        f"layers={scaling['recommended_layer_range']} (K={scaling['steered_layer_count_k']}) | "
        f"recommended_scale={scaling['recommended_scale']} | "
        f"max|cos_before|={meta['max_abs_cos_before']:.4f} -> max|cos_after_f32|={meta['max_abs_cos_after_f32']:.2e}",
        flush=True,
    )

    del model, tokenizer
    gc.collect()
    if device.type == "cuda":
        torch.cuda.empty_cache()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
