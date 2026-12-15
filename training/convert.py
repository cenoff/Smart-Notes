"""ONNX (PP-OCR recogniser) <-> PyTorch, so the model can be fine-tuned and written back into the SAME onnx graph."""
import numpy as np, onnx, torch, torch.fx as fx
from onnx import numpy_helper
from onnx2torch import convert

MIN_PARAM_NUMEL = 64


def _prepare(model):
    """Graph tweaks onnx2torch needs (a throw-away copy; the shipped file is never built from it)."""
    g = model.graph
    alias = {n.output[0]: n.input[0] for n in g.node if n.op_type == "Identity"}

    def root(t):
        while t in alias:
            t = alias[t]
        return t

    keep = [n for n in g.node if n.op_type != "Identity"]
    for n in keep:
        for i, t in enumerate(n.input):
            n.input[i] = root(t)
        if n.op_type in ("Conv", "MaxPool"):
            attrs = {a.name: a for a in n.attribute}
            ap = attrs.get("auto_pad")
            if ap is not None and ap.s == b"SAME_UPPER":
                ks = list(attrs["kernel_shape"].ints)
                st = list(attrs["strides"].ints) if "strides" in attrs else [1, 1]
                assert st == [1, 1] and ks == [2, 2], (ks, st)  # zero pad == -inf pad: MaxPool follows a ReLU
                n.attribute.remove(ap)
                n.attribute.append(onnx.helper.make_attribute("pads", [0, 0, 1, 1]))
    rest = []
    for n in keep:
        if n.op_type == "Constant" and n.attribute and n.attribute[0].name == "value":
            t = n.attribute[0].t
            t.name = n.output[0]
            g.initializer.append(t)
        else:
            rest.append(n)
    del g.node[:]
    g.node.extend(rest)
    return model


def load_torch(path):
    """Returns (net, mapping): mapping is {torch tensor name: onnx constant name} for every trainable tensor."""
    model = _prepare(onnx.load(path))
    nodes = {n.name: n for n in model.graph.node}
    net = convert(model, attach_onnx_mapping=True)
    mapping = {}
    for name, mod in net.named_children():
        if isinstance(mod, torch.nn.Conv2d):
            n = nodes[name.replace("/", ".")]
            mapping[f"{name}.weight"] = n.input[1]
            if mod.bias is not None:
                mapping[f"{name}.bias"] = n.input[2]
    for node in net.graph.nodes:
        if node.op != "call_module":
            continue
        inputs = net.get_submodule(node.target).onnx_mapping.inputs
        for i, a in enumerate(node.args):
            if isinstance(a, fx.Node) and a.op == "get_attr":
                mapping[a.target] = inputs[i]
    # Float tensors of real size become trainable; scalars, epsilons and int shapes stay constants.
    for key in list(mapping):
        holder, _, leaf = key.rpartition(".")
        mod = net.get_submodule(holder)
        buf = mod._buffers.get(leaf)
        if buf is not None:
            if buf.is_floating_point() and buf.numel() >= MIN_PARAM_NUMEL:
                del mod._buffers[leaf]
                mod.register_parameter(leaf, torch.nn.Parameter(buf.clone()))
            else:
                del mapping[key]
        elif not isinstance(getattr(mod, leaf, None), torch.nn.Parameter):
            del mapping[key]
    names = list(mapping.values())
    dup = {n for n in names if names.count(n) > 1}
    assert not dup, f"an onnx constant is used by several torch tensors, write-back would be ambiguous: {sorted(dup)[:5]}"
    net.eval()
    # Only what can be written back is trained (BatchNorm scale/shift and the like stay as they are).
    for name, p in net.named_parameters():
        p.requires_grad_(name in mapping)
    return net, mapping


def save_onnx(orig_path, net, mapping, out_path):
    """Copy the original model and replace only the constants that are trainable."""
    model = onnx.load(orig_path)
    state = dict(net.named_parameters())
    byname = {n.output[0]: n for n in model.graph.node if n.op_type == "Constant" and n.attribute and n.attribute[0].name == "value"}
    inits = {t.name: t for t in model.graph.initializer}
    changed = 0
    for key, name in mapping.items():
        arr = state[key].detach().cpu().numpy().astype(np.float32)
        if name in byname:
            old = byname[name].attribute[0].t
            assert tuple(old.dims) == arr.shape, (name, old.dims, arr.shape)
            byname[name].attribute[0].t.CopyFrom(numpy_helper.from_array(arr, name=old.name))
        elif name in inits:
            assert tuple(inits[name].dims) == arr.shape
            inits[name].CopyFrom(numpy_helper.from_array(arr, name=name))
        else:
            raise KeyError(name)
        changed += 1
    onnx.save(model, out_path)
    return changed
