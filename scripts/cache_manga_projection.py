"""Move image-only decoder projections out of the token loop, before quantizing."""
from copy import deepcopy
import onnx
from onnx import helper, TensorProto
from onnxruntime.quantization import quantize_dynamic, QuantType
from export_manga_onnx import out


def split():
    decoder = onnx.load(out / "decoder.onnx")
    graph = decoder.graph
    memory = next(x for x in graph.input if x.name == "memory")
    graph.input.remove(memory)
    nodes = [n for n in graph.node if "memory" in n.input]
    assert len(nodes) == 4 and all(n.op_type == "MatMul" for n in nodes)
    weights = [w for w in graph.initializer if w.name in {n.input[1] for n in nodes}]
    assert len(weights) == 4
    outputs = []
    for node in nodes:
        graph.node.remove(node)
        value = deepcopy(memory)
        value.name = node.output[0]
        graph.input.append(value)
        outputs.append(helper.make_tensor_value_info(value.name, TensorProto.FLOAT, [1, 197, 768]))
    for weight in weights:
        graph.initializer.remove(weight)
    single = helper.make_tensor_value_info("memory", TensorProto.FLOAT, [1, 197, 768])
    project = helper.make_model(helper.make_graph(nodes, "project", [single], outputs, weights),
                                opset_imports=decoder.opset_import, ir_version=decoder.ir_version)
    for name, model in (("project", project), ("step", decoder)):
        onnx.checker.check_model(model)
        path = out / (name + ".onnx")
        onnx.save(model, path)
        quantize_dynamic(path, out / (name + ".int8.onnx"), per_channel=True,
                         weight_type=QuantType.QInt8, op_types_to_quantize=["MatMul", "Gemm"])


if __name__ == "__main__":
    split()
