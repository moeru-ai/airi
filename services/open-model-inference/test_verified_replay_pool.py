from __future__ import annotations

import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from verified_replay_pool import PoolEntry, VerifiedTrajectoryPool


class TestVerifiedTrajectoryPool(unittest.TestCase):
    def test_rejects_unverified_and_routes_preference_pairs(self) -> None:
        pool = VerifiedTrajectoryPool()
        r1 = pool.ingest(
            PoolEntry(id="bad_1", stratum="tool_risk_hard", user_message="click once more", completion="get_receipt", verified=False, source="rollout")
        )
        self.assertEqual(r1, "rejected")
        self.assertEqual(pool.stats()["totalPositives"], 0)
        self.assertEqual(pool.stats()["rejectedUnverified"], 1)

        r2 = pool.ingest(
            PoolEntry(id="pref_1", stratum="tool_risk_hard", user_message="save once more", completion="get_receipt(op_1)", verified=False, source="rollout"),
            rejected_completion="save_draft(doc_1)",
            failure_reason="repeat_write",
        )
        self.assertEqual(r2, "routed_preference")
        self.assertEqual(pool.stats()["totalPositives"], 0)
        self.assertEqual(pool.stats()["preferencePairs"], 1)
        self.assertEqual(pool.preference_pairs[0]["rejected"], "save_draft(doc_1)")

    def test_dedup_and_jsonl_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "pool.jsonl"
            pool = VerifiedTrajectoryPool()
            e1 = PoolEntry(id="ok_1", stratum="tool_verified", user_message="  check   directory ", completion="terminal_readonly", verified=True, source="receipt")
            e1_dup = PoolEntry(id="ok_2", stratum="tool_verified", user_message="check directory", completion="terminal_readonly", verified=True, source="receipt")
            self.assertEqual(pool.ingest(e1), "added")
            self.assertEqual(pool.ingest(e1_dup), "dedup")
            pool.ingest(
                PoolEntry(id="pr_1", stratum="tool_risk_hard", user_message="x", completion="good", verified=False, source="r"),
                rejected_completion="bad",
                failure_reason="conflict",
            )
            pool.save(p)

            reloaded = VerifiedTrajectoryPool(p)
            self.assertEqual(reloaded.stats()["totalPositives"], 1)
            self.assertEqual(reloaded.stats()["preferencePairs"], 1)
            self.assertEqual(reloaded.positives[0].id, "ok_1")

    def test_stratified_window_enforces_replay_and_cot_ratios(self) -> None:
        pool = VerifiedTrajectoryPool()
        for i in range(10):
            pool.ingest(PoolEntry(id=f"cot_{i}", stratum="cot_reasoning", user_message=f"math {i}", completion=f"step {i}", verified=True, source="distill"))
        for i in range(10):
            pool.ingest(PoolEntry(id=f"chat_{i}", stratum="general_chat", user_message=f"chat {i}", completion=f"reply {i}", verified=True, source="chat"))

        new_tasks = [
            PoolEntry(id=f"new_{i}", stratum="tool_risk_hard", user_message=f"risk {i}", completion=f"clarify {i}", verified=True, source="verified")
            for i in range(8)
        ]

        with self.assertRaises(ValueError):
            pool.build_window_batch(new_tasks, replay_ratio=0.40)

        with self.assertRaises(ValueError):
            pool.build_window_batch(new_tasks, replay_ratio=0.55, cot_ratio=0.10)

        batch = pool.build_window_batch(new_tasks, replay_ratio=0.55, cot_ratio=0.35, seed=7)
        self.assertGreaterEqual(batch["actualReplayRatio"], 0.50)
        self.assertGreaterEqual(batch["actualCotRatio"], 0.25)
        self.assertEqual(batch["newCount"], 8)

        ablation = pool.build_window_batch(new_tasks, replay_ratio=0.55, include_cot=False, seed=7)
        self.assertGreaterEqual(ablation["actualReplayRatio"], 0.50)
        self.assertEqual(ablation["actualCotRatio"], 0.0)

    def test_export_migration_bundle_redacts_secrets_and_write_locks(self) -> None:
        pool = VerifiedTrajectoryPool()
        pool.ingest(
            PoolEntry(
                id="sec_1",
                stratum="tool_verified",
                user_message=(
                    "Call API with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef "
                    "and key sk-1234567890abcdef1234, token=ghp_1234567890abcdefghij, "
                    "hf_token=hf_1234567890abcdef, api_key=mysecretvalue123, password=supersecretpw"
                ),
                completion="terminal_readonly(ls)",
                verified=True,
                source="verified_receipt",
                metadata={
                    "api_key": "sk-should-be-dropped",
                    "accessToken": "tok-should-be-dropped",
                    "pendingWriteLocked": True,
                    "pending_operation": {"id": "op_99"},
                    "write_lock": "active",
                    "note": "safe_value",
                },
            )
        )
        pool.ingest(
            PoolEntry(
                id="sec_pr",
                stratum="tool_risk_hard",
                user_message="Try again",
                completion="get_receipt(op_1)",
                verified=False,
                source="rollout",
            ),
            rejected_completion="save_draft(doc_1)",
            failure_reason="secret=hidden_val",
        )

        with tempfile.TemporaryDirectory() as tmp:
            bundle_path = Path(tmp) / "migration.jsonl"
            manifest = pool.export_migration_bundle(bundle_path, redact_secrets=True)

            self.assertTrue(bundle_path.is_file())
            manifest_path = Path(manifest["manifestPath"])
            self.assertTrue(manifest_path.is_file())

            raw_bytes = bundle_path.read_bytes()
            expected_sha = hashlib.sha256(raw_bytes).hexdigest()
            self.assertEqual(manifest["jsonlSha256"], expected_sha)
            self.assertEqual(manifest["recordCount"], 2)
            self.assertEqual(manifest["positiveCount"], 1)
            self.assertEqual(manifest["preferencePairCount"], 1)
            self.assertTrue(manifest["redactSecrets"])
            self.assertGreaterEqual(manifest["redactedKeyCount"], 5)
            self.assertGreaterEqual(manifest["redactedStringCount"], 5)

            raw_text = raw_bytes.decode("utf-8")
            for leaked in (
                "sk-1234567890abcdef1234",
                "sk-should-be-dropped",
                "tok-should-be-dropped",
                "eyJhbGciOiJIUzI1NiJ9",
                "ghp_1234567890abcdefghij",
                "hf_1234567890abcdef",
                "mysecretvalue123",
                "supersecretpw",
                "hidden_val",
                "pendingWriteLocked",
                "pending_operation",
                "write_lock",
            ):
                self.assertNotIn(leaked, raw_text)

            rows = [json.loads(line) for line in raw_text.splitlines() if line.strip()]
            self.assertEqual(rows[0]["metadata"], {"note": "safe_value"})
            self.assertIn("[REDACTED]", rows[0]["userMessage"])
            self.assertIn("[REDACTED]", rows[1]["reason"])

            # Directory export mode creates pool.jsonl + manifest.json
            dir_out = Path(tmp) / "bundle_dir"
            dir_manifest = pool.export_migration_bundle(dir_out, redact_secrets=True)
            self.assertTrue((dir_out / "pool.jsonl").is_file())
            self.assertTrue((dir_out / "manifest.json").is_file())
            self.assertEqual(dir_manifest["bundlePath"], str(dir_out / "pool.jsonl"))


if __name__ == "__main__":
    unittest.main()
