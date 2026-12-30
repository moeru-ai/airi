"""Build multilingual E5 encoder graphs from the verified publisher checkpoint."""

import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper
from safetensors.numpy import load_file


def checkpoint(root):
    pins = json.loads(Path(__file__).with_name("e5-source.json").read_text())
    for pin in pins.values():
        path = root / pin["name"]
        with path.open("rb") as stream:
            if path.stat().st_size != pin["size"] or hashlib.file_digest(stream, "sha256").hexdigest() != pin["sha"]:
                raise ValueError(f"Unexpected source file {path.name}")
    config = json.loads((root / "config.json").read_text())
    if (config["model_type"], config["hidden_size"], config["num_attention_heads"],
        config["num_hidden_layers"], config["max_position_embeddings"]) != ("bert", 384, 12, 12, 512):
        raise ValueError("Unsupported encoder architecture")
    return config, load_file(root / "model.safetensors")


def quantize(rows, limit):
    # One symmetric scale per embedding row or output channel. Keep zero rows exact.
    scale = np.abs(rows).max(axis=1, keepdims=True) / np.float32(limit)
    scale[scale == 0] = 1
    return np.rint(rows / scale).clip(-limit, limit).astype(np.int8), scale


class Encoder:
    def __init__(self, config, weights, int8):
        self.config = config
        self.weights = weights
        self.int8 = int8
        self.nodes = []
        self.tensors = []

    def tensor(self, name, value):
        self.tensors.append(numpy_helper.from_array(np.asarray(value), name))
        return name

    def op(self, kind, *args, output=None, **attrs):
        name = output or f"{kind}_{len(self.nodes)}"
        self.nodes.append(helper.make_node(kind, args, [name], name=name, **attrs))
        return name

    def norm(self, x, prefix):
        params = [self.tensor(prefix + k, self.weights[prefix + k]) for k in (".weight", ".bias")]
        return self.op("LayerNormalization", x, *params, epsilon=self.config["layer_norm_eps"])

    def linear(self, x, prefix):
        weights = self.weights[prefix + ".weight"]
        bias = self.tensor(prefix + ".bias", self.weights[prefix + ".bias"])
        if self.int8:
            # Reduced range avoids saturating pairwise sums on AVX2 CPUs without VNNI.
            values, scales = quantize(weights, 63)
            matrix = self.tensor(prefix + ".int8", values.T)
            scale = self.tensor(prefix + ".scale", scales[:, 0])
            outputs = [prefix + suffix for suffix in (".input", ".step", ".zero")]
            self.nodes.append(helper.make_node("DynamicQuantizeLinear", [x], outputs, name=prefix))
            data, step, zero = outputs
            product = self.op("MatMulInteger", data, matrix, zero, "weight_zero")
            result = self.op("Mul", self.op("Cast", product, to=TensorProto.FLOAT), self.op("Mul", step, scale))
        else:
            result = self.op("MatMul", x, self.tensor(prefix + ".weight", weights.T))
        return self.op("Add", result, bias)

    def embeddings(self):
        table = self.weights["embeddings.word_embeddings.weight"]
        if self.int8:
            values, scales = quantize(table, 127)
            words = self.op("Gather", self.tensor("vocabulary", values), "input_ids")
            factors = self.op("Gather", self.tensor("scales", scales), "input_ids")
            words = self.op("Mul", self.op("Cast", words, to=TensorProto.FLOAT), factors)
        else:
            words = self.op("Gather", self.tensor("vocabulary", table), "input_ids")
        length = self.op("Gather", self.op("Shape", "input_ids"), self.tensor("width", [1]))
        positions = self.tensor("positions", self.weights["embeddings.position_embeddings.weight"])
        positions = self.op("Slice", positions, self.tensor("start", [0]), length)
        # E5 encodes a single sequence. Every token uses segment zero.
        segment = self.tensor("segment", self.weights["embeddings.token_type_embeddings.weight"][0])
        combined = self.op("Add", self.op("Add", words, segment), positions)
        return self.norm(combined, "embeddings.LayerNorm")

    def layer(self, x, mask, index):
        prefix = f"encoder.layer.{index}."
        def heads(kind, perm):
            projection = self.linear(x, prefix + "attention.self." + kind)
            return self.op("Transpose", self.op("Reshape", projection, "heads"), perm=perm)
        query = heads("query", [0, 2, 1, 3])
        key = heads("key", [0, 2, 3, 1])
        value = heads("value", [0, 2, 1, 3])
        scores = self.op("Div", self.op("MatMul", query, key), "sqrt_depth")
        probs = self.op("Softmax", self.op("Add", scores, mask), axis=-1)
        context = self.op("Transpose", self.op("MatMul", probs, value), perm=[0, 2, 1, 3])
        attention = self.linear(self.op("Reshape", context, "merge"), prefix + "attention.output.dense")
        x = self.norm(self.op("Add", attention, x), prefix + "attention.output.LayerNorm")
        hidden = self.op("Gelu", self.linear(x, prefix + "intermediate.dense"))
        output = self.linear(hidden, prefix + "output.dense")
        return self.norm(self.op("Add", output, x), prefix + "output.LayerNorm")

    def build(self):
        self.tensor("heads", [0, 0, 12, 32])
        self.tensor("merge", [0, 0, 384])
        self.tensor("sqrt_depth", np.float32(np.sqrt(32)))
        if self.int8:
            self.tensor("weight_zero", np.int8(0))
        mask = self.op("Cast", "attention_mask", to=TensorProto.FLOAT)
        padding = self.op("Sub", self.tensor("one", np.float32(1)), mask)
        penalty = self.op("Mul", padding, self.tensor("penalty", np.float32(-10000)))
        mask = self.op("Unsqueeze", penalty, self.tensor("axes", [1, 2]))
        x = self.embeddings()
        for index in range(self.config["num_hidden_layers"]):
            x = self.layer(x, mask, index)
        self.op("Identity", x, output="last_hidden_state")
        shape = ["batch", "tokens"]
        inputs = [helper.make_tensor_value_info(k, TensorProto.INT64, shape) for k in ("input_ids", "attention_mask")]
        output = helper.make_tensor_value_info("last_hidden_state", TensorProto.FLOAT, shape + [384])
        graph = helper.make_graph(self.nodes, "multilingual-e5-small", inputs, [output], self.tensors)
        model = helper.make_model(graph, ir_version=9, opset_imports=[helper.make_opsetid("", 20)])
        onnx.checker.check_model(model)
        return model


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--fp32", action="store_true", help="Build the unquantized reference for comparison.")
    args = parser.parse_args()
    model = Encoder(*checkpoint(args.source), int8=not args.fp32).build()
    with args.output.open("xb") as stream:
        stream.write(model.SerializeToString(deterministic=True))


if __name__ == "__main__":
    main()
