"""GPU-only BF16 Qwen2.5-3B-Instruct runtime with on-demand A5 LoReFT hooks.

All model weights and adapters reside strictly on CUDA; CPU or host-RAM
offloading is never permitted.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
import uuid
import weakref
from contextlib import ExitStack, contextmanager
from pathlib import Path
from typing import Any, Iterator

os.environ.update(
    HF_HUB_OFFLINE="1",
    TRANSFORMERS_OFFLINE="1",
    HF_HUB_DISABLE_TELEMETRY="1",
)

import torch
import transformers
from safetensors.torch import load_file
from transformers import AutoModelForCausalLM, AutoTokenizer, StoppingCriteria, StoppingCriteriaList, TextIteratorStreamer

from continual_lora import ContinualLoRAAdapter, resolve_continual_layers_0idx, resolve_layer_proj_pairs
from gpu_guard import assert_model_on_cuda, ensure_cuda_vram
from model_profiles import (
    DEFAULT_MODEL_PROFILE_ID,
    ModelProfile,
    get_model_profile,
    is_bitsandbytes_installed,
    validate_adapter_matches_profile,
    validate_profile_requirements,
)
from pref_adapter import PrefLoRAAdapter, hash_model_and_tokenizer

if not __debug__:
    raise RuntimeError("GPU runtime assertions must remain active; do not run Python with -O")

TARGET_LAYERS_1IDX = [24, 26, 28, 30, 32, 34]
RANK = 8
L4_EOS_TOKEN_IDS = [151645, 151643]
VALID_ADAPTER_MODES = ("none", "loreft", "lora_pref_only")
CHAT_SYSTEM = "You are a helpful assistant."
COMPACT_SYSTEM = (
    "You summarize working context concisely and faithfully, preserving exact "
    "identifiers, versions, targets, and verification outcomes without inventing facts."
)
DEFAULT_MIN_FREE_VRAM_MB = 6800
MIN_REQUEST_FREE_VRAM_MB = 256
ENV_MAX_PROMPT_TOKENS = "AIRI_OPEN_LOCAL_MAX_PROMPT_TOKENS"
DEFAULT_MAX_PROMPT_TOKENS = 4096
PROMPT_HEAD_KEEP_TOKENS = 256


def _resolve_max_prompt_tokens(override: int | None = None) -> int:
    if override is not None:
        return max(16, int(override))
    raw = os.environ.get(ENV_MAX_PROMPT_TOKENS, "").strip()
    if raw:
        try:
            val = int(raw)
            if val >= 16:
                return val
        except ValueError:
            pass
    return DEFAULT_MAX_PROMPT_TOKENS


def truncate_prompt_inputs(
    inputs: dict[str, torch.Tensor],
    max_prompt_tokens: int,
    *,
    head_keep_tokens: int = PROMPT_HEAD_KEEP_TOKENS,
) -> tuple[dict[str, torch.Tensor], bool, int]:
    """Truncate tokenized prompt to `max_prompt_tokens`, keeping head + tail.

    Preserves initial system framing (`head_keep_tokens`) and the exact latest
    conversation turns + generation prompt tail so 12 GB GPUs never OOM on
    oversized system/tool payloads.
    """
    input_ids = inputs["input_ids"]
    orig_len = int(input_ids.shape[1])
    limit = int(max_prompt_tokens)
    if limit <= 0 or orig_len <= limit:
        return inputs, False, orig_len

    head_keep = max(0, min(int(head_keep_tokens), limit // 4))
    tail_keep = limit - head_keep
    sliced: dict[str, torch.Tensor] = {}
    for key, tensor in inputs.items():
        if isinstance(tensor, torch.Tensor) and tensor.ndim == 2 and int(tensor.shape[1]) == orig_len:
            if head_keep > 0:
                sliced[key] = torch.cat([tensor[:, :head_keep], tensor[:, -tail_keep:]], dim=1)
            else:
                sliced[key] = tensor[:, -tail_keep:]
        else:
            sliced[key] = tensor
    sys.stderr.write(
        f"[open-model-inference] WARN: truncating prompt from {orig_len} to {limit} tokens "
        f"(head={head_keep}, tail={tail_keep})\n"
    )
    sys.stderr.flush()
    return sliced, True, orig_len

_TOOL_OPEN_TAG = "<tool_call>"
_TOOL_CLOSE_TAG = "</tool_call>"
_THINK_OPEN_TAG = "<think>"
_THINK_CLOSE_TAG = "</think>"

_TOOLS_RENDER_CACHE: weakref.WeakKeyDictionary[Any, bool] = weakref.WeakKeyDictionary()
_PROBE_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "_airi_probe_tool",
            "description": "probe",
            "parameters": {"type": "object", "properties": {}},
        },
    }
]


def resolve_eos_token_ids(model: Any, tokenizer: Any) -> list[int]:
    """Collect valid in-vocab EOS token IDs dynamically across Qwen, SmolLM2, Qwen3.5, and generic models."""
    vocab_size: int | None = None
    cfg = getattr(model, "config", None)
    text_cfg = getattr(cfg, "text_config", cfg)
    raw_vocab = getattr(text_cfg, "vocab_size", None)
    if not (isinstance(raw_vocab, int) and raw_vocab > 0):
        raw_vocab = getattr(cfg, "vocab_size", None)
    if isinstance(raw_vocab, int) and raw_vocab > 0:
        vocab_size = raw_vocab
    if vocab_size is None:
        tok_vocab = getattr(tokenizer, "vocab_size", None)
        if isinstance(tok_vocab, int) and tok_vocab > 0:
            vocab_size = tok_vocab

    candidates: list[int] = []

    def _add(val: Any) -> None:
        if isinstance(val, int) and not isinstance(val, bool):
            if val >= 0 and (vocab_size is None or val < vocab_size) and val not in candidates:
                candidates.append(val)
        elif isinstance(val, (list, tuple)):
            for item in val:
                _add(item)

    gen_cfg = getattr(model, "generation_config", None)
    _add(getattr(gen_cfg, "eos_token_id", None))
    _add(getattr(text_cfg, "eos_token_id", None))
    _add(getattr(cfg, "eos_token_id", None))
    _add(getattr(tokenizer, "eos_token_id", None))
    return candidates


def _estimate_safetensors_mb(model_path: str | Path) -> float:
    """Estimate on-disk safetensors weight footprint in MiB for 4-bit QLoRA auto-selection."""
    p = Path(model_path)
    if not p.is_dir():
        return 0.0
    total_bytes = 0
    try:
        for entry in p.iterdir():
            if entry.is_file() and entry.suffix == ".safetensors":
                total_bytes += entry.stat().st_size
    except OSError:
        return 0.0
    return float(total_bytes) / (1024.0 * 1024.0)


def _should_load_in_4bit(
    model_path: str | Path,
    model_profile: ModelProfile,
    *,
    device_index: int = 0,
) -> bool:
    """Decide whether to load weights in 4-bit NF4 QLoRA strictly on CUDA."""
    if model_profile.quantization == "int4-nf4":
        return True
    env_flag = os.environ.get("AIRI_OPEN_LOCAL_LOAD_IN_4BIT", "").strip().lower()
    if env_flag in ("1", "true", "yes"):
        return True
    disk_mb = _estimate_safetensors_mb(model_path)
    if disk_mb <= 0.0 or not torch.cuda.is_available():
        return False
    _free_bytes, total_bytes = torch.cuda.mem_get_info(device_index)
    total_mb = float(total_bytes) / (1024.0 * 1024.0)
    return disk_mb > total_mb * 0.72


def tokenizer_supports_enable_thinking(tokenizer: Any) -> bool:
    """Return True when the tokenizer chat template explicitly accepts `enable_thinking`."""
    template = getattr(tokenizer, "chat_template", None)
    return isinstance(template, str) and "enable_thinking" in template


def tokenizer_renders_tools(tokenizer: Any) -> bool:
    """Detect whether `tokenizer.apply_chat_template(..., tools=...)` actually renders tools."""
    try:
        cached = _TOOLS_RENDER_CACHE.get(tokenizer)
        if cached is not None:
            return cached
    except TypeError:
        pass

    renders = False
    try:
        probe_msgs = [{"role": "user", "content": "hi"}]
        without_tools = tokenizer.apply_chat_template(
            probe_msgs,
            tokenize=False,
            add_generation_prompt=True,
        )
        with_tools = tokenizer.apply_chat_template(
            probe_msgs,
            tools=_PROBE_TOOLS,
            tokenize=False,
            add_generation_prompt=True,
        )
        renders = isinstance(with_tools, str) and with_tools != without_tools
    except Exception:  # noqa: BLE001
        renders = False

    try:
        _TOOLS_RENDER_CACHE[tokenizer] = renders
    except TypeError:
        pass
    return renders


def _format_tools_fallback_block(tools: list[dict[str, Any]]) -> str:
    """Compact JSON tool framing injected when a model's chat template ignores `tools=`."""
    compact_defs: list[dict[str, Any]] = []
    for tool in tools:
        if not isinstance(tool, dict):
            continue
        fn = tool.get("function") if isinstance(tool.get("function"), dict) else tool
        name = fn.get("name")
        if not isinstance(name, str) or not name.strip():
            continue
        compact_defs.append(
            {
                "name": name.strip(),
                "description": str(fn.get("description", ""))[:240],
                "parameters": fn.get("parameters", {"type": "object", "properties": {}}),
            }
        )
    if not compact_defs:
        return ""
    return (
        "Available tools (to call a tool, emit ONLY "
        '<tool_call>{"name":"<tool_name>","arguments":{...}}</tool_call>):\n'
        + json.dumps(compact_defs, ensure_ascii=False)
    )


def _apply_chat_template_safe(
    tokenizer: Any,
    messages: list[dict[str, Any]],
    *,
    tools: list[dict[str, Any]] | None = None,
    enable_thinking: bool = False,
    add_generation_prompt: bool = True,
) -> str:
    """Apply chat template safely across Qwen2.5, Qwen3 (`enable_thinking`), and SmolLM2 (`tools=` fallback)."""
    prepared = [dict(m) for m in messages]
    kwargs: dict[str, Any] = {
        "tokenize": False,
        "add_generation_prompt": add_generation_prompt,
    }
    if tools:
        if tokenizer_renders_tools(tokenizer):
            kwargs["tools"] = tools
        else:
            fallback_block = _format_tools_fallback_block(tools)
            if fallback_block:
                if prepared and prepared[0].get("role") == "system":
                    existing = str(prepared[0].get("content") or "")
                    prepared[0] = {
                        **prepared[0],
                        "content": f"{existing}\n\n{fallback_block}".strip(),
                    }
                else:
                    prepared.insert(0, {"role": "system", "content": fallback_block})

    if tokenizer_supports_enable_thinking(tokenizer):
        kwargs["enable_thinking"] = bool(enable_thinking)
    return tokenizer.apply_chat_template(prepared, **kwargs)


def _flatten_content_parts(content: Any) -> str:
    """Flatten OpenAI string or array content parts into plain text."""
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                itype = item.get("type")
                if itype in ("text", "input_text", "output_text", None) and isinstance(item.get("text"), str):
                    parts.append(item["text"])
                elif isinstance(item.get("content"), str):
                    parts.append(item["content"])
        return "".join(parts)
    raise ValueError(f"Message 'content' must be a string, list, or null, got {type(content).__name__}")


def normalize_openai_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Normalize OpenAI chat messages for Qwen2.5 `apply_chat_template(..., tools=...)`."""
    if not isinstance(messages, list) or len(messages) == 0:
        raise ValueError("messages must be a non-empty list")

    normalized: list[dict[str, Any]] = []
    for idx, msg in enumerate(messages):
        if not isinstance(msg, dict):
            raise ValueError(f"messages[{idx}] must be an object with 'role' and 'content'")
        role = msg.get("role")
        if not isinstance(role, str) or not role.strip():
            raise ValueError(f"messages[{idx}] requires a non-empty string 'role'")
        text = _flatten_content_parts(msg.get("content"))

        if role == "tool":
            entry: dict[str, Any] = {"role": "tool", "content": text}
            if isinstance(msg.get("tool_call_id"), str) and msg["tool_call_id"]:
                entry["tool_call_id"] = msg["tool_call_id"]
            if isinstance(msg.get("name"), str) and msg["name"]:
                entry["name"] = msg["name"]
            normalized.append(entry)
            continue

        if role == "assistant" and isinstance(msg.get("tool_calls"), list) and len(msg["tool_calls"]) > 0:
            qwen_calls: list[dict[str, Any]] = []
            for tc_idx, tc in enumerate(msg["tool_calls"]):
                if not isinstance(tc, dict):
                    continue
                fn = tc.get("function")
                if not isinstance(fn, dict):
                    continue
                fn_name = fn.get("name")
                if not isinstance(fn_name, str) or not fn_name.strip():
                    continue
                raw_args = fn.get("arguments", {})
                if isinstance(raw_args, str):
                    try:
                        parsed_args = json.loads(raw_args) if raw_args.strip() else {}
                    except json.JSONDecodeError:
                        parsed_args = {"raw": raw_args}
                    if not isinstance(parsed_args, dict):
                        parsed_args = {"value": parsed_args}
                elif isinstance(raw_args, dict):
                    parsed_args = raw_args
                else:
                    parsed_args = {"value": raw_args}
                qwen_calls.append(
                    {
                        "id": str(tc.get("id") or f"call_{tc_idx}"),
                        "type": "function",
                        "function": {
                            "name": fn_name,
                            "arguments": parsed_args,
                        },
                    }
                )
            entry = {"role": "assistant", "content": text}
            if qwen_calls:
                entry["tool_calls"] = qwen_calls
            normalized.append(entry)
            continue

        normalized.append({"role": role, "content": text})

    return normalized


def _parse_single_tool_call_json(raw_block: str) -> dict[str, Any] | None:
    """Parse one JSON object inside `<tool_call>...</tool_call>` into OpenAI format."""
    cleaned = raw_block.strip()
    if not cleaned:
        return None
    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError:
        # Handle occasional trailing text/markdown fences cleanly.
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start < 0 or end <= start:
            return None
        try:
            parsed = json.loads(cleaned[start : end + 1])
        except json.JSONDecodeError:
            return None
    if not isinstance(parsed, dict):
        return None
    fn_obj = parsed.get("function") if isinstance(parsed.get("function"), dict) else parsed
    name = fn_obj.get("name")
    if not isinstance(name, str) or not name.strip():
        return None
    arguments = fn_obj.get("arguments", {})
    if isinstance(arguments, str):
        args_str = arguments
    else:
        args_str = json.dumps(arguments, ensure_ascii=False)
    raw_id = parsed.get("id")
    call_id = raw_id if isinstance(raw_id, str) and raw_id.strip() else f"call_{uuid.uuid4().hex[:24]}"
    return {
        "id": call_id,
        "type": "function",
        "function": {
            "name": name.strip(),
            "arguments": args_str,
        },
    }


class ToolCallStreamParser:
    """Streaming scanner separating content, `<think>...</think>` reasoning, and `<tool_call>...</tool_call>`.

    Guarantees raw `<think>`, `</think>`, `<tool_call>`, and `</tool_call>` XML tags
    never leak into streamed `delta.content`, even across arbitrary token boundaries.
    """

    def __init__(self) -> None:
        self._buf: str = ""
        self._mode: str = "text"  # "text" | "tool" | "think"
        self._tool_buf: str = ""
        self.tool_calls: list[dict[str, Any]] = []
        self.reasoning_chunks: list[str] = []

    @staticmethod
    def _hold_partial_prefix(buf: str, tags: tuple[str, ...]) -> int:
        hold = 0
        for tag in tags:
            max_k = min(len(buf), len(tag) - 1)
            for k in range(max_k, 0, -1):
                if tag.startswith(buf[-k:]):
                    if k > hold:
                        hold = k
                    break
        return hold

    def feed_with_reasoning(self, chunk: str) -> tuple[str, str, list[dict[str, Any]]]:
        """Consume a streamed chunk and return `(safe_content, safe_reasoning, new_tool_calls)`."""
        if not chunk:
            return "", "", []
        out_text: list[str] = []
        out_reasoning: list[str] = []
        new_calls: list[dict[str, Any]] = []
        self._buf += chunk

        while self._buf:
            if self._mode == "text":
                tool_idx = self._buf.find(_TOOL_OPEN_TAG)
                think_idx = self._buf.find(_THINK_OPEN_TAG)
                next_mode = ""
                next_idx = -1
                tag_len = 0
                if tool_idx >= 0 and (think_idx < 0 or tool_idx < think_idx):
                    next_mode, next_idx, tag_len = "tool", tool_idx, len(_TOOL_OPEN_TAG)
                elif think_idx >= 0:
                    next_mode, next_idx, tag_len = "think", think_idx, len(_THINK_OPEN_TAG)

                if next_idx >= 0:
                    if next_idx > 0:
                        out_text.append(self._buf[:next_idx])
                    self._buf = self._buf[next_idx + tag_len :]
                    self._mode = next_mode
                    if next_mode == "tool":
                        self._tool_buf = ""
                    continue

                hold = self._hold_partial_prefix(self._buf, (_TOOL_OPEN_TAG, _THINK_OPEN_TAG))
                if hold > 0:
                    safe_len = len(self._buf) - hold
                    if safe_len > 0:
                        out_text.append(self._buf[:safe_len])
                    self._buf = self._buf[safe_len:]
                    break

                out_text.append(self._buf)
                self._buf = ""
            elif self._mode == "tool":
                close_idx = self._buf.find(_TOOL_CLOSE_TAG)
                if close_idx >= 0:
                    self._tool_buf += self._buf[:close_idx]
                    self._buf = self._buf[close_idx + len(_TOOL_CLOSE_TAG) :]
                    parsed = _parse_single_tool_call_json(self._tool_buf)
                    if parsed is not None:
                        self.tool_calls.append(parsed)
                        new_calls.append(parsed)
                    self._tool_buf = ""
                    self._mode = "text"
                    continue

                hold = self._hold_partial_prefix(self._buf, (_TOOL_CLOSE_TAG,))
                if hold > 0:
                    safe_len = len(self._buf) - hold
                    if safe_len > 0:
                        self._tool_buf += self._buf[:safe_len]
                    self._buf = self._buf[safe_len:]
                    break

                self._tool_buf += self._buf
                self._buf = ""
            else:  # self._mode == "think"
                close_idx = self._buf.find(_THINK_CLOSE_TAG)
                if close_idx >= 0:
                    if close_idx > 0:
                        piece = self._buf[:close_idx]
                        out_reasoning.append(piece)
                        self.reasoning_chunks.append(piece)
                    self._buf = self._buf[close_idx + len(_THINK_CLOSE_TAG) :]
                    self._mode = "text"
                    continue

                hold = self._hold_partial_prefix(self._buf, (_THINK_CLOSE_TAG,))
                if hold > 0:
                    safe_len = len(self._buf) - hold
                    if safe_len > 0:
                        piece = self._buf[:safe_len]
                        out_reasoning.append(piece)
                        self.reasoning_chunks.append(piece)
                    self._buf = self._buf[safe_len:]
                    break

                out_reasoning.append(self._buf)
                self.reasoning_chunks.append(self._buf)
                self._buf = ""

        return "".join(out_text), "".join(out_reasoning), new_calls

    def flush_with_reasoning(self) -> tuple[str, str, list[dict[str, Any]]]:
        """Flush buffered trailing characters without leaking `<think>` or `<tool_call>` tags."""
        out_text = ""
        out_reasoning = ""
        new_calls: list[dict[str, Any]] = []
        if self._mode == "tool":
            raw = (self._tool_buf + self._buf).strip()
            parsed = _parse_single_tool_call_json(raw)
            if parsed is not None:
                self.tool_calls.append(parsed)
                new_calls.append(parsed)
            self._tool_buf = ""
            self._buf = ""
            self._mode = "text"
        elif self._mode == "think":
            if self._buf and not _THINK_CLOSE_TAG.startswith(self._buf):
                out_reasoning = self._buf
                self.reasoning_chunks.append(self._buf)
            self._buf = ""
            self._mode = "text"
        elif self._buf:
            if not _TOOL_OPEN_TAG.startswith(self._buf) and not _THINK_OPEN_TAG.startswith(self._buf):
                out_text = self._buf
            self._buf = ""
        return out_text, out_reasoning, new_calls

    def feed(self, chunk: str) -> tuple[str, list[dict[str, Any]]]:
        """Backwards-compatible wrapper stripping `<think>...</think>` from returned content."""
        safe_text, _reasoning, new_calls = self.feed_with_reasoning(chunk)
        return safe_text, new_calls

    def flush(self) -> tuple[str, list[dict[str, Any]]]:
        """Backwards-compatible flush stripping trailing `<think>`/`<tool_call>` tags."""
        safe_text, _reasoning, new_calls = self.flush_with_reasoning()
        return safe_text, new_calls


def parse_tool_calls(text: str) -> tuple[str, list[dict[str, Any]]]:
    """Extract OpenAI `tool_calls` from complete model text, stripping `<tool_call>` tags."""
    parser = ToolCallStreamParser()
    t1, c1 = parser.feed(text)
    t2, c2 = parser.flush()
    return (t1 + t2).strip(), c1 + c2


class _EventStoppingCriteria(StoppingCriteria):
    """Lightweight stopping criterion supporting cooperative cancellation and token counting."""

    def __init__(self, stop_event: threading.Event, prompt_len: int) -> None:
        self.stop_event = stop_event
        self.prompt_len = int(prompt_len)
        self.generated_tokens = 0

    def __call__(self, input_ids: torch.LongTensor, scores: torch.FloatTensor, **kwargs: Any) -> bool:
        self.generated_tokens = max(0, int(input_ids.shape[1]) - self.prompt_len)
        return self.stop_event.is_set()


class LoReFTRuntime:
    """Thread-safe GPU-only Qwen2.5-3B-Instruct runtime with on-demand LoReFT."""

    def __init__(
        self,
        model_path: str | Path,
        adapter_path: str | Path | None = None,
        profile_name: str | None = None,
        min_free_vram_mb: int = DEFAULT_MIN_FREE_VRAM_MB,
        min_request_free_vram_mb: int = MIN_REQUEST_FREE_VRAM_MB,
        device_index: int = 0,
        model_profile: str | ModelProfile = DEFAULT_MODEL_PROFILE_ID,
        adapter_mode: str | None = None,
    ) -> None:
        self.model_path = str(model_path)
        self.model_profile: ModelProfile = (
            model_profile if isinstance(model_profile, ModelProfile) else get_model_profile(model_profile)
        )
        if adapter_mode is None:
            self.adapter_mode = "loreft" if adapter_path else "none"
        else:
            if adapter_mode not in VALID_ADAPTER_MODES:
                raise ValueError(
                    f"Invalid adapter_mode {adapter_mode!r}; expected one of {VALID_ADAPTER_MODES}"
                )
            self.adapter_mode = adapter_mode
        self.min_free_vram_mb = int(min_free_vram_mb)
        self.min_request_free_vram_mb = int(min_request_free_vram_mb)
        self.device_index = int(device_index)
        self.device = torch.device(f"cuda:{self.device_index}")

        self._gpu_lock = threading.Lock()
        self._fg_cond = threading.Condition()
        self._fg_waiting = 0
        self._cached_hashes: tuple[str, str] | None = None

        # Physical VRAM and profile dependency pre-flight BEFORE loading any weights.
        validate_profile_requirements(
            self.model_profile,
            ensure_vram_fn=lambda _req: ensure_cuda_vram(
                self.min_free_vram_mb,
                device_index=self.device_index,
            ),
        )

        torch.manual_seed(0)
        use_4bit = _should_load_in_4bit(
            self.model_path,
            self.model_profile,
            device_index=self.device_index,
        )
        if use_4bit and not is_bitsandbytes_installed():
            raise RuntimeError(
                f"Loading '{self.model_path}' requires 4-bit NF4 QLoRA ('bitsandbytes'), "
                "which is not installed in the active Python environment. CPU/host-RAM fallback is forbidden."
            )
        self.is_quantized_4bit = bool(use_4bit)

        self.tokenizer = AutoTokenizer.from_pretrained(
            self.model_path,
            local_files_only=True,
            trust_remote_code=False,
        )

        model_loader: Any = AutoModelForCausalLM
        model_type: str | None = None
        try:
            probe_cfg = transformers.AutoConfig.from_pretrained(
                self.model_path,
                local_files_only=True,
                trust_remote_code=False,
            )
            model_type = getattr(probe_cfg, "model_type", None)
        except Exception:  # noqa: BLE001
            model_type = None

        if model_type == "qwen3_5" and hasattr(transformers, "Qwen3_5ForConditionalGeneration"):
            model_loader = transformers.Qwen3_5ForConditionalGeneration

        load_kwargs: dict[str, Any] = {
            "local_files_only": True,
            "trust_remote_code": False,
            "dtype": torch.bfloat16,
        }
        if use_4bit:
            load_kwargs["quantization_config"] = transformers.BitsAndBytesConfig(
                load_in_4bit=True,
                bnb_4bit_quant_type="nf4",
                bnb_4bit_compute_dtype=torch.bfloat16,
                bnb_4bit_use_double_quant=True,
            )
            # Strictly pin every tensor to the target CUDA device; CPU/host-RAM offloading is forbidden.
            load_kwargs["device_map"] = {"": self.device_index}

        try:
            loaded_model = model_loader.from_pretrained(
                self.model_path,
                attn_implementation="sdpa",
                **load_kwargs,
            )
        except (TypeError, ValueError):
            loaded_model = model_loader.from_pretrained(
                self.model_path,
                **load_kwargs,
            )

        # Text-only continual training / inference on Qwen3.5 VLM checkpoints does not need the vision tower in VRAM.
        if model_type == "qwen3_5" and hasattr(getattr(loaded_model, "model", None), "visual"):
            del loaded_model.model.visual
            if torch.cuda.is_available():
                torch.cuda.empty_cache()

        loaded_model.eval()
        loaded_model.requires_grad_(False)
        if not use_4bit:
            loaded_model = loaded_model.to(self.device)
        self.model = loaded_model

        # Strict CUDA residency & frozen-weights verification AFTER moving to CUDA.
        assert not self.model.training, "Model must remain in eval mode"
        assert all(not p.requires_grad for p in self.model.parameters()), (
            "Base model parameters must remain frozen"
        )
        assert_model_on_cuda(self.model, device_index=self.device_index)

        self.gpu_name = torch.cuda.get_device_name(self.device_index)
        self.adapter: dict[str, torch.Tensor] | None = None
        self.adapter_profile: str | None = None
        self.adapter_path: str | None = None
        self.pref_adapter = PrefLoRAAdapter(device=self.device)
        cfg = getattr(self.model, "config", None)
        text_cfg = getattr(cfg, "text_config", cfg)
        num_hidden_layers = getattr(text_cfg, "num_hidden_layers", None)
        continual_layers = resolve_continual_layers_0idx(num_hidden_layers)
        continual_pairs = tuple(resolve_layer_proj_pairs(self.model, continual_layers, ContinualLoRAAdapter().target_modules))
        full_count = len(continual_layers) * len(ContinualLoRAAdapter().target_modules)
        self.continual_adapter = ContinualLoRAAdapter(
            device=self.device,
            layers_0idx=continual_layers,
            allowed_pairs=continual_pairs if len(continual_pairs) != full_count else None,
        )

        if adapter_path and self.adapter_mode != "none":
            self.load_adapter(str(adapter_path), profile_name=profile_name)

    @contextmanager
    def _acquire_foreground(self):
        with self._fg_cond:
            self._fg_waiting += 1
        try:
            with self._gpu_lock:
                yield
        finally:
            with self._fg_cond:
                self._fg_waiting -= 1
                if self._fg_waiting == 0:
                    self._fg_cond.notify_all()

    @contextmanager
    def _acquire_background(self):
        while True:
            with self._fg_cond:
                while self._fg_waiting > 0:
                    self._fg_cond.wait()
            self._gpu_lock.acquire()
            with self._fg_cond:
                if self._fg_waiting > 0:
                    self._gpu_lock.release()
                    continue
            break
        try:
            yield
        finally:
            self._gpu_lock.release()

    def hooks_active_count(self) -> int:
        return sum(
            len(mod._forward_hooks) + len(mod._forward_pre_hooks)
            for mod in self.model.modules()
        )

    def _assert_no_hooks_active(self) -> None:
        assert self.hooks_active_count() == 0, (
            "Forward hooks remained attached after request completion"
        )

    def _get_base_hashes(self) -> tuple[str, str]:
        if self._cached_hashes is None:
            self._cached_hashes = hash_model_and_tokenizer(self.model_path)
        return self._cached_hashes

    def _register_loreft_hooks(self, stack: ExitStack) -> None:
        assert self.adapter is not None, "Cannot register LoReFT hooks without a loaded adapter"
        for l1 in self.model_profile.target_layers_1idx:
            R = self.adapter[f"L{l1}.R"]
            U = self.adapter[f"L{l1}.U"]
            b = self.adapter[f"L{l1}.b"]

            def _hook(_mod, _args, output, R=R, U=U, b=b):
                is_tuple = isinstance(output, tuple)
                hidden = output[0] if is_tuple else output
                if hidden.shape[1] == 1:
                    return
                last = hidden[:, -1, :].float()
                delta = (last @ U.t() + b) @ R
                edited = hidden.clone()
                edited[:, -1, :] = (last + delta).to(hidden.dtype)
                if is_tuple:
                    return (edited, *output[1:])
                return edited

            stack.enter_context(self.model.model.layers[l1 - 1].register_forward_hook(_hook))

    def load_adapter(self, path: str | Path, profile_name: str | None = None) -> dict[str, Any]:
        adapter_file = Path(path)
        if not adapter_file.is_file():
            raise FileNotFoundError(f"Adapter safetensors file not found: {adapter_file}")

        raw_tensors = load_file(str(adapter_file))
        hidden_size = int(self.model.config.hidden_size)
        max_ortho_err = validate_adapter_matches_profile(
            raw_tensors,
            self.model_profile,
            hidden_size=hidden_size,
        )

        target_layers = list(self.model_profile.target_layers_1idx)
        rank = int(self.model_profile.rank)
        cuda_tensors: dict[str, torch.Tensor] = {}
        for l1 in target_layers:
            cuda_tensors[f"L{l1}.R"] = raw_tensors[f"L{l1}.R"].to(dtype=torch.float32, device=self.device)
            cuda_tensors[f"L{l1}.U"] = raw_tensors[f"L{l1}.U"].to(dtype=torch.float32, device=self.device)
            cuda_tensors[f"L{l1}.b"] = raw_tensors[f"L{l1}.b"].to(dtype=torch.float32, device=self.device)

        assert all(t.device.type == "cuda" for t in cuda_tensors.values()), (
            "All LoReFT adapter tensors must reside on CUDA"
        )

        with self._acquire_foreground():
            self.adapter = cuda_tensors
            self.adapter_path = str(adapter_file)
            self.adapter_profile = profile_name if profile_name else adapter_file.stem
            self.adapter_mode = "loreft"
            return {
                "ok": True,
                "adapterLoaded": True,
                "adapter_mode": self.adapter_mode,
                "adapterProfile": self.adapter_profile,
                "adapterPath": self.adapter_path,
                "modelProfile": self.model_profile.profile_id,
                "layers": target_layers,
                "rank": rank,
                "maxOrthoErr": float(max_ortho_err),
            }

    def load_pref_adapter(
        self,
        delta_path: str | Path,
        manifest: str | Path | dict[str, Any],
        *,
        allow_vetoed_for_test: bool = False,
    ) -> dict[str, Any]:
        base_sha, tok_sha = self._get_base_hashes()
        with self._acquire_foreground():
            result = self.pref_adapter.load(
                delta_path,
                manifest,
                base_model_sha256=base_sha,
                tokenizer_sha256=tok_sha,
                allow_vetoed_for_test=allow_vetoed_for_test,
            )
            result["prefLoaded"] = self.pref_adapter.is_loaded
            result["hooksActive"] = self.hooks_active_count()
            result["adapter_mode"] = self.adapter_mode
            return result

    def unload_pref_adapter(self) -> dict[str, Any]:
        with self._acquire_foreground():
            result = self.pref_adapter.unload()
            result["prefLoaded"] = self.pref_adapter.is_loaded
            result["hooksActive"] = self.hooks_active_count()
            result["adapter_mode"] = self.adapter_mode
            return result

    def pref_status(self) -> dict[str, Any]:
        status = self.pref_adapter.status()
        return {
            "ok": True,
            **status,
            "prefLoaded": status["loaded"],
            "hooksActive": self.hooks_active_count(),
            "adapter_mode": self.adapter_mode,
        }

    def load_continual_adapter(
        self,
        delta_path: str | Path,
        manifest: str | Path | dict[str, Any] | None = None,
        *,
        require_gate_passed: bool = True,
    ) -> dict[str, Any]:
        base_sha, tok_sha = (None, None)
        try:
            base_sha, tok_sha = self._get_base_hashes()
        except FileNotFoundError:
            pass
        with self._acquire_foreground():
            result = self.continual_adapter.load(
                delta_path,
                manifest,
                base_model_sha256=base_sha,
                tokenizer_sha256=tok_sha,
                require_gate_passed=require_gate_passed,
            )
            result["continualLoaded"] = self.continual_adapter.is_loaded
            result["hooksActive"] = self.hooks_active_count()
            return result

    def unload_continual_adapter(self) -> dict[str, Any]:
        with self._acquire_foreground():
            result = self.continual_adapter.unload()
            result["continualLoaded"] = self.continual_adapter.is_loaded
            result["hooksActive"] = self.hooks_active_count()
            return result

    def continual_status(self) -> dict[str, Any]:
        status = self.continual_adapter.status()
        return {
            "ok": True,
            **status,
            "continualLoaded": status["loaded"],
            "hooksActive": self.hooks_active_count(),
            "adapter_mode": self.adapter_mode,
        }

    def continual_update(
        self,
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
        *,
        _lock_held: bool = False,
    ) -> dict[str, Any]:
        from continual_pipeline import run_continual_update

        return run_continual_update(
            self,
            train_samples=train_samples,
            eval_samples=eval_samples,
            chat_samples=chat_samples,
            replay_ratio=replay_ratio,
            epochs=epochs,
            lr=lr,
            accum_steps=accum_steps,
            grad_clip=grad_clip,
            output_dir=output_dir,
            candidate_profile_name=candidate_profile_name,
            seed=seed,
            _lock_held=_lock_held,
        )

    def unload_adapter(self) -> dict[str, Any]:
        with self._acquire_foreground():
            self.adapter = None
            self.adapter_profile = None
            self.adapter_path = None
            self.adapter_mode = "none"
            torch.cuda.empty_cache()
            return {
                "ok": True,
                "adapterLoaded": False,
                "adapter_mode": self.adapter_mode,
                "adapterProfile": None,
                "adapterPath": None,
            }

    def health(self) -> dict[str, Any]:
        cuda_stats = assert_model_on_cuda(self.model, device_index=self.device_index)
        return {
            "ok": True,
            "gpu": self.gpu_name,
            "modelPath": self.model_path,
            "modelProfile": self.model_profile.profile_id,
            "quantization": "int4-nf4" if getattr(self, "is_quantized_4bit", False) else self.model_profile.quantization,
            "adapter_mode": self.adapter_mode,
            "adapterMode": self.adapter_mode,
            "prefLoaded": self.pref_adapter.is_loaded,
            "continualLoaded": self.continual_adapter.is_loaded,
            "allParamsOnCuda": cuda_stats["allParamsOnCuda"],
            "adapterLoaded": self.adapter is not None,
            "adapterProfile": self.adapter_profile,
            "minFreeVramMb": self.min_free_vram_mb,
            "vramAllocatedMb": cuda_stats["vramAllocatedMb"],
            "vramFreeMb": cuda_stats["vramFreeMb"],
            "vramTotalMb": cuda_stats["vramTotalMb"],
            "hooksActive": self.hooks_active_count(),
        }

    def _build_generation_config(self, max_new_tokens: int) -> transformers.GenerationConfig:
        eos_ids = resolve_eos_token_ids(self.model, self.tokenizer)
        return transformers.GenerationConfig(
            max_new_tokens=max_new_tokens,
            do_sample=False,
            num_beams=1,
            use_cache=True,
            eos_token_id=eos_ids if eos_ids else None,
            pad_token_id=self.tokenizer.pad_token_id if self.tokenizer.pad_token_id is not None else self.tokenizer.eos_token_id,
            return_dict_in_generate=True,
            output_logits=True,
        )

    def _tokenize_messages(
        self,
        messages: list[dict[str, str]],
        *,
        enable_thinking: bool = False,
    ) -> dict[str, torch.Tensor]:
        prompt_text = _apply_chat_template_safe(
            self.tokenizer,
            messages,
            enable_thinking=enable_thinking,
            add_generation_prompt=True,
        )
        return self.tokenizer(
            prompt_text,
            return_tensors="pt",
            add_special_tokens=False,
        ).to(self.device)

    @staticmethod
    def _select_candidate_key(
        raw: str,
        allowed_keys: list[str],
        scores: dict[str, float],
    ) -> str:
        stripped = raw.strip()
        if stripped in allowed_keys:
            return stripped
        for key in sorted(allowed_keys, key=len, reverse=True):
            if stripped.startswith(key):
                return key
        return max(allowed_keys, key=lambda k: scores[k])

    def propose(
        self,
        system_prompt: str,
        user_prompt: str,
        allowed_keys: list[str],
        enable_intervention: bool = True,
        purpose: str = "action_selection",
        max_new_tokens: int = 6,
    ) -> dict[str, Any]:
        if not isinstance(system_prompt, str) or not isinstance(user_prompt, str) or not user_prompt.strip():
            raise ValueError("systemPrompt must be a string and userPrompt must be a non-empty string")
        if not isinstance(allowed_keys, list) or len(allowed_keys) == 0:
            raise ValueError("allowedKeys must be a non-empty list of single-token keys")
        if not isinstance(max_new_tokens, int) or max_new_tokens < 1:
            raise ValueError("maxNewTokens must be a positive integer")

        key_token_ids: list[int] = []
        for key in allowed_keys:
            if not isinstance(key, str) or not key:
                raise ValueError(f"Invalid key in allowedKeys: {key!r}")
            encoded = self.tokenizer.encode(key, add_special_tokens=False)
            if len(encoded) != 1:
                raise ValueError(
                    f"allowedKey {key!r} must encode to a single token, got {len(encoded)} tokens ({encoded})"
                )
            key_token_ids.append(encoded[0])

        t0 = time.perf_counter()
        with self._acquire_foreground():
            ensure_cuda_vram(self.min_request_free_vram_mb, device_index=self.device_index)
            self._assert_no_hooks_active()

            should_intervene = (
                self.adapter_mode == "loreft"
                and purpose == "action_selection"
                and bool(enable_intervention)
                and len(allowed_keys) >= 2
                and self.adapter is not None
            )
            active_profile = self.adapter_profile if should_intervene else None

            inputs = self._tokenize_messages(
                [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ]
            )
            cfg = self._build_generation_config(max_new_tokens=max_new_tokens)

            try:
                with torch.inference_mode(), ExitStack() as stack:
                    if should_intervene:
                        self._register_loreft_hooks(stack)
                    if self.continual_adapter.is_loaded:
                        stack.enter_context(self.continual_adapter.activate(self.model, enable=True))
                    result = self.model.generate(**inputs, generation_config=cfg)
            finally:
                self._assert_no_hooks_active()

            hooks_active_after = self.hooks_active_count()
            cuda_stats = assert_model_on_cuda(self.model, device_index=self.device_index)

        prompt_len = inputs["input_ids"].shape[1]
        tokens = result.sequences[0, prompt_len:].tolist()
        raw = self.tokenizer.decode(tokens, skip_special_tokens=True)
        first_logits = result.logits[0][0]
        scores = {
            key: float(first_logits[token_id].item())
            for key, token_id in zip(allowed_keys, key_token_ids)
        }
        candidate_key = self._select_candidate_key(raw, allowed_keys, scores)
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)

        return {
            "candidateKey": candidate_key,
            "raw": raw,
            "tokens": tokens,
            "scores": scores,
            "adapterActive": should_intervene,
            "adapterProfile": active_profile,
            "hooksActiveAfter": hooks_active_after,
            "vramAllocatedMb": cuda_stats["vramAllocatedMb"],
            "vramFreeMb": cuda_stats["vramFreeMb"],
            "allParamsOnCuda": cuda_stats["allParamsOnCuda"],
            "latencyMs": latency_ms,
        }

    def chat(
        self,
        messages: list[dict[str, str]],
        max_new_tokens: int = 48,
        enable_pref: bool = False,
    ) -> dict[str, Any]:
        if not isinstance(messages, list) or len(messages) == 0:
            raise ValueError("messages must be a non-empty list")
        if not isinstance(max_new_tokens, int) or max_new_tokens < 1:
            raise ValueError("maxNewTokens must be a positive integer")

        normalized: list[dict[str, str]] = []
        has_system = False
        for msg in messages:
            if not isinstance(msg, dict):
                raise ValueError("Each message must be an object with 'role' and 'content'")
            role = msg.get("role")
            content = msg.get("content")
            if not isinstance(role, str) or not isinstance(content, str):
                raise ValueError("Each message requires string 'role' and 'content'")
            if role == "system":
                has_system = True
            normalized.append({"role": role, "content": content})

        if not has_system:
            normalized.insert(0, {"role": "system", "content": CHAT_SYSTEM})

        t0 = time.perf_counter()
        with self._acquire_foreground():
            ensure_cuda_vram(self.min_request_free_vram_mb, device_index=self.device_index)
            self._assert_no_hooks_active()

            inputs = self._tokenize_messages(normalized)
            cfg = self._build_generation_config(max_new_tokens=max_new_tokens)

            pref_active = False
            try:
                with torch.inference_mode(), ExitStack() as stack:
                    if self.continual_adapter.is_loaded:
                        stack.enter_context(self.continual_adapter.activate(self.model, enable=True))
                    pref_active = stack.enter_context(
                        self.pref_adapter.activate(
                            self.model,
                            purpose="chat",
                            enable=bool(enable_pref),
                        )
                    )
                    result = self.model.generate(**inputs, generation_config=cfg)
            finally:
                self._assert_no_hooks_active()

            hooks_active = self.hooks_active_count()
            cuda_stats = assert_model_on_cuda(self.model, device_index=self.device_index)

        prompt_len = inputs["input_ids"].shape[1]
        tokens = result.sequences[0, prompt_len:].tolist()
        text = self.tokenizer.decode(tokens, skip_special_tokens=True)
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)

        return {
            "text": text,
            "tokens": tokens,
            "prefActive": bool(pref_active),
            "adapterActive": bool(pref_active),
            "prefLoaded": self.pref_adapter.is_loaded,
            "adapter_mode": self.adapter_mode,
            "hooksActive": hooks_active,
            "vramAllocatedMb": cuda_stats["vramAllocatedMb"],
            "vramFreeMb": cuda_stats["vramFreeMb"],
            "allParamsOnCuda": cuda_stats["allParamsOnCuda"],
            "latencyMs": latency_ms,
        }

    def chat_with_tools(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        max_new_tokens: int = 192,
        enable_pref: bool = False,
        purpose: str = "chat",
        enable_thinking: bool = False,
    ) -> dict[str, Any]:
        """Native greedy generation supporting optional tool schemas and scoped `pref_l4`."""
        if not isinstance(messages, list) or len(messages) == 0:
            raise ValueError("messages must be a non-empty list")
        if tools is not None and not isinstance(tools, list):
            raise ValueError("tools must be a list or None")
        if not isinstance(max_new_tokens, int) or isinstance(max_new_tokens, bool) or max_new_tokens < 1:
            raise ValueError("maxNewTokens must be a positive integer")
        if not isinstance(purpose, str) or not purpose.strip():
            raise ValueError("purpose must be a non-empty string")

        normalized: list[dict[str, Any]] = []
        for msg in messages:
            if not isinstance(msg, dict):
                raise ValueError("Each message must be an object with 'role' and 'content'")
            role = msg.get("role")
            if not isinstance(role, str):
                raise ValueError("Each message requires a string 'role'")
            content = msg.get("content")
            if content is not None and not isinstance(content, str):
                raise ValueError("Message 'content' must be a string or null")
            normalized.append(dict(msg))

        effective_enable_pref = bool(enable_pref) and (purpose == "chat") and (not bool(tools))

        t0 = time.perf_counter()
        with self._acquire_foreground():
            ensure_cuda_vram(self.min_request_free_vram_mb, device_index=self.device_index)
            self._assert_no_hooks_active()

            prompt_text = _apply_chat_template_safe(
                self.tokenizer,
                normalized,
                tools=tools,
                enable_thinking=enable_thinking,
                add_generation_prompt=True,
            )
            inputs = self.tokenizer(
                prompt_text,
                return_tensors="pt",
                add_special_tokens=False,
            ).to(self.device)

            eos_ids = resolve_eos_token_ids(self.model, self.tokenizer)
            pad_token_id = (
                self.tokenizer.pad_token_id
                if self.tokenizer.pad_token_id is not None
                else self.tokenizer.eos_token_id
            )
            cfg = transformers.GenerationConfig(
                max_new_tokens=max_new_tokens,
                do_sample=False,
                num_beams=1,
                use_cache=True,
                eos_token_id=eos_ids if eos_ids else None,
                pad_token_id=pad_token_id,
                return_dict_in_generate=True,
            )

            pref_active = False
            try:
                with torch.inference_mode(), ExitStack() as stack:
                    if self.continual_adapter.is_loaded:
                        stack.enter_context(self.continual_adapter.activate(self.model, enable=True))
                    pref_active = stack.enter_context(
                        self.pref_adapter.activate(
                            self.model,
                            purpose=purpose,
                            enable=effective_enable_pref,
                        )
                    )
                    result = self.model.generate(**inputs, generation_config=cfg)
            finally:
                self._assert_no_hooks_active()

            hooks_active = self.hooks_active_count()
            cuda_stats = assert_model_on_cuda(self.model, device_index=self.device_index)

        prompt_len = inputs["input_ids"].shape[1]
        tokens = result.sequences[0, prompt_len:].tolist()
        text = self.tokenizer.decode(tokens, skip_special_tokens=True)
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)

        return {
            "text": text,
            "tokens": tokens,
            "purpose": purpose,
            "prefActive": bool(pref_active),
            "prefLoaded": self.pref_adapter.is_loaded,
            "adapterActive": bool(pref_active),
            "adapter_mode": self.adapter_mode,
            "hooksActive": hooks_active,
            "vramAllocatedMb": cuda_stats["vramAllocatedMb"],
            "vramFreeMb": cuda_stats["vramFreeMb"],
            "allParamsOnCuda": cuda_stats["allParamsOnCuda"],
            "latencyMs": latency_ms,
        }

    def compact(
        self,
        prefix_text: str,
        max_new_tokens: int = 96,
    ) -> dict[str, Any]:
        if not isinstance(prefix_text, str) or not prefix_text.strip():
            raise ValueError("prefixText must be a non-empty string")
        if not isinstance(max_new_tokens, int) or max_new_tokens < 1:
            raise ValueError("maxNewTokens must be a positive integer")

        t0 = time.perf_counter()
        with self._acquire_background():
            ensure_cuda_vram(self.min_request_free_vram_mb, device_index=self.device_index)
            self._assert_no_hooks_active()

            inputs = self._tokenize_messages(
                [
                    {"role": "system", "content": COMPACT_SYSTEM},
                    {
                        "role": "user",
                        "content": f"Summarize the following context concisely:\n\n{prefix_text}",
                    },
                ]
            )
            cfg = self._build_generation_config(max_new_tokens=max_new_tokens)

            try:
                with torch.inference_mode():
                    result = self.model.generate(**inputs, generation_config=cfg)
            finally:
                self._assert_no_hooks_active()

            hooks_active = self.hooks_active_count()
            cuda_stats = assert_model_on_cuda(self.model, device_index=self.device_index)

        prompt_len = inputs["input_ids"].shape[1]
        tokens = result.sequences[0, prompt_len:].tolist()
        summary = self.tokenizer.decode(tokens, skip_special_tokens=True)
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)

        return {
            "summary": summary,
            "tokens": tokens,
            "adapterActive": False,
            "prefLoaded": self.pref_adapter.is_loaded,
            "adapter_mode": self.adapter_mode,
            "hooksActive": hooks_active,
            "vramAllocatedMb": cuda_stats["vramAllocatedMb"],
            "vramFreeMb": cuda_stats["vramFreeMb"],
            "allParamsOnCuda": cuda_stats["allParamsOnCuda"],
            "latencyMs": latency_ms,
        }

    def _prepare_completion_request(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        max_new_tokens: int,
        purpose: str,
        enable_pref: bool,
        temperature: float = 0.0,
        top_p: float | None = None,
        enable_thinking: bool = False,
    ) -> tuple[dict[str, torch.Tensor], transformers.GenerationConfig, bool]:
        if tools is not None and not isinstance(tools, list):
            raise ValueError("tools must be a list or None")
        if not isinstance(max_new_tokens, int) or isinstance(max_new_tokens, bool) or max_new_tokens < 1:
            raise ValueError("max_tokens must be a positive integer")
        if not isinstance(purpose, str) or not purpose.strip():
            raise ValueError("purpose must be a non-empty string")

        normalized = normalize_openai_messages(messages)
        has_tools = bool(tools)
        # Strict safety invariant: pref_adapter is forbidden whenever tools are present or purpose != "chat".
        effective_enable_pref = bool(enable_pref) and (purpose == "chat") and (not has_tools)

        prompt_text = _apply_chat_template_safe(
            self.tokenizer,
            normalized,
            tools=tools if has_tools else None,
            enable_thinking=enable_thinking,
            add_generation_prompt=True,
        )
        inputs = self.tokenizer(
            prompt_text,
            return_tensors="pt",
            add_special_tokens=False,
        )
        max_prompt_tokens = _resolve_max_prompt_tokens()
        inputs, _was_truncated, _orig_prompt_len = truncate_prompt_inputs(
            inputs,
            max_prompt_tokens,
        )
        inputs = inputs.to(self.device) if hasattr(inputs, "to") else {
            k: v.to(self.device) if isinstance(v, torch.Tensor) else v for k, v in inputs.items()
        }

        eos_ids = resolve_eos_token_ids(self.model, self.tokenizer)
        pad_token_id = (
            self.tokenizer.pad_token_id
            if self.tokenizer.pad_token_id is not None
            else self.tokenizer.eos_token_id
        )
        do_sample = float(temperature) > 0.0
        gen_kwargs: dict[str, Any] = {
            "max_new_tokens": max_new_tokens,
            "do_sample": do_sample,
            "num_beams": 1,
            "use_cache": True,
            "eos_token_id": eos_ids if eos_ids else None,
            "pad_token_id": pad_token_id,
        }
        if do_sample:
            gen_kwargs["temperature"] = float(temperature)
            if top_p is not None:
                gen_kwargs["top_p"] = float(top_p)
        cfg = transformers.GenerationConfig(**gen_kwargs)
        return inputs, cfg, effective_enable_pref

    def chat_completions_stream(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        max_new_tokens: int = 512,
        temperature: float = 0.0,
        top_p: float | None = None,
        enable_pref: bool = False,
        purpose: str = "chat",
        enable_continual: bool = True,
        enable_thinking: bool = False,
    ) -> Iterator[dict[str, Any]]:
        """Stream OpenAI-style chat completion events with `<tool_call>` and `<think>` separation.

        Runs `transformers.TextIteratorStreamer` inside `self._acquire_foreground()`
        on a worker thread so tokens stream genuinely as generated, while
        guaranteeing `self._assert_no_hooks_active()` on completion, error, or
        early client disconnect (generator close).
        """
        t0 = time.perf_counter()
        inputs, cfg, effective_enable_pref = self._prepare_completion_request(
            messages=messages,
            tools=tools,
            max_new_tokens=max_new_tokens,
            purpose=purpose,
            enable_pref=enable_pref,
            temperature=temperature,
            top_p=top_p,
            enable_thinking=enable_thinking,
        )
        prompt_tokens = int(inputs["input_ids"].shape[1])

        with self._acquire_foreground():
            ensure_cuda_vram(self.min_request_free_vram_mb, device_index=self.device_index)
            self._assert_no_hooks_active()

            streamer = TextIteratorStreamer(
                self.tokenizer,
                skip_prompt=True,
                skip_special_tokens=True,
            )
            stop_event = threading.Event()
            criteria = _EventStoppingCriteria(stop_event, prompt_len=prompt_tokens)
            worker_error: list[BaseException] = []
            state: dict[str, Any] = {
                "pref_active": False,
                "continual_active": False,
            }

            def _generate_worker() -> None:
                try:
                    with torch.inference_mode(), ExitStack() as stack:
                        if enable_continual and self.continual_adapter.is_loaded:
                            state["continual_active"] = bool(
                                stack.enter_context(
                                    self.continual_adapter.activate(self.model, enable=True)
                                )
                            )
                        if effective_enable_pref:
                            state["pref_active"] = bool(
                                stack.enter_context(
                                    self.pref_adapter.activate(
                                        self.model,
                                        purpose=purpose,
                                        enable=True,
                                    )
                                )
                            )
                        gen_extra: dict[str, Any] = {}
                        # Only ask for last-token logits during prefill on real HF models
                        # so 12 GB GPUs never materialize full-sequence fp32 logits.
                        if hasattr(self.model, "config") and getattr(self.model.config, "model_type", None):
                            gen_extra["logits_to_keep"] = 1
                        self.model.generate(
                            **inputs,
                            generation_config=cfg,
                            streamer=streamer,
                            stopping_criteria=StoppingCriteriaList([criteria]),
                            **gen_extra,
                        )
                except torch.cuda.OutOfMemoryError as exc:
                    worker_error.append(exc)
                    if torch.cuda.is_available():
                        try:
                            torch.cuda.empty_cache()
                        except Exception:  # noqa: BLE001
                            pass
                    try:
                        streamer.end()
                    except Exception:  # noqa: BLE001
                        pass
                except BaseException as exc:  # noqa: BLE001
                    worker_error.append(exc)
                    # Unblock streamer iterator so main thread observes the exception.
                    try:
                        streamer.end()
                    except Exception:  # noqa: BLE001
                        pass
                finally:
                    self._assert_no_hooks_active()

            worker = threading.Thread(target=_generate_worker, daemon=True)
            parser = ToolCallStreamParser()
            raw_chunks: list[str] = []
            emitted_tool_calls: list[dict[str, Any]] = []

            worker.start()
            try:
                for chunk in streamer:
                    if not chunk:
                        continue
                    raw_chunks.append(chunk)
                    safe_text, safe_reasoning, new_calls = parser.feed_with_reasoning(chunk)
                    if safe_reasoning and enable_thinking:
                        yield {"type": "reasoning", "delta": safe_reasoning}
                    if safe_text:
                        yield {"type": "content", "delta": safe_text}
                    if new_calls:
                        emitted_tool_calls.extend(new_calls)
                        yield {"type": "tool_calls", "tool_calls": new_calls}

                tail_text, tail_reasoning, tail_calls = parser.flush_with_reasoning()
                if tail_reasoning and enable_thinking:
                    yield {"type": "reasoning", "delta": tail_reasoning}
                if tail_text:
                    yield {"type": "content", "delta": tail_text}
                if tail_calls:
                    emitted_tool_calls.extend(tail_calls)
                    yield {"type": "tool_calls", "tool_calls": tail_calls}
            finally:
                stop_event.set()
                worker.join()
                self._assert_no_hooks_active()

            if worker_error:
                raise worker_error[0]

            completion_tokens = criteria.generated_tokens
            if completion_tokens == 0 and raw_chunks:
                completion_tokens = len(
                    self.tokenizer.encode("".join(raw_chunks), add_special_tokens=False)
                )
            finish_reason = "tool_calls" if emitted_tool_calls else "stop"
            latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            yield {
                "type": "done",
                "finish_reason": finish_reason,
                "usage": {
                    "prompt_tokens": prompt_tokens,
                    "completion_tokens": completion_tokens,
                    "total_tokens": prompt_tokens + completion_tokens,
                },
                "prefActive": bool(state["pref_active"]),
                "continualActive": bool(state["continual_active"]),
                "hooksActive": self.hooks_active_count(),
                "latencyMs": latency_ms,
            }

    def chat_completions(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        max_new_tokens: int = 512,
        temperature: float = 0.0,
        top_p: float | None = None,
        enable_pref: bool = False,
        purpose: str = "chat",
        enable_continual: bool = True,
        enable_thinking: bool = False,
    ) -> dict[str, Any]:
        """Non-streaming OpenAI chat completion using the same normalization & tool/think parser."""
        content_parts: list[str] = []
        reasoning_parts: list[str] = []
        tool_calls: list[dict[str, Any]] = []
        done_event: dict[str, Any] = {
            "finish_reason": "stop",
            "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
            "prefActive": False,
            "continualActive": False,
            "hooksActive": 0,
            "latencyMs": 0.0,
        }
        for ev in self.chat_completions_stream(
            messages,
            tools=tools,
            max_new_tokens=max_new_tokens,
            temperature=temperature,
            top_p=top_p,
            enable_pref=enable_pref,
            purpose=purpose,
            enable_continual=enable_continual,
            enable_thinking=enable_thinking,
        ):
            if ev["type"] == "content":
                content_parts.append(ev["delta"])
            elif ev["type"] == "reasoning":
                reasoning_parts.append(ev["delta"])
            elif ev["type"] == "tool_calls":
                tool_calls.extend(ev["tool_calls"])
            elif ev["type"] == "done":
                done_event = ev

        content_str = "".join(content_parts)
        reasoning_str = "".join(reasoning_parts)
        out: dict[str, Any] = {
            "content": content_str if (content_str or not tool_calls) else None,
            "tool_calls": tool_calls,
            "finish_reason": done_event["finish_reason"],
            "usage": done_event["usage"],
            "prefActive": done_event["prefActive"],
            "continualActive": done_event["continualActive"],
            "hooksActive": done_event["hooksActive"],
            "latencyMs": done_event["latencyMs"],
        }
        if reasoning_str:
            out["reasoning_content"] = reasoning_str
        return out
