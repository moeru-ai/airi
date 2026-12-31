"""HTTP server exposing the GPU-only Qwen2.5-3B-Instruct + LoReFT runtime."""

from __future__ import annotations

import argparse
import json
import signal
import sys
import tempfile
import time
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import torch

from gpu_guard import GpuRequiredError, InsufficientVramError, detect_hardware_tier
from loreft_runtime import (
    DEFAULT_MIN_FREE_VRAM_MB,
    MIN_REQUEST_FREE_VRAM_MB,
    LoReFTRuntime,
)
from model_profiles import (
    DEFAULT_MODEL_PROFILE_ID,
    L4_MERGED_PROFILE_ID,
    get_model_profile,
    list_profiles,
    resolve_default_model_path,
)

if not __debug__:
    raise RuntimeError("GPU server assertions must remain active; do not run Python with -O")

DEFAULT_MODEL_PATH = resolve_default_model_path()
DEFAULT_ADAPTER_PATH = ""
DEFAULT_PROFILE_NAME = ""
MAX_REQUEST_BYTES = 4 * 1024 * 1024


class _BadRequestError(ValueError):
    """Raised when an HTTP request body is missing or malformed."""


class OpenModelHTTPServer(ThreadingHTTPServer):
    """Threaded HTTP server carrying a shared GPU-only LoReFT runtime."""

    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        server_address: tuple[str, int],
        runtime: LoReFTRuntime,
    ) -> None:
        self.runtime = runtime
        super().__init__(server_address, OpenModelRequestHandler)


class OpenModelRequestHandler(BaseHTTPRequestHandler):
    """HTTP request handler for /health and /v1/* endpoints."""

    server: OpenModelHTTPServer
    protocol_version = "HTTP/1.1"

    def _add_cors_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "*")

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        raw = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self._add_cors_headers()
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        self.wfile.write(raw)

    def _begin_sse(self) -> None:
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Accel-Buffering", "no")
        self._add_cors_headers()
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

    def _write_sse_data(self, data: str | dict[str, Any]) -> None:
        payload = data if isinstance(data, str) else json.dumps(data, ensure_ascii=False)
        self.wfile.write(f"data: {payload}\n\n".encode("utf-8"))
        self.wfile.flush()

    def do_OPTIONS(self) -> None:
        self.send_response(HTTPStatus.NO_CONTENT)
        self._add_cors_headers()
        self.send_header("Content-Length", "0")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

    def _read_json_body(self, *, allow_empty: bool = False) -> dict[str, Any]:
        length_header = self.headers.get("Content-Length")
        if length_header is None:
            if allow_empty:
                return {}
            raise _BadRequestError("Missing Content-Length header")
        try:
            content_length = int(length_header)
        except ValueError as exc:
            raise _BadRequestError("Invalid Content-Length header") from exc
        if content_length < 0 or content_length > MAX_REQUEST_BYTES:
            raise _BadRequestError(f"Invalid Content-Length: {content_length}")
        if content_length == 0:
            if allow_empty:
                return {}
            raise _BadRequestError("Request body must not be empty")

        body_bytes = self.rfile.read(content_length)
        try:
            parsed = json.loads(body_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise _BadRequestError(f"Malformed JSON body: {exc}") from exc
        if not isinstance(parsed, dict):
            raise _BadRequestError("JSON request body must be an object")
        return parsed

    def _handle_exception(self, exc: Exception) -> None:
        if isinstance(exc, (_BadRequestError, ValueError, FileNotFoundError)):
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
        elif isinstance(exc, (InsufficientVramError, GpuRequiredError)):
            self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"ok": False, "error": str(exc)})
        else:
            self._send_json(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                {"ok": False, "error": f"{type(exc).__name__}: {exc}"},
            )

    def do_GET(self) -> None:
        path = self.path.split("?", 1)[0]
        try:
            if path == "/health":
                health = dict(self.server.runtime.health())
                health.setdefault("adapter_mode", getattr(self.server.runtime, "adapter_mode", "none"))
                health.setdefault("prefLoaded", False)
                health.setdefault("hooksActive", 0)
                self._send_json(HTTPStatus.OK, health)
                return
            if path == "/v1/hardware-tier":
                tier_info = detect_hardware_tier()
                self._send_json(HTTPStatus.OK, {"ok": True, **tier_info})
                return
            if path == "/v1/models":
                active_profile = getattr(
                    getattr(self.server.runtime, "model_profile", None),
                    "profile_id",
                    L4_MERGED_PROFILE_ID,
                )
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "object": "list",
                        "data": [
                            {
                                "id": active_profile,
                                "object": "model",
                                "owned_by": "airi-open-local",
                            }
                        ],
                    },
                )
                return
            if path == "/v1/pref/status":
                status = self.server.runtime.pref_status()
                self._send_json(HTTPStatus.OK, status)
                return
            if path == "/v1/profiles":
                active_profile = getattr(
                    getattr(self.server.runtime, "model_profile", None),
                    "profile_id",
                    L4_MERGED_PROFILE_ID,
                )
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "ok": True,
                        "activeProfile": active_profile,
                        "adapter_mode": getattr(self.server.runtime, "adapter_mode", "none"),
                        "profiles": list_profiles(),
                    },
                )
                return
            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": f"Unknown route: {path}"})
        except Exception as exc:  # noqa: BLE001
            self._handle_exception(exc)

    def do_POST(self) -> None:
        path = self.path.split("?", 1)[0]
        runtime = self.server.runtime
        try:
            if path == "/v1/propose":
                body = self._read_json_body()
                system_prompt = body.get("systemPrompt", body.get("system_prompt", ""))
                user_prompt = body.get("userPrompt", body.get("user_prompt"))
                allowed_keys = body.get("allowedKeys", body.get("allowed_keys"))
                enable_intervention = body.get(
                    "enableIntervention",
                    body.get("enable_intervention", True),
                )
                purpose = body.get("purpose", "action_selection")
                max_new_tokens = body.get("maxNewTokens", body.get("max_new_tokens", 6))

                if not isinstance(system_prompt, str):
                    raise _BadRequestError("systemPrompt must be a string")
                if not isinstance(user_prompt, str) or not user_prompt.strip():
                    raise _BadRequestError("userPrompt must be a non-empty string")
                if not isinstance(allowed_keys, list):
                    raise _BadRequestError("allowedKeys must be a list")
                if not isinstance(enable_intervention, bool):
                    raise _BadRequestError("enableIntervention must be a boolean")
                if not isinstance(purpose, str):
                    raise _BadRequestError("purpose must be a string")
                if not isinstance(max_new_tokens, int) or isinstance(max_new_tokens, bool):
                    raise _BadRequestError("maxNewTokens must be an integer")

                result = runtime.propose(
                    system_prompt=system_prompt,
                    user_prompt=user_prompt,
                    allowed_keys=allowed_keys,
                    enable_intervention=enable_intervention,
                    purpose=purpose,
                    max_new_tokens=max_new_tokens,
                )
                self._send_json(HTTPStatus.OK, result)
                return

            if path == "/v1/chat":
                body = self._read_json_body()
                messages = body.get("messages")
                max_new_tokens = body.get("maxNewTokens", body.get("max_new_tokens", 48))
                enable_pref = body.get(
                    "enablePrefAdapter",
                    body.get("enable_pref_adapter", body.get("enablePref", False)),
                )
                if not isinstance(max_new_tokens, int) or isinstance(max_new_tokens, bool):
                    raise _BadRequestError("maxNewTokens must be an integer")
                if not isinstance(enable_pref, bool):
                    raise _BadRequestError("enablePrefAdapter must be a boolean")
                result = runtime.chat(
                    messages=messages,
                    max_new_tokens=max_new_tokens,
                    enable_pref=enable_pref,
                )
                self._send_json(HTTPStatus.OK, result)
                return

            if path == "/v1/chat/completions":
                body = self._read_json_body()
                messages = body.get("messages")
                tools = body.get("tools")
                stream = body.get("stream", False)
                stream_options = body.get("stream_options")
                purpose = body.get("purpose", "chat")
                max_tokens = body.get(
                    "max_tokens",
                    body.get(
                        "max_completion_tokens",
                        body.get("maxNewTokens", body.get("max_new_tokens", 512)),
                    ),
                )
                temperature = body.get("temperature", 0.0)
                top_p = body.get("top_p")
                model_req = body.get("model")

                if not isinstance(messages, list) or len(messages) == 0:
                    raise _BadRequestError("messages must be a non-empty list")
                if tools is not None and not isinstance(tools, list):
                    raise _BadRequestError("tools must be a list if provided")
                if not isinstance(stream, bool):
                    raise _BadRequestError("stream must be a boolean")
                if stream_options is not None and not isinstance(stream_options, dict):
                    raise _BadRequestError("stream_options must be an object if provided")
                if not isinstance(purpose, str) or not purpose.strip():
                    raise _BadRequestError("purpose must be a non-empty string")
                if not isinstance(max_tokens, int) or isinstance(max_tokens, bool) or max_tokens < 1:
                    raise _BadRequestError("max_tokens must be a positive integer")
                if not isinstance(temperature, (int, float)) or isinstance(temperature, bool) or temperature < 0:
                    raise _BadRequestError("temperature must be a non-negative number")
                if top_p is not None and (not isinstance(top_p, (int, float)) or isinstance(top_p, bool)):
                    raise _BadRequestError("top_p must be a number if provided")

                if any(k in body for k in ("enablePrefAdapter", "enable_pref_adapter", "enablePref")):
                    raw_pref = body.get(
                        "enablePrefAdapter",
                        body.get("enable_pref_adapter", body.get("enablePref", False)),
                    )
                    if not isinstance(raw_pref, bool):
                        raise _BadRequestError("enablePrefAdapter must be a boolean")
                    enable_pref_req = raw_pref
                else:
                    pref_header = (self.headers.get("X-Airi-Enable-Pref") or "").strip().lower()
                    enable_pref_req = pref_header in ("true", "1", "yes")

                # Strict safety invariant: force enable_pref=False whenever tools is non-empty or purpose != "chat".
                effective_enable_pref = bool(enable_pref_req) and (purpose == "chat") and (not bool(tools))
                if any(k in body for k in ("enableThinking", "enable_thinking")):
                    raw_think = body.get("enableThinking", body.get("enable_thinking", False))
                    if not isinstance(raw_think, bool):
                        raise _BadRequestError("enableThinking must be a boolean")
                    enable_thinking = raw_think
                else:
                    think_header = (self.headers.get("X-Airi-Enable-Thinking") or "").strip().lower()
                    enable_thinking = think_header in ("true", "1", "yes")
                include_usage = bool((stream_options or {}).get("include_usage", False))

                active_profile = getattr(
                    getattr(runtime, "model_profile", None),
                    "profile_id",
                    L4_MERGED_PROFILE_ID,
                )
                model_id = model_req if isinstance(model_req, str) and model_req.strip() else active_profile
                completion_id = f"chatcmpl-{uuid.uuid4().hex[:24]}"
                created = int(time.time())

                if not stream:
                    result = runtime.chat_completions(
                        messages=messages,
                        tools=tools,
                        max_new_tokens=max_tokens,
                        temperature=float(temperature),
                        top_p=float(top_p) if top_p is not None else None,
                        enable_pref=effective_enable_pref,
                        purpose=purpose,
                        enable_thinking=enable_thinking,
                    )
                    assistant_msg: dict[str, Any] = {
                        "role": "assistant",
                        "content": result.get("content"),
                    }
                    if result.get("reasoning_content"):
                        assistant_msg["reasoning_content"] = result["reasoning_content"]
                    tool_calls = result.get("tool_calls") or []
                    if tool_calls:
                        assistant_msg["tool_calls"] = tool_calls
                    finish_reason = result.get("finish_reason") or ("tool_calls" if tool_calls else "stop")
                    payload: dict[str, Any] = {
                        "id": completion_id,
                        "object": "chat.completion",
                        "created": created,
                        "model": model_id,
                        "choices": [
                            {
                                "index": 0,
                                "message": assistant_msg,
                                "finish_reason": finish_reason,
                            }
                        ],
                        "usage": result.get(
                            "usage",
                            {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
                        ),
                        "prefActive": bool(result.get("prefActive", False)),
                        "continualActive": bool(result.get("continualActive", False)),
                        "hooksActive": int(result.get("hooksActive", 0)),
                    }
                    self._send_json(HTTPStatus.OK, payload)
                    return

                sse_started = False
                event_iter = runtime.chat_completions_stream(
                    messages=messages,
                    tools=tools,
                    max_new_tokens=max_tokens,
                    temperature=float(temperature),
                    top_p=float(top_p) if top_p is not None else None,
                    enable_pref=effective_enable_pref,
                    purpose=purpose,
                    enable_thinking=enable_thinking,
                )
                try:
                    self._begin_sse()
                    sse_started = True
                    # Emit initial assistant role chunk.
                    self._write_sse_data(
                        {
                            "id": completion_id,
                            "object": "chat.completion.chunk",
                            "created": created,
                            "model": model_id,
                            "choices": [
                                {
                                    "index": 0,
                                    "delta": {"role": "assistant", "content": ""},
                                    "finish_reason": None,
                                }
                            ],
                        }
                    )
                    tool_call_index = 0
                    for ev in event_iter:
                        etype = ev.get("type")
                        if etype == "reasoning":
                            self._write_sse_data(
                                {
                                    "id": completion_id,
                                    "object": "chat.completion.chunk",
                                    "created": created,
                                    "model": model_id,
                                    "choices": [
                                        {
                                            "index": 0,
                                            "delta": {"reasoning_content": ev["delta"]},
                                            "finish_reason": None,
                                        }
                                    ],
                                }
                            )
                        elif etype == "content":
                            self._write_sse_data(
                                {
                                    "id": completion_id,
                                    "object": "chat.completion.chunk",
                                    "created": created,
                                    "model": model_id,
                                    "choices": [
                                        {
                                            "index": 0,
                                            "delta": {"content": ev["delta"]},
                                            "finish_reason": None,
                                        }
                                    ],
                                }
                            )
                        elif etype == "tool_calls":
                            delta_calls = []
                            for tc in ev.get("tool_calls", []):
                                delta_calls.append(
                                    {
                                        "index": tool_call_index,
                                        "id": tc["id"],
                                        "type": "function",
                                        "function": {
                                            "name": tc["function"]["name"],
                                            "arguments": tc["function"]["arguments"],
                                        },
                                    }
                                )
                                tool_call_index += 1
                            self._write_sse_data(
                                {
                                    "id": completion_id,
                                    "object": "chat.completion.chunk",
                                    "created": created,
                                    "model": model_id,
                                    "choices": [
                                        {
                                            "index": 0,
                                            "delta": {"tool_calls": delta_calls},
                                            "finish_reason": None,
                                        }
                                    ],
                                }
                            )
                        elif etype == "done":
                            self._write_sse_data(
                                {
                                    "id": completion_id,
                                    "object": "chat.completion.chunk",
                                    "created": created,
                                    "model": model_id,
                                    "choices": [
                                        {
                                            "index": 0,
                                            "delta": {},
                                            "finish_reason": ev.get("finish_reason", "stop"),
                                        }
                                    ],
                                }
                            )
                            if include_usage:
                                self._write_sse_data(
                                    {
                                        "id": completion_id,
                                        "object": "chat.completion.chunk",
                                        "created": created,
                                        "model": model_id,
                                        "choices": [],
                                        "usage": ev.get(
                                            "usage",
                                            {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
                                        ),
                                    }
                                )
                    self._write_sse_data("[DONE]")
                except (BrokenPipeError, ConnectionResetError, OSError):
                    pass
                except Exception as exc:  # noqa: BLE001
                    if not sse_started:
                        raise
                    sys.stderr.write(
                        f"[open-model-inference] SSE stream error: {type(exc).__name__}: {exc}\n"
                    )
                    sys.stderr.flush()
                    try:
                        self._write_sse_data(
                            {
                                "error": {
                                    "message": f"{type(exc).__name__}: {exc}",
                                    "type": type(exc).__name__,
                                }
                            }
                        )
                        self._write_sse_data("[DONE]")
                    except (BrokenPipeError, ConnectionResetError, OSError):
                        pass
                finally:
                    if hasattr(event_iter, "close"):
                        event_iter.close()
                return

            if path == "/v1/chat/tools":
                body = self._read_json_body()
                messages = body.get("messages")
                tools = body.get("tools")
                max_new_tokens = body.get("maxNewTokens", body.get("max_new_tokens", 192))
                purpose = body.get("purpose", "chat")
                enable_pref = body.get(
                    "enablePrefAdapter",
                    body.get("enable_pref_adapter", body.get("enablePref", False)),
                )
                if not isinstance(messages, list) or len(messages) == 0:
                    raise _BadRequestError("messages must be a non-empty list")
                if tools is not None and not isinstance(tools, list):
                    raise _BadRequestError("tools must be a list if provided")
                if not isinstance(max_new_tokens, int) or isinstance(max_new_tokens, bool):
                    raise _BadRequestError("maxNewTokens must be an integer")
                if not isinstance(purpose, str) or not purpose.strip():
                    raise _BadRequestError("purpose must be a non-empty string")
                if not isinstance(enable_pref, bool):
                    raise _BadRequestError("enablePrefAdapter must be a boolean")
                effective_enable_pref = enable_pref if purpose == "chat" else False
                result = runtime.chat_with_tools(
                    messages=messages,
                    tools=tools,
                    max_new_tokens=max_new_tokens,
                    enable_pref=effective_enable_pref,
                    purpose=purpose,
                )
                self._send_json(HTTPStatus.OK, result)
                return

            if path == "/v1/pref/load":
                body = self._read_json_body()
                delta_path = body.get("deltaPath", body.get("delta_path", body.get("path")))
                manifest_obj = body.get("manifest")
                manifest_path = body.get("manifestPath", body.get("manifest_path"))
                allow_vetoed = body.get(
                    "allowVetoedForTest",
                    body.get("allow_vetoed_for_test", False),
                )
                if not isinstance(delta_path, str) or not delta_path.strip():
                    raise _BadRequestError("deltaPath (or path) must be a non-empty string")
                if not isinstance(allow_vetoed, bool):
                    raise _BadRequestError("allowVetoedForTest must be a boolean")
                if manifest_obj is not None:
                    if not isinstance(manifest_obj, dict):
                        raise _BadRequestError("manifest must be a JSON object if provided")
                    manifest_arg: dict[str, Any] | str = manifest_obj
                elif isinstance(manifest_path, str) and manifest_path.strip():
                    manifest_arg = manifest_path
                else:
                    raise _BadRequestError("manifest or manifestPath must be provided")
                result = runtime.load_pref_adapter(
                    delta_path,
                    manifest_arg,
                    allow_vetoed_for_test=allow_vetoed,
                )
                self._send_json(HTTPStatus.OK, result)
                return

            if path == "/v1/pref/unload":
                self._read_json_body(allow_empty=True)
                result = runtime.unload_pref_adapter()
                self._send_json(HTTPStatus.OK, result)
                return

            if path == "/v1/compact":
                body = self._read_json_body()
                raw_text = body.get("prefixText", body.get("prefix_text"))
                raw_items = body.get("prefixItems", body.get("prefix_items"))
                max_new_tokens = body.get("maxNewTokens", body.get("max_new_tokens", 96))
                if not isinstance(max_new_tokens, int) or isinstance(max_new_tokens, bool):
                    raise _BadRequestError("maxNewTokens must be an integer")

                prefix_text: str | None = None
                if raw_text is not None:
                    if not isinstance(raw_text, str) or not raw_text.strip():
                        raise _BadRequestError("prefixText must be a non-empty string")
                    prefix_text = raw_text
                elif raw_items is not None:
                    if not isinstance(raw_items, list) or not all(isinstance(x, str) for x in raw_items):
                        raise _BadRequestError("prefixItems must be a list of strings")
                    joined = "\n".join(raw_items)
                    if not joined.strip():
                        raise _BadRequestError("prefixItems must contain non-empty text")
                    prefix_text = joined
                else:
                    raise _BadRequestError("prefixText or prefixItems must be provided and non-empty")

                result = runtime.compact(prefix_text=prefix_text, max_new_tokens=max_new_tokens)
                self._send_json(HTTPStatus.OK, result)
                return

            if path == "/v1/adapters/load":
                body = self._read_json_body()
                adapter_path = body.get("path")
                profile = body.get("profile", body.get("profileName"))
                if not isinstance(adapter_path, str) or not adapter_path.strip():
                    raise _BadRequestError("path must be a non-empty string")
                if profile is not None and not isinstance(profile, str):
                    raise _BadRequestError("profile must be a string if provided")
                result = runtime.load_adapter(adapter_path, profile_name=profile)
                self._send_json(HTTPStatus.OK, result)
                return

            if path == "/v1/adapters/unload":
                self._read_json_body(allow_empty=True)
                result = runtime.unload_adapter()
                self._send_json(HTTPStatus.OK, result)
                return

            if path == "/v1/continual/update":
                body = self._read_json_body()
                profile = getattr(runtime, "model_profile", None)
                profile_id = getattr(profile, "profile_id", L4_MERGED_PROFILE_ID)
                target_layers = getattr(profile, "target_layers_1idx", [])
                rank = int(getattr(profile, "rank", 0) or 0)
                method = body.get("method")
                if method is not None and not isinstance(method, str):
                    raise _BadRequestError("method must be a string if provided")
                method_norm = method.strip().lower() if isinstance(method, str) else ""

                is_l4_non_loreft = (
                    not target_layers
                    or rank <= 0
                    or getattr(runtime, "adapter_mode", "") == "lora_pref_only"
                    or profile_id == L4_MERGED_PROFILE_ID
                )
                if is_l4_non_loreft and method_norm == "loreft":
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {
                            "ok": False,
                            "gatePassed": False,
                            "reasons": ["unsupported_profile_for_loreft_update"],
                            "error": (
                                f"Profile '{profile_id}' does not support in-place LoReFT updates; "
                                "omit method='loreft' to run continual capability LoRA instead."
                            ),
                        },
                    )
                    return

                train_samples = body.get("trainSamples", body.get("train_samples"))
                eval_samples = body.get("evalSamples", body.get("eval_samples"))
                if (
                    not isinstance(train_samples, list)
                    or len(train_samples) == 0
                    or not isinstance(eval_samples, list)
                    or len(eval_samples) == 0
                ):
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {
                            "ok": False,
                            "gatePassed": False,
                            "reasons": ["missing_train_or_eval_samples"],
                            "error": "trainSamples and evalSamples must be non-empty lists.",
                        },
                    )
                    return

                chat_samples = body.get("chatSamples", body.get("chat_samples"))
                anti_syc_samples = body.get("antiSycSamples", body.get("anti_syc_samples"))
                replay_ratio = body.get("replayRatio", body.get("replay_ratio", 0.5))
                epochs = body.get("epochs", 4 if is_l4_non_loreft else 6)
                lr = body.get("lr", 2e-4 if is_l4_non_loreft else 5e-4)
                accum_steps = body.get("accumSteps", body.get("accum_steps", 4))
                grad_clip = body.get("gradClip", body.get("grad_clip", 1.0))
                kl_coef = body.get("klCoef", body.get("kl_coef", 0.25))
                min_margin_ratio = body.get("minMarginRatio", body.get("min_margin_ratio", 0.55))
                rank = body.get("rank")
                alpha = body.get("alpha")
                target_modules = body.get("targetModules", body.get("target_modules"))
                max_layers = body.get("maxLayers", body.get("max_layers", 8))
                output_dir = body.get("outputDir", body.get("output_dir"))
                init_adapter_path = body.get("initAdapterPath", body.get("init_adapter_path"))
                export_bundle_dir = body.get("exportBundleDir", body.get("export_bundle_dir"))
                export_gguf_lora = body.get("exportGgufLora", body.get("export_gguf_lora", True))
                convert_lora_script = body.get("convertLoraScript", body.get("convert_lora_script"))
                candidate_profile_name = body.get(
                    "candidateProfileName",
                    body.get("candidate_profile_name"),
                )
                seed = body.get("seed", 0)

                if rank is not None and (not isinstance(rank, int) or isinstance(rank, bool) or rank < 1):
                    raise _BadRequestError("rank must be a positive integer if provided")
                if alpha is not None and (not isinstance(alpha, int) or isinstance(alpha, bool) or alpha < 1):
                    raise _BadRequestError("alpha must be a positive integer if provided")
                if target_modules is not None and (
                    not isinstance(target_modules, list)
                    or not target_modules
                    or not all(isinstance(m, str) for m in target_modules)
                ):
                    raise _BadRequestError("targetModules must be a non-empty list of strings if provided")
                if not isinstance(max_layers, int) or isinstance(max_layers, bool) or max_layers < 1:
                    raise _BadRequestError("maxLayers must be a positive integer")
                if output_dir is not None and not isinstance(output_dir, str):
                    raise _BadRequestError("outputDir must be a string if provided")
                if init_adapter_path is not None and not isinstance(init_adapter_path, str):
                    raise _BadRequestError("initAdapterPath must be a string if provided")
                if export_bundle_dir is not None and not isinstance(export_bundle_dir, str):
                    raise _BadRequestError("exportBundleDir must be a string if provided")
                if not isinstance(export_gguf_lora, bool):
                    raise _BadRequestError("exportGgufLora must be a boolean if provided")
                if convert_lora_script is not None and not isinstance(convert_lora_script, str):
                    raise _BadRequestError("convertLoraScript must be a string if provided")
                if candidate_profile_name is not None and not isinstance(candidate_profile_name, str):
                    raise _BadRequestError("candidateProfileName must be a string if provided")

                if is_l4_non_loreft:
                    from continual_lora import CONTINUAL_RANK, run_continual_lora_update

                    with runtime._acquire_foreground():
                        result = run_continual_lora_update(
                            runtime,
                            train_samples=train_samples,
                            eval_samples=eval_samples,
                            anti_syc_samples=anti_syc_samples,
                            chat_samples=chat_samples,
                            replay_ratio=replay_ratio,
                            epochs=epochs,
                            lr=lr,
                            accum_steps=accum_steps,
                            grad_clip=grad_clip,
                            kl_coef=kl_coef,
                            min_margin_ratio=min_margin_ratio,
                            rank=rank if rank is not None else CONTINUAL_RANK,
                            alpha=alpha,
                            target_modules=target_modules,
                            max_layers=max_layers,
                            output_dir=output_dir,
                            init_adapter_path=init_adapter_path,
                            export_bundle_dir=export_bundle_dir,
                            export_gguf_lora=export_gguf_lora,
                            convert_lora_script=convert_lora_script,
                            seed=seed,
                            _lock_held=True,
                        )
                    self._send_json(HTTPStatus.OK, result)
                    return

                from continual_pipeline import run_continual_update

                with runtime._acquire_foreground():
                    result = run_continual_update(
                        runtime,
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
                        _lock_held=True,
                    )
                self._send_json(HTTPStatus.OK, result)
                return

            if path == "/v1/continual/export":
                body = self._read_json_body(allow_empty=True)
                pool_path = body.get("poolPath", body.get("pool_path"))
                entries = body.get("entries")
                train_samples = body.get("trainSamples", body.get("train_samples"))
                out_path = body.get(
                    "outPath",
                    body.get("out_path", body.get("outputDir", body.get("output_dir"))),
                )
                redact_secrets = body.get("redactSecrets", body.get("redact_secrets", True))

                if pool_path is not None and not isinstance(pool_path, str):
                    raise _BadRequestError("poolPath must be a string if provided")
                if entries is not None and not isinstance(entries, list):
                    raise _BadRequestError("entries must be a list if provided")
                if train_samples is not None and not isinstance(train_samples, list):
                    raise _BadRequestError("trainSamples must be a list if provided")
                if out_path is not None and not isinstance(out_path, str):
                    raise _BadRequestError("outPath/outputDir must be a string if provided")
                if not isinstance(redact_secrets, bool):
                    raise _BadRequestError("redactSecrets must be a boolean")

                if not out_path:
                    export_root = Path(__file__).resolve().parent / ".continual_exports"
                    export_root.mkdir(parents=True, exist_ok=True)
                    out_path = tempfile.mkdtemp(prefix="bundle_", dir=str(export_root))

                from continual_lora import export_verified_trajectory_bundle

                manifest = export_verified_trajectory_bundle(
                    out_path,
                    pool_path=pool_path,
                    entries=entries,
                    train_samples=train_samples,
                    redact_secrets=redact_secrets,
                )
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "ok": True,
                        "bundlePath": manifest["bundlePath"],
                        "manifestPath": manifest["manifestPath"],
                        "manifest": manifest,
                    },
                )
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": f"Unknown route: {path}"})
        except Exception as exc:  # noqa: BLE001
            self._handle_exception(exc)

    def log_message(self, format: str, *args: Any) -> None:
        # Route HTTP access logs strictly to stderr so stdout only contains the ready JSON handshake.
        sys.stderr.write(f"[open-model-inference] {self.address_string()} - {format % args}\n")
        sys.stderr.flush()


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="GPU-only Qwen2.5-3B-Instruct + on-demand LoReFT HTTP inference server",
    )
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=0, help="Bind port (default: 0 ephemeral)")
    parser.add_argument(
        "--model",
        default=DEFAULT_MODEL_PATH,
        help="Local BF16 model directory (auto-resolves L4 T4 -> L4 T3 -> base 3B)",
    )
    parser.add_argument(
        "--adapter",
        default=DEFAULT_ADAPTER_PATH,
        help="Optional LoReFT .safetensors path (default: empty — standalone L4 BF16)",
    )
    parser.add_argument(
        "--profile",
        default=DEFAULT_PROFILE_NAME,
        help="Optional legacy LoReFT adapter profile label (default: empty)",
    )
    parser.add_argument(
        "--model-profile",
        default=None,
        help="Registered model profile ID (default: qwen2.5-3b-l4-merged when --adapter is empty)",
    )
    parser.add_argument(
        "--min-free-vram-mb",
        type=int,
        default=None,
        help="Minimum physical free CUDA VRAM in MiB required before loading model (defaults to profile requirement)",
    )
    parser.add_argument(
        "--min-request-free-vram-mb",
        type=int,
        default=MIN_REQUEST_FREE_VRAM_MB,
        help="Minimum physical free CUDA VRAM headroom in MiB before each request",
    )
    parser.add_argument(
        "--device-index",
        type=int,
        default=0,
        help="CUDA device index (default: 0)",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    adapter_arg = args.adapter.strip() if isinstance(args.adapter, str) else ""
    adapter_path = adapter_arg if adapter_arg and adapter_arg.lower() != "none" else None
    profile_arg = args.profile.strip() if isinstance(args.profile, str) and args.profile.strip() else None

    model_profile_id = (
        args.model_profile
        if args.model_profile is not None
        else (DEFAULT_MODEL_PROFILE_ID if adapter_path is not None else L4_MERGED_PROFILE_ID)
    )
    profile_obj = get_model_profile(model_profile_id)
    adapter_mode = "loreft" if adapter_path is not None else "none"
    min_free_vram_mb = (
        args.min_free_vram_mb
        if args.min_free_vram_mb is not None
        else max(DEFAULT_MIN_FREE_VRAM_MB, profile_obj.min_free_vram_mb)
        if model_profile_id in (DEFAULT_MODEL_PROFILE_ID, L4_MERGED_PROFILE_ID)
        else profile_obj.min_free_vram_mb
    )
    runtime = LoReFTRuntime(
        model_path=args.model,
        adapter_path=adapter_path,
        profile_name=profile_arg,
        min_free_vram_mb=min_free_vram_mb,
        min_request_free_vram_mb=args.min_request_free_vram_mb,
        device_index=args.device_index,
        model_profile=profile_obj,
        adapter_mode=adapter_mode,
    )

    httpd = OpenModelHTTPServer((args.host, args.port), runtime)
    bound_host, bound_port = httpd.server_address[:2]
    health = runtime.health()

    def _request_shutdown(_signum: int, _frame: Any) -> None:
        raise KeyboardInterrupt

    signal.signal(signal.SIGINT, _request_shutdown)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _request_shutdown)

    ready_payload = {
        "ready": True,
        "host": bound_host,
        "port": bound_port,
        "gpu": health["gpu"],
        "modelPath": health["modelPath"],
        "modelProfile": health["modelProfile"],
        "adapter_mode": health.get("adapter_mode", runtime.adapter_mode),
        "prefLoaded": health.get("prefLoaded", False),
        "hooksActive": health.get("hooksActive", 0),
        "allParamsOnCuda": health["allParamsOnCuda"],
        "vramFreeMb": health["vramFreeMb"],
    }
    sys.stdout.write(json.dumps(ready_payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()

    try:
        httpd.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
        del runtime
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
