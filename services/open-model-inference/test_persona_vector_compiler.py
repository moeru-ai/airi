import gc
import json
import re
import tempfile
import unittest
from pathlib import Path

import numpy as np

import compile_persona_vector as cpv


NUM_RE = re.compile(r"\d+(?:\.\d+)?%?")


class PersonaVectorCompilerTests(unittest.TestCase):
    def test_bundled_corpus_integrity_and_factual_numeric_parity(self):
        corpus_dir = Path(__file__).resolve().parent / "persona_corpus"
        persona_pairs = json.loads((corpus_dir / "persona_pairs.json").read_text(encoding="utf-8"))
        fact_pairs = json.loads((corpus_dir / "fact_pairs.json").read_text(encoding="utf-8"))

        self.assertEqual(len(persona_pairs), 32)
        self.assertEqual(len(fact_pairs), 16)

        for item in persona_pairs:
            pos = str(item["positive"])
            neg = str(item["negative"])
            self.assertTrue(pos.strip())
            self.assertTrue(neg.strip())
            self.assertEqual(set(NUM_RE.findall(pos)), set(NUM_RE.findall(neg)), f"numeric mismatch in {item['id']}")

        for item in fact_pairs:
            self.assertTrue(str(item["prompt"]).strip())
            self.assertTrue(str(item["positive"]).strip())
            self.assertTrue(str(item["negative"]).strip())

    def test_gram_schmidt_orthogonalization_precision_and_unit_norm(self):
        rng = np.random.default_rng(7)
        v_persona = {}
        v_fact = {}
        for layer_idx in range(1, 5):
            vf = rng.standard_normal(128)
            vp = 0.65 * vf + rng.standard_normal(128)
            v_persona[layer_idx] = vp
            v_fact[layer_idx] = vf

        v_out, stats = cpv.gram_schmidt_orthogonalize(v_persona, v_fact, target_norm=1.0)
        for layer_idx in range(1, 5):
            self.assertEqual(v_out[layer_idx].dtype, np.float32)
            self.assertAlmostEqual(float(np.linalg.norm(v_out[layer_idx])), 1.0, places=5)
            self.assertLess(abs(stats[layer_idx]["cos_after"]), 1e-12)
            self.assertLess(abs(stats[layer_idx]["cos_after_f32"]), 1e-5)

    def test_gguf_export_strictly_1_indexed_and_reader_verified(self):
        rng = np.random.default_rng(11)
        num_layers = 6
        hidden = 32
        vectors = {}
        for l in range(1, num_layers):
            v = rng.standard_normal(hidden).astype(np.float32)
            vectors[l] = v / np.linalg.norm(v)

        with tempfile.TemporaryDirectory() as tmp:
            out_gguf = Path(tmp) / "test_persona.gguf"
            info = cpv.write_and_verify_control_vector_gguf(
                out_gguf=out_gguf,
                model_hint="qwen2",
                num_hidden_layers=num_layers,
                hidden_size=hidden,
                vectors=vectors,
            )
            self.assertTrue(info["verified_gguf_reader"])
            self.assertEqual(info["tensor_count"], num_layers - 1)
            self.assertEqual(info["first_tensor"], "direction.1")
            self.assertEqual(info["last_tensor"], f"direction.{num_layers - 1}")

            gguf = cpv._import_gguf()
            reader = gguf.GGUFReader(str(out_gguf))
            names = [t.name for t in reader.tensors]
            self.assertNotIn("direction.0", names)
            self.assertEqual(names, [f"direction.{i}" for i in range(1, num_layers)])
            del reader
            gc.collect()

    def test_per_layer_k_normalized_scaling(self):
        mean_norms = {l: 19.0 for l in range(1, 36)}
        scaling = cpv.compute_recommended_scaling(num_hidden_layers=36, mean_diff_norms=mean_norms, gentle_gamma=0.8)
        self.assertEqual(scaling["recommended_layer_range"], [12, 30])
        self.assertEqual(scaling["steered_layer_count_k"], 19)
        self.assertAlmostEqual(scaling["base_per_layer"], 1.0, places=6)
        self.assertAlmostEqual(scaling["recommended_scale"], 0.8, places=4)


if __name__ == "__main__":
    unittest.main()
