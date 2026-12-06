#!/usr/bin/env python3
"""
Adds ARKit-style face shapes (jawOpen, mouthSmileLeft, browInnerUp, eyeBlinkLeft …, the names Audio2Face and
other face-tracking tools drive) to a VRoid VRM model, made from the face shapes it already has (Fcl_BRW_*,
Fcl_EYE_*, Fcl_MTH_*): mixed, and split into left and right halves where ARKit has two.
Each new shape is also registered as a VRM expression of the same name, so three-vrm can set it.

    python3 scripts/add_arkit_shapes.py public/model/jenny.vrm public/model/arkit/jenny.vrm

Shapes that have no counterpart in VRoid's set (cheekPuff, tongueOut, jaw sideways, eye look directions — the
eyes turn with bones) are left out.
"""
import json
import struct
import sys

import numpy as np

# ARKit name -> [(VRoid shape, weight, side)]; side "L"/"R" keeps only that half of the face, None both.
RECIPES = {
    "browInnerUp": [("BRW_Sorrow", 0.8, None), ("BRW_Surprised", 0.25, None)],
    "browDownLeft": [("BRW_Angry", 1.0, "L")],
    "browDownRight": [("BRW_Angry", 1.0, "R")],
    "browOuterUpLeft": [("BRW_Surprised", 0.85, "L")],
    "browOuterUpRight": [("BRW_Surprised", 0.85, "R")],
    "eyeBlinkLeft": [("EYE_Close", 1.0, "L")],
    "eyeBlinkRight": [("EYE_Close", 1.0, "R")],
    "eyeSquintLeft": [("EYE_Joy", 0.45, "L")],
    "eyeSquintRight": [("EYE_Joy", 0.45, "R")],
    "eyeWideLeft": [("EYE_Surprised", 0.8, "L")],
    "eyeWideRight": [("EYE_Surprised", 0.8, "R")],
    "cheekSquintLeft": [("EYE_Joy", 0.25, "L"), ("MTH_Fun", 0.2, "L")],
    "cheekSquintRight": [("EYE_Joy", 0.25, "R"), ("MTH_Fun", 0.2, "R")],
    "noseSneerLeft": [("BRW_Angry", 0.3, "L"), ("MTH_Angry", 0.3, "L")],
    "noseSneerRight": [("BRW_Angry", 0.3, "R"), ("MTH_Angry", 0.3, "R")],
    "jawOpen": [("MTH_A", 1.0, None)],
    "mouthClose": [("MTH_Close", 0.6, None)],
    "mouthFunnel": [("MTH_O", 0.85, None)],
    "mouthPucker": [("MTH_U", 1.0, None)],
    "mouthSmileLeft": [("MTH_Fun", 1.0, "L")],
    "mouthSmileRight": [("MTH_Fun", 1.0, "R")],
    "mouthFrownLeft": [("MTH_Down", 0.8, "L"), ("MTH_Sorrow", 0.3, "L")],
    "mouthFrownRight": [("MTH_Down", 0.8, "R"), ("MTH_Sorrow", 0.3, "R")],
    "mouthDimpleLeft": [("MTH_Fun", 0.3, "L")],
    "mouthDimpleRight": [("MTH_Fun", 0.3, "R")],
    "mouthStretchLeft": [("MTH_E", 0.6, "L")],
    "mouthStretchRight": [("MTH_E", 0.6, "R")],
    "mouthLowerDownLeft": [("MTH_I", 0.55, "L")],
    "mouthLowerDownRight": [("MTH_I", 0.55, "R")],
    "mouthUpperUpLeft": [("MTH_I", 0.35, "L"), ("MTH_Up", 0.2, "L")],
    "mouthUpperUpRight": [("MTH_I", 0.35, "R"), ("MTH_Up", 0.2, "R")],
    "mouthPressLeft": [("MTH_Small", 0.4, "L")],
    "mouthPressRight": [("MTH_Small", 0.4, "R")],
    "mouthShrugLower": [("MTH_Angry", 0.3, None)],
    "mouthShrugUpper": [("MTH_Up", 0.4, None)],
    "mouthRollLower": [("MTH_Small", 0.3, None)],
    "mouthRollUpper": [("MTH_Small", 0.3, None)],
}

COMPONENTS = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
SIZES = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}


def read_glb(path):
    data = open(path, "rb").read()
    length = struct.unpack("<I", data[12:16])[0]
    gltf = json.loads(data[20:20 + length])
    rest = 20 + length
    bin_length = struct.unpack("<I", data[rest:rest + 4])[0]
    return gltf, bytearray(data[rest + 8:rest + 8 + bin_length])


def write_glb(path, gltf, binary):
    text = json.dumps(gltf, separators=(",", ":")).encode()
    text += b" " * ((4 - len(text) % 4) % 4)
    binary = bytes(binary) + b"\0" * ((4 - len(binary) % 4) % 4)
    total = 12 + 8 + len(text) + 8 + len(binary)
    with open(path, "wb") as out:
        out.write(struct.pack("<4sII", b"glTF", 2, total))
        out.write(struct.pack("<I4s", len(text), b"JSON") + text)
        out.write(struct.pack("<I4s", len(binary), b"BIN\0") + binary)


def view_bytes(gltf, binary, index):
    view = gltf["bufferViews"][index]
    start = view.get("byteOffset", 0)
    return binary[start:start + view["byteLength"]], view.get("byteStride")


def read_accessor(gltf, binary, index):
    accessor = gltf["accessors"][index]
    size = SIZES[accessor["type"]]
    dtype = COMPONENTS[accessor["componentType"]]
    count = accessor["count"]
    if "bufferView" in accessor:
        raw, stride = view_bytes(gltf, binary, accessor["bufferView"])
        offset = accessor.get("byteOffset", 0)
        item = np.dtype(dtype).itemsize * size
        if stride and stride != item:
            rows = [np.frombuffer(raw, dtype, size, offset + i * stride) for i in range(count)]
            values = np.array(rows, dtype=np.float64)
        else:
            values = np.frombuffer(raw, dtype, count * size, offset).astype(np.float64).reshape(count, size)
    else:
        values = np.zeros((count, size))
    sparse = accessor.get("sparse")
    if sparse:
        raw, _ = view_bytes(gltf, binary, sparse["indices"]["bufferView"])
        indices = np.frombuffer(raw, COMPONENTS[sparse["indices"]["componentType"]], sparse["count"], sparse["indices"].get("byteOffset", 0))
        raw, _ = view_bytes(gltf, binary, sparse["values"]["bufferView"])
        replaced = np.frombuffer(raw, dtype, sparse["count"] * size, sparse["values"].get("byteOffset", 0)).reshape(-1, size)
        values[indices.astype(np.int64)] = replaced
    return values


def append_view(gltf, binary, payload):
    binary.extend(b"\0" * ((4 - len(binary) % 4) % 4))
    gltf["bufferViews"].append({"buffer": 0, "byteOffset": len(binary), "byteLength": len(payload)})
    binary.extend(payload)
    return len(gltf["bufferViews"]) - 1


def append_sparse_vec3(gltf, binary, dense, position):
    """A morph target accessor holding only the moved vertices (or one zero entry if none moved)."""
    moved = np.nonzero(np.abs(dense).max(axis=1) > 1e-7)[0]
    if not len(moved):
        moved = np.array([0])
    index_type = 5123 if len(dense) < 65536 else 5125
    indices = moved.astype(np.uint16 if index_type == 5123 else np.uint32).tobytes()
    values = dense[moved].astype(np.float32).tobytes()
    accessor = {
        "componentType": 5126, "count": len(dense), "type": "VEC3",
        "sparse": {"count": int(len(moved)),
                   "indices": {"bufferView": append_view(gltf, binary, indices), "componentType": index_type},
                   "values": {"bufferView": append_view(gltf, binary, values)}},
    }
    if position:
        accessor["min"] = dense.min(axis=0).astype(float).tolist()
        accessor["max"] = dense.max(axis=0).astype(float).tolist()
    gltf["accessors"].append(accessor)
    return len(gltf["accessors"]) - 1


def main(source, target):
    gltf, binary = read_glb(source)
    vrm1 = "VRMC_vrm" in gltf.get("extensions", {})
    added = []
    for mesh_index, mesh in enumerate(gltf["meshes"]):
        primitives = mesh["primitives"]
        names = (mesh.get("extras") or {}).get("targetNames") or (primitives[0].get("extras") or {}).get("targetNames")
        if not names or not any("Fcl_MTH_A" in name for name in names):
            continue
        short = {name.split("Fcl_")[-1]: i for i, name in enumerate(names) if "Fcl_" in name}
        # Every primitive of the face shares one vertex set and one set of targets (checked below).
        positions = read_accessor(gltf, binary, primitives[0]["attributes"]["POSITION"])
        assert all(p["attributes"]["POSITION"] == primitives[0]["attributes"]["POSITION"] for p in primitives)
        deltas = {key: read_accessor(gltf, binary, primitives[0]["targets"][i]["POSITION"]) for key, i in short.items()}
        # Which way is the character's left? Where the left eye closes ("EYE_Close_L").
        left_eye = deltas.get("EYE_Close_L")
        moved = np.abs(left_eye).max(axis=1) > 1e-6
        left_sign = 1.0 if positions[moved, 0].mean() > 0 else -1.0
        side_x = positions[:, 0] * left_sign
        width = 0.006  # a soft seam 12 mm wide down the middle of the face
        left_mask = np.clip((side_x + width) / (2 * width), 0, 1)[:, None]
        masks = {"L": left_mask, "R": 1 - left_mask, None: np.ones_like(left_mask)}
        start = len(names)
        for arkit, recipe in RECIPES.items():
            parts = [(key, weight, side) for key, weight, side in recipe if key in deltas]
            if not parts:
                continue
            dense = sum(deltas[key] * weight * masks[side] for key, weight, side in parts)
            position = append_sparse_vec3(gltf, binary, dense, True)
            normal = append_sparse_vec3(gltf, binary, np.zeros_like(dense), False)
            for primitive in primitives:
                primitive["targets"].append({"POSITION": position, "NORMAL": normal})
            names.append(arkit)
            added.append(arkit)
        for holder in [mesh] + primitives:
            extras = holder.get("extras")
            if extras and "targetNames" in extras and extras["targetNames"] is not names:
                extras["targetNames"] = names
        if "weights" in mesh:
            mesh["weights"] += [0.0] * (len(names) - len(mesh["weights"]))
        # Registered as expressions with the ARKit names.
        if vrm1:
            nodes = [i for i, node in enumerate(gltf["nodes"]) if node.get("mesh") == mesh_index]
            custom = gltf["extensions"]["VRMC_vrm"]["expressions"].setdefault("custom", {})
            for offset, arkit in enumerate(names[start:]):
                custom[arkit] = {"morphTargetBinds": [{"node": node, "index": start + offset, "weight": 1.0} for node in nodes],
                                 "isBinary": False, "overrideBlink": "none", "overrideLookAt": "none", "overrideMouth": "none"}
        else:
            groups = gltf["extensions"]["VRM"]["blendShapeMaster"]["blendShapeGroups"]
            for offset, arkit in enumerate(names[start:]):
                groups.append({"name": arkit, "presetName": "unknown", "isBinary": False, "materialValues": [],
                               "binds": [{"mesh": mesh_index, "index": start + offset, "weight": 100}]})
        print(f"{source}: mesh {mesh_index}, character's left is {'+x' if left_sign > 0 else '-x'}")
    gltf["buffers"][0]["byteLength"] = len(binary) + ((4 - len(binary) % 4) % 4)
    write_glb(target, gltf, binary)
    print(f"{target}: {len(added)} shapes added: {', '.join(added)}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
