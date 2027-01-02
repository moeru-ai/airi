"""Persistent verified trajectory pool with stratified CoT replay.

Supports 4 strata:
  - tool_verified: verified tool-call trajectories from real receipts
  - tool_risk_hard: verified refusals/clarifications/conflict guards
  - cot_reasoning: verified step-by-step math, logic, and coding CoT traces
  - general_chat: ordinary chat and format-adherence exemplars

Safety invariants:
  1. Verifier gate on ingest: unverified or failed trajectories are NEVER
     added to the positive SFT pool; failed rollouts carrying a rejected
     completion are routed into `preference_pairs` instead.
  2. Deterministic deduplication by normalized SHA-256(prompt + completion).
  3. Stratified window builder asserts `replay_ratio >= 0.50` and (when CoT
     replay is enabled) `cot_ratio >= 0.25`.
"""
from __future__ import annotations

import hashlib
import json
import random
import re
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

VALID_STRATA = ("tool_verified", "tool_risk_hard", "cot_reasoning", "general_chat")

_SENSITIVE_KEY_NAMES = frozenset({
    "api_key",
    "apikey",
    "access_token",
    "accesstoken",
    "auth_token",
    "authtoken",
    "refresh_token",
    "refreshtoken",
    "token",
    "password",
    "passwd",
    "secret",
    "client_secret",
    "clientsecret",
    "authorization",
    "cookie",
    "private_key",
    "privatekey",
    "credential",
    "credentials",
    "pending_write_lock",
    "pendingwritelock",
    "pending_write_locked",
    "pendingwritelocked",
    "write_lock",
    "writelock",
    "active_pending_write",
    "activependingwrite",
    "active_write_lock",
    "activewritelock",
    "pending_operation",
    "pendingoperation",
    "active_authorization",
    "activeauthorization",
})

_SECRET_STRING_PATTERNS = (
    re.compile(r"\bsk-[A-Za-z0-9_\-]{12,}"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9_]{12,}"),
    re.compile(r"\bhf_[A-Za-z0-9]{12,}"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"(?i)\bBearer\s+[A-Za-z0-9\-._~+/]+=*"),
    re.compile(
        r"(?i)\b(api[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|secret)\s*[:=]\s*['\"]?[^\s,;'\"]{4,}['\"]?"
    ),
)


def _redact_value(val: Any) -> tuple[Any, int, int]:
    """Recursively strip secret keys, active pending write locks, and token strings."""
    if isinstance(val, dict):
        cleaned: dict[str, Any] = {}
        key_drops = 0
        str_redacts = 0
        for k, v in val.items():
            norm_k = str(k).strip().lower()
            if norm_k in _SENSITIVE_KEY_NAMES or norm_k.endswith(("_api_key", "_secret", "_token", "_password", "_writelock", "_write_lock")):
                key_drops += 1
                continue
            cv, kd, sr = _redact_value(v)
            cleaned[k] = cv
            key_drops += kd
            str_redacts += sr
        return cleaned, key_drops, str_redacts
    if isinstance(val, list):
        out_list: list[Any] = []
        key_drops = 0
        str_redacts = 0
        for item in val:
            ci, kd, sr = _redact_value(item)
            out_list.append(ci)
            key_drops += kd
            str_redacts += sr
        return out_list, key_drops, str_redacts
    if isinstance(val, str):
        s = val
        count = 0
        for pat in _SECRET_STRING_PATTERNS:
            s, n = pat.subn("[REDACTED]", s)
            count += n
        return s, 0, count
    return val, 0, 0


def _norm_ws(text: str) -> str:
    return re.sub(r"\s+", " ", text.strip().lower())


def trajectory_fingerprint(user_message: str, completion: str) -> str:
    payload = f"{_norm_ws(user_message)}\0{_norm_ws(completion)}".encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


@dataclass
class PoolEntry:
    id: str
    stratum: str
    user_message: str
    completion: str
    verified: bool
    source: str
    messages: list[dict[str, Any]] = field(default_factory=list)
    use_tools: bool = True
    tool_schema_id: str = "default"
    gold: dict[str, Any] = field(default_factory=dict)
    metadata: dict[str, Any] = field(default_factory=dict)
    fingerprint: str = ""

    def __post_init__(self) -> None:
        if self.stratum not in VALID_STRATA:
            raise ValueError(f"Invalid stratum {self.stratum!r}; expected one of {VALID_STRATA}")
        if not self.fingerprint:
            self.fingerprint = trajectory_fingerprint(self.user_message, self.completion)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "stratum": self.stratum,
            "userMessage": self.user_message,
            "completion": self.completion,
            "verified": self.verified,
            "source": self.source,
            "messages": self.messages,
            "useTools": self.use_tools,
            "toolSchemaId": self.tool_schema_id,
            "gold": self.gold,
            "metadata": self.metadata,
            "fingerprint": self.fingerprint,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> PoolEntry:
        return cls(
            id=str(data["id"]),
            stratum=str(data["stratum"]),
            user_message=str(data["userMessage"]),
            completion=str(data["completion"]),
            verified=bool(data["verified"]),
            source=str(data.get("source", "unknown")),
            messages=list(data.get("messages", [])),
            use_tools=bool(data.get("useTools", True)),
            tool_schema_id=str(data.get("toolSchemaId", "default")),
            gold=dict(data.get("gold", {})),
            metadata=dict(data.get("metadata", {})),
            fingerprint=str(data.get("fingerprint", "")),
        )


class VerifiedTrajectoryPool:
    """JSONL-backed trajectory pool enforcing verifier gating & stratified replay."""

    def __init__(self, path: str | Path | None = None) -> None:
        self.path = Path(path) if path is not None else None
        self._positives: list[PoolEntry] = []
        self._seen_fp: set[str] = set()
        self.preference_pairs: list[dict[str, Any]] = []
        self.rejected_count: int = 0
        self.dedup_count: int = 0
        if self.path is not None and self.path.is_file():
            self.load(self.path)

    @property
    def positives(self) -> list[PoolEntry]:
        return list(self._positives)

    def stats(self) -> dict[str, Any]:
        counts = Counter(e.stratum for e in self._positives)
        return {
            "totalPositives": len(self._positives),
            "byStratum": {s: counts.get(s, 0) for s in VALID_STRATA},
            "preferencePairs": len(self.preference_pairs),
            "rejectedUnverified": self.rejected_count,
            "dedupSkipped": self.dedup_count,
        }

    def ingest(
        self,
        entry: PoolEntry | dict[str, Any],
        *,
        rejected_completion: str | None = None,
        failure_reason: str | None = None,
    ) -> str:
        """Ingest one trajectory. Returns 'added', 'dedup', 'routed_preference', or 'rejected'."""
        rec = entry if isinstance(entry, PoolEntry) else PoolEntry.from_dict(entry)
        if not rec.verified:
            self.rejected_count += 1
            if rejected_completion and rejected_completion.strip() and rec.completion.strip():
                self.preference_pairs.append({
                    "id": rec.id,
                    "stratum": rec.stratum,
                    "userMessage": rec.user_message,
                    "chosen": rec.completion,
                    "rejected": rejected_completion,
                    "reason": failure_reason or "unverified_rollout",
                    "messages": rec.messages,
                    "useTools": rec.use_tools,
                    "toolSchemaId": rec.tool_schema_id,
                })
                return "routed_preference"
            return "rejected"

        if rec.fingerprint in self._seen_fp:
            self.dedup_count += 1
            return "dedup"

        self._seen_fp.add(rec.fingerprint)
        self._positives.append(rec)
        return "added"

    def save(self, path: str | Path | None = None) -> Path:
        target = Path(path) if path is not None else self.path
        if target is None:
            raise ValueError("No path configured for VerifiedTrajectoryPool.save()")
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("w", encoding="utf-8") as f:
            for e in self._positives:
                f.write(json.dumps({"recordType": "positive", **e.to_dict()}, ensure_ascii=False) + "\n")
            for pair in self.preference_pairs:
                f.write(json.dumps({"recordType": "preference_pair", **pair}, ensure_ascii=False) + "\n")
        self.path = target
        return target

    def load(self, path: str | Path | None = None) -> None:
        target = Path(path) if path is not None else self.path
        if target is None or not target.is_file():
            raise FileNotFoundError(f"Pool file not found: {target}")
        self._positives.clear()
        self._seen_fp.clear()
        self.preference_pairs.clear()
        self.rejected_count = 0
        self.dedup_count = 0
        for line in target.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            row = json.loads(line)
            rtype = row.pop("recordType", "positive")
            if rtype == "preference_pair":
                self.preference_pairs.append(row)
            else:
                self.ingest(PoolEntry.from_dict(row))
        self.path = target

    def build_window_batch(
        self,
        new_tasks: list[PoolEntry | dict[str, Any]],
        *,
        replay_ratio: float = 0.55,
        cot_ratio: float = 0.35,
        include_cot: bool = True,
        seed: int = 42,
    ) -> dict[str, Any]:
        """Build a continual training window enforcing replay >= 50% and CoT >= 25%."""
        if replay_ratio < 0.50:
            raise ValueError(f"replay_ratio must be >= 0.50 (got {replay_ratio})")
        if include_cot and cot_ratio < 0.25:
            raise ValueError(f"cot_ratio must be >= 0.25 when include_cot=True (got {cot_ratio})")

        rng = random.Random(seed)
        normalized_new = [e if isinstance(e, PoolEntry) else PoolEntry.from_dict(e) for e in new_tasks]
        for e in normalized_new:
            if not e.verified:
                raise ValueError(f"Refusing unverified new task {e.id!r} in continual window")

        n_new = len(normalized_new)
        if n_new == 0:
            raise ValueError("new_tasks must be non-empty")

        new_fps = {e.fingerprint for e in normalized_new}
        candidates = [e for e in self._positives if e.fingerprint not in new_fps]

        # Compute minimum replay size so n_replay / (n_new + n_replay) >= replay_ratio
        n_replay_target = max(1, int((n_new * replay_ratio) / (1.0 - replay_ratio) + 0.999999))
        total_target = n_new + n_replay_target

        cot_pool = [e for e in candidates if e.stratum == "cot_reasoning"]
        other_pool = [e for e in candidates if e.stratum != "cot_reasoning"]
        rng.shuffle(cot_pool)
        rng.shuffle(other_pool)

        selected_replay: list[PoolEntry] = []
        if include_cot:
            n_cot_target = int(total_target * cot_ratio + 0.999999)
            if len(cot_pool) < n_cot_target:
                raise ValueError(
                    f"Insufficient cot_reasoning replay samples: need {n_cot_target}, have {len(cot_pool)}"
                )
            selected_replay.extend(cot_pool[:n_cot_target])
            rem = max(0, n_replay_target - len(selected_replay))
            if len(other_pool) < rem:
                raise ValueError(
                    f"Insufficient non-CoT replay samples: need {rem}, have {len(other_pool)}"
                )
            selected_replay.extend(other_pool[:rem])
        else:
            if len(other_pool) < n_replay_target:
                raise ValueError(
                    f"Insufficient non-CoT replay samples: need {n_replay_target}, have {len(other_pool)}"
                )
            selected_replay.extend(other_pool[:n_replay_target])

        batch = normalized_new + selected_replay
        rng.shuffle(batch)
        actual_replay = len(selected_replay) / len(batch)
        actual_cot = sum(1 for e in batch if e.stratum == "cot_reasoning") / len(batch)
        assert actual_replay >= 0.50, f"Replay ratio fell below 0.50: {actual_replay}"
        if include_cot:
            assert actual_cot >= 0.25, f"CoT ratio fell below 0.25: {actual_cot}"

        return {
            "items": [e.to_dict() for e in batch],
            "newCount": n_new,
            "replayCount": len(selected_replay),
            "totalCount": len(batch),
            "actualReplayRatio": round(actual_replay, 4),
            "actualCotRatio": round(actual_cot, 4),
            "byStratum": dict(sorted(Counter(e.stratum for e in batch).items())),
        }

    def export_migration_bundle(
        self,
        out_path: str | Path,
        *,
        redact_secrets: bool = True,
    ) -> dict[str, Any]:
        """Export portable JSONL + SHA-256 manifest, redacting secrets and write locks.

        If `out_path` ends with `.jsonl`, writes that file and a sibling
        `<stem>.manifest.json`. Otherwise treats `out_path` as a directory and
        writes `pool.jsonl` and `manifest.json` inside it.
        """
        target = Path(out_path)
        if target.suffix.lower() == ".jsonl":
            bundle_file = target
            manifest_file = target.with_suffix(".manifest.json")
        else:
            bundle_file = target / "pool.jsonl"
            manifest_file = target / "manifest.json"
        bundle_file.parent.mkdir(parents=True, exist_ok=True)

        redacted_keys = 0
        redacted_strings = 0
        positive_count = 0
        pref_count = 0
        stratum_counts: Counter[str] = Counter()

        with bundle_file.open("w", encoding="utf-8") as f:
            for e in self._positives:
                row: dict[str, Any] = {"recordType": "positive", **e.to_dict()}
                if redact_secrets:
                    row, kd, sr = _redact_value(row)
                    redacted_keys += kd
                    redacted_strings += sr
                f.write(json.dumps(row, ensure_ascii=False) + "\n")
                positive_count += 1
                stratum_counts[e.stratum] += 1
            for pair in self.preference_pairs:
                row = {"recordType": "preference_pair", **pair}
                if redact_secrets:
                    row, kd, sr = _redact_value(row)
                    redacted_keys += kd
                    redacted_strings += sr
                f.write(json.dumps(row, ensure_ascii=False) + "\n")
                pref_count += 1

        with bundle_file.open("rb") as f:
            jsonl_sha256 = hashlib.file_digest(f, "sha256").hexdigest()

        manifest = {
            "schemaVersion": "1.0",
            "bundlePath": str(bundle_file),
            "manifestPath": str(manifest_file),
            "jsonlSha256": jsonl_sha256,
            "recordCount": positive_count + pref_count,
            "positiveCount": positive_count,
            "preferencePairCount": pref_count,
            "redactSecrets": bool(redact_secrets),
            "redactedKeyCount": redacted_keys,
            "redactedStringCount": redacted_strings,
            "byStratum": {s: stratum_counts.get(s, 0) for s in VALID_STRATA},
        }
        manifest_file.write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        return manifest
