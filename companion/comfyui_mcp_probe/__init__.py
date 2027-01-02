"""Runtime identity probe companion for comfyui-mcp.

Registers one JSON endpoint on the running ComfyUI PromptServer:

    POST /comfyui_mcp_probe/identity

The endpoint reads Python object identities (id() plus module / qualname /
code position) inside the ComfyUI process for the Gate A target list and can
store a named baseline of live object references so a later request proves
strict ``is`` identity across a model load. It also registers one ComfyUI
node class (MCPProbeRuntimeState) that runs inside the prompt worker thread
and reports the HSWQ ConvRot scope flags read on that exact thread.

State (named baselines) lives in this Python process only and is capped at
MAX_BASELINES entries. Loopback callers only.
"""

from __future__ import annotations

import importlib
import inspect
import json
import logging
import os
import sys
import threading
import time

PROBE_VERSION = 4
ROUTE_PATH = "/comfyui_mcp_probe/identity"
MAX_BASELINES = 64
DEFAULT_BASELINE = "default"

_LOOPBACK_ADDRS = frozenset({"127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"})

logger = logging.getLogger(__name__)

_ABSENT = object()
_BASELINES = {}


# ---------------------------------------------------------------------------
# Target resolution
# ---------------------------------------------------------------------------

def _gate_a_specs():
    """Gate A target list: SDXL separation plan section 3 plus section 7.7."""
    attr_paths = [
        "comfy.ops.mixed_precision_ops",
        "comfy.ops._load_quantized_module",
        "comfy.ops._decode_comfy_quant_conf",
        "comfy.sd.load_state_dict_guess_config",
        "comfy.sd.load_checkpoint_guess_config",
        "comfy.utils.convert_old_quants",
        "comfy.utils.load_torch_file",
        "folder_paths.get_full_path",
        "folder_paths.get_full_path_or_raise",
        "nodes.LoraLoader.load_lora",
        "comfy.model_patcher.LowVramPatch",
        "comfy.model_patcher.LowVramPatch.__call__",
        "comfy.model_patcher.ModelPatcher.patch_weight_to_device",
        "comfy.model_patcher.ModelPatcherDynamic.load",
        "comfy.model_management.load_models_gpu",
        "comfy.lora.load_lora",
        "comfy.sd.load_lora_for_models",
        "comfy.ldm.lumina.model.modulate",
        "comfy.ldm.lumina.model.apply_gate",
        "comfy.weight_adapter.lora.LoraDiff.calculate_weight",
        "comfy_kitchen.tensor.int8.TensorWiseINT8Layout.dequantize",
        "comfy_kitchen.tensor.int8.TensorWiseINT8Layout.dequantize_embedding",
        "comfy_kitchen.backends.cuda.int8_linear",
    ]
    specs = [{"name": path, "kind": "attr", "path": path} for path in attr_paths]
    for op_name in ("linear", "mm", "addmm"):
        specs.append({
            "name": (
                "comfy_kitchen.tensor.base._LAYOUT_DISPATCH_TABLE"
                "[torch.ops.aten.%s.default][TensorWiseINT8Layout]" % op_name
            ),
            "kind": "ck_dispatch",
            "op": op_name,
        })
    return specs


def _resolve_attr_path(path):
    parts = [p for p in path.split(".") if p]
    if not parts:
        raise ValueError("empty target path")
    last_exc = None
    for i in range(len(parts), 0, -1):
        module_name = ".".join(parts[:i])
        try:
            obj = importlib.import_module(module_name)
        except Exception as exc:  # not a module: try a shorter prefix
            last_exc = exc
            continue
        try:
            for attr in parts[i:]:
                obj = getattr(obj, attr)
        except AttributeError as exc:
            raise AttributeError("cannot resolve %r: %s" % (path, exc)) from None
        return obj
    if last_exc is not None:
        raise last_exc
    raise ImportError("cannot resolve %r" % (path,))


def _resolve_ck_dispatch(op_name):
    import torch
    import comfy_kitchen.tensor.base as ck_base
    import comfy_kitchen.tensor.int8 as ck_int8

    table = getattr(ck_base, "_LAYOUT_DISPATCH_TABLE", None)
    layout_cls = getattr(ck_int8, "TensorWiseINT8Layout", None)
    if not isinstance(table, dict) or layout_cls is None:
        raise LookupError(
            "comfy_kitchen _LAYOUT_DISPATCH_TABLE or TensorWiseINT8Layout is unavailable"
        )
    op = getattr(getattr(torch.ops.aten, op_name), "default", None)
    sub = table.get(op) if op is not None else None
    if not isinstance(sub, dict) or layout_cls not in sub:
        raise LookupError(
            "no TensorWiseINT8Layout handler registered for aten.%s.default" % (op_name,)
        )
    return sub[layout_cls]


def _resolve_spec(spec):
    if spec.get("kind") == "ck_dispatch":
        return _resolve_ck_dispatch(spec["op"])
    return _resolve_attr_path(spec["path"])


def _describe(obj):
    """Return (comparable_object, meta) for one resolved target."""
    descriptor = None
    if inspect.ismethod(obj):
        descriptor = "bound_method.__func__"
        obj = obj.__func__
    meta = {
        "id": str(id(obj)),
        "type": type(obj).__name__,
        "module": getattr(obj, "__module__", None),
        "qualname": getattr(obj, "__qualname__", None),
    }
    name = getattr(obj, "__name__", None)
    if name is not None:
        meta["name"] = name
    code = getattr(obj, "__code__", None)
    if code is not None:
        meta["file"] = os.path.basename(getattr(code, "co_filename", "") or "")
        meta["line"] = getattr(code, "co_firstlineno", None)
    if descriptor is not None:
        meta["descriptor"] = descriptor
    return obj, meta


def _capture_spec(spec):
    """Return (snapshot_entry, live_ref_or_sentinel)."""
    try:
        obj = _resolve_spec(spec)
    except Exception as exc:
        return {
            "target": spec["name"],
            "present": False,
            "error": "%s: %s" % (type(exc).__name__, exc),
        }, _ABSENT
    ref, meta = _describe(obj)
    entry = {"target": spec["name"], "present": True}
    entry.update(meta)
    return entry, ref


# ---------------------------------------------------------------------------
# Request parsing helpers
# ---------------------------------------------------------------------------

def _specs_from_body(body):
    targets = body.get("targets")
    if targets is not None:
        if (
            not isinstance(targets, list)
            or not targets
            or any(not isinstance(t, str) or not t.strip() for t in targets)
        ):
            raise ValueError(
                "targets must be a non-empty list of dotted attribute paths"
            )
        return [{"name": t.strip(), "kind": "attr", "path": t.strip()} for t in targets]
    preset = body.get("preset") or "gate_a"
    if preset != "gate_a":
        raise ValueError(
            "unknown preset %r (only \"gate_a\" is built in; pass targets for a custom list)"
            % (preset,)
        )
    return _gate_a_specs()


def _baseline_name(body):
    name = body.get("name")
    if name is None or name == "":
        return DEFAULT_BASELINE
    if not isinstance(name, str):
        raise ValueError("name must be a string")
    return name


# ---------------------------------------------------------------------------
# Operations
# ---------------------------------------------------------------------------

def _op_snapshot(body):
    specs = _specs_from_body(body)
    entries = [_capture_spec(spec)[0] for spec in specs]
    return {
        "ok": True,
        "op": "snapshot",
        "probe_version": PROBE_VERSION,
        "pid": os.getpid(),
        "target_count": len(entries),
        "targets": entries,
    }


def _op_baseline(body):
    name = _baseline_name(body)
    specs = _specs_from_body(body)
    entries = []
    refs = []
    for spec in specs:
        entry, ref = _capture_spec(spec)
        entries.append(entry)
        refs.append(ref)
    created_at = time.time()
    _BASELINES.pop(name, None)
    _BASELINES[name] = {
        "created_at": created_at,
        "specs": specs,
        "entries": entries,
        "refs": refs,
    }
    while len(_BASELINES) > MAX_BASELINES:
        _BASELINES.pop(next(iter(_BASELINES)))
    return {
        "ok": True,
        "op": "baseline",
        "probe_version": PROBE_VERSION,
        "pid": os.getpid(),
        "name": name,
        "created_at": created_at,
        "target_count": len(entries),
        "targets": entries,
    }


def _op_compare(body):
    name = _baseline_name(body)
    base = _BASELINES.get(name)
    if base is None:
        raise LookupError(
            "no baseline named %r; capture one with mode \"baseline\" first" % (name,)
        )
    entries = []
    changed = []
    for spec, base_entry, ref in zip(base["specs"], base["entries"], base["refs"]):
        cur_entry, cur_ref = _capture_spec(spec)
        base_present = ref is not _ABSENT
        cur_present = bool(cur_entry.get("present"))
        if base_present and cur_present:
            same = cur_ref is ref
            status = "same" if same else "changed"
        elif not base_present and not cur_present:
            same = True
            status = "unchanged_absent"
        elif not base_present:
            same = False
            status = "appeared"
        else:
            same = False
            status = "removed"
        entries.append({
            "target": spec["name"],
            "status": status,
            "same": same,
            "baseline": {k: v for k, v in base_entry.items() if k != "target"},
            "current": {k: v for k, v in cur_entry.items() if k != "target"},
        })
        if not same:
            changed.append(spec["name"])
    return {
        "ok": True,
        "op": "compare",
        "probe_version": PROBE_VERSION,
        "pid": os.getpid(),
        "name": name,
        "created_at": base["created_at"],
        "target_count": len(entries),
        "same_count": len(entries) - len(changed),
        "all_unchanged": len(changed) == 0,
        "changed": changed,
        "targets": entries,
    }


def _op_list(_body):
    return {
        "ok": True,
        "op": "list",
        "probe_version": PROBE_VERSION,
        "pid": os.getpid(),
        "baselines": [
            {"name": n, "created_at": b["created_at"], "target_count": len(b["specs"])}
            for n, b in _BASELINES.items()
        ],
    }


def _op_clear(body):
    name = _baseline_name(body)
    existed = _BASELINES.pop(name, None) is not None
    return {
        "ok": True,
        "op": "clear",
        "probe_version": PROBE_VERSION,
        "pid": os.getpid(),
        "name": name,
        "existed": existed,
    }


# ---------------------------------------------------------------------------
# Log capture (Gate B: DEBUG-level "clip unexpected" keys)
# ---------------------------------------------------------------------------

class _ProbeLogHandler(logging.Handler):
    """Collect root-logger records emitted while a capture window is open."""

    def __init__(self, lines):
        super().__init__()  # NOTSET: receive every record that reaches the root logger
        self._lines = lines

    def emit(self, record):
        if len(self._lines) >= 50000:
            return
        try:
            message = record.getMessage()
        except Exception:
            message = str(record.msg)
        if len(message) > 4000:
            message = message[:4000] + "...[truncated]"
        try:
            self._lines.append({
                "level": record.levelname,
                "name": record.name,
                "message": message,
            })
        except Exception:
            pass


_LOG_CAPTURE = {"handler": None, "prev_level": None, "lines": []}
_LOG_CAPTURE_CATEGORIES = ("clip unexpected", "unet unexpected", "unet missing", "clip missing")


def _op_log_capture_start(_body):
    if _LOG_CAPTURE["handler"] is not None:
        return {
            "ok": True,
            "op": "log_capture_start",
            "already_active": True,
            "captured_so_far": len(_LOG_CAPTURE["lines"]),
            "probe_version": PROBE_VERSION,
            "pid": os.getpid(),
        }
    root = logging.getLogger()
    handler = _ProbeLogHandler(_LOG_CAPTURE["lines"])
    _LOG_CAPTURE["handler"] = handler
    _LOG_CAPTURE["prev_level"] = root.level
    root.addHandler(handler)
    root.setLevel(logging.DEBUG)
    return {
        "ok": True,
        "op": "log_capture_start",
        "already_active": False,
        "prev_root_level": _LOG_CAPTURE["prev_level"],
        "root_level": root.level,
        "probe_version": PROBE_VERSION,
        "pid": os.getpid(),
    }


def _op_log_capture_stop(_body):
    handler = _LOG_CAPTURE["handler"]
    if handler is None:
        return {
            "ok": True,
            "op": "log_capture_stop",
            "active": False,
            "captured_total": 0,
            "counts": {},
            "probe_version": PROBE_VERSION,
            "pid": os.getpid(),
        }
    root = logging.getLogger()
    try:
        root.removeHandler(handler)
    finally:
        prev = _LOG_CAPTURE["prev_level"]
        if prev is not None:
            root.setLevel(prev)
        _LOG_CAPTURE["handler"] = None
        _LOG_CAPTURE["prev_level"] = None
    lines = _LOG_CAPTURE["lines"]
    _LOG_CAPTURE["lines"] = []
    categorized = {
        cat: [x for x in lines if cat in x["message"]]
        for cat in _LOG_CAPTURE_CATEGORIES
    }
    return {
        "ok": True,
        "op": "log_capture_stop",
        "active": False,
        "restored_root_level": root.level,
        "captured_total": len(lines),
        "counts": {cat.replace(" ", "_"): len(hits) for cat, hits in categorized.items()},
        "clip_unexpected": categorized["clip unexpected"][:50],
        "unet_unexpected": categorized["unet unexpected"][:50],
        "unet_missing": categorized["unet missing"][:50],
        "clip_missing": categorized["clip missing"][:50],
        "probe_version": PROBE_VERSION,
        "pid": os.getpid(),
    }


# ---------------------------------------------------------------------------
# Trajectory capture / comparison (Gate C: per-step latent trajectory gate)
# ---------------------------------------------------------------------------

_TRAJECTORIES = {}
_MAX_TRAJECTORY_SLOTS = 8


def _cos_t(a, b):
    import torch

    a = a.reshape(1, -1).float()
    b = b.reshape(1, -1).float()
    return float(torch.nn.functional.cosine_similarity(a, b, dim=1).item())


def _mse_t(a, b):
    return float((a.float() - b.float()).pow(2).mean().item())


def _op_trajectory_status(_body):
    slots = []
    for name, entry in _TRAJECTORIES.items():
        slots.append({
            "slot": name,
            "seeds": sorted(entry["seeds"].keys()),
            "seed_count": len(entry["seeds"]),
            "steps": entry.get("steps"),
            "cfg": entry.get("cfg"),
            "sampler_name": entry.get("sampler_name"),
            "scheduler": entry.get("scheduler"),
            "seconds_total": entry.get("seconds_total"),
            "created_at": entry.get("created_at"),
        })
    return {
        "ok": True,
        "op": "trajectory_status",
        "probe_version": PROBE_VERSION,
        "pid": os.getpid(),
        "slots": slots,
    }


def _op_trajectory_clear(body):
    slot = body.get("slot")
    if slot is None or slot == "" or slot == "all":
        cleared = sorted(_TRAJECTORIES.keys())
        _TRAJECTORIES.clear()
        return {
            "ok": True,
            "op": "trajectory_clear",
            "probe_version": PROBE_VERSION,
            "pid": os.getpid(),
            "cleared": cleared,
        }
    if not isinstance(slot, str):
        raise ValueError("slot must be a string")
    existed = _TRAJECTORIES.pop(slot, None) is not None
    return {
        "ok": True,
        "op": "trajectory_clear",
        "probe_version": PROBE_VERSION,
        "pid": os.getpid(),
        "slot": slot,
        "existed": existed,
        "cleared": [slot] if existed else [],
    }


def _op_trajectory_compare(body):
    ref_name = body.get("reference")
    cand_name = body.get("candidate")
    if not isinstance(ref_name, str) or not ref_name:
        raise ValueError("reference slot name required")
    if not isinstance(cand_name, str) or not cand_name:
        raise ValueError("candidate slot name required")
    ref = _TRAJECTORIES.get(ref_name)
    cand = _TRAJECTORIES.get(cand_name)
    if ref is None:
        raise LookupError("no trajectory slot named %r" % (ref_name,))
    if cand is None:
        raise LookupError("no trajectory slot named %r" % (cand_name,))
    common = sorted(set(ref["seeds"].keys()) & set(cand["seeds"].keys()))
    requested = body.get("seeds")
    if requested is not None:
        if not isinstance(requested, list) or any(
            isinstance(x, bool) or not isinstance(x, (int, float)) for x in requested
        ):
            raise ValueError("seeds must be a list of integers")
        seeds = [int(x) for x in requested]
        missing = [s for s in seeds if s not in common]
        if missing:
            raise LookupError("seeds missing from both slots: %r" % (missing,))
    else:
        seeds = common
    if not seeds:
        raise ValueError("no common seeds between reference and candidate slots")

    show_steps = bool(body.get("show_steps"))
    bifurc_drop = 0.05
    same_img_cos = 0.98
    rows = []
    all_step_cos = []
    all_x0_cos = []
    for s in seeds:
        fr = ref["seeds"][s]
        cr = cand["seeds"][s]
        fxs, fx0s, ffinal = fr["xs"], fr["x0s"], fr["final"]
        nxs, nx0s, nfinal = cr["xs"], cr["x0s"], cr["final"]
        n_steps = min(len(fxs), len(nxs))
        step_cos = [_cos_t(fxs[i], nxs[i]) for i in range(n_steps)]
        n_x0 = min(len(fx0s), len(nx0s))
        step_x0_cos = [_cos_t(fx0s[i], nx0s[i]) for i in range(n_x0)]
        all_step_cos.extend(step_cos)
        all_x0_cos.extend(step_x0_cos)
        max_drop = 0.0
        drop_at = 0
        for i in range(1, n_steps):
            d = step_cos[i - 1] - step_cos[i]
            if d > max_drop:
                max_drop, drop_at = d, i
        fin_cos = _cos_t(ffinal, nfinal)
        fin_mse = _mse_t(ffinal, nfinal)
        x0_cos_last = _cos_t(fx0s[-1], nx0s[-1]) if fx0s and nx0s else None
        if max_drop > bifurc_drop:
            verdict = "bifurcated @step %d" % (drop_at,)
        elif fin_cos >= same_img_cos:
            verdict = "same-image"
        else:
            verdict = "drifted (different image)"
        row = {
            "seed": s,
            "final_cos": fin_cos,
            "final_mse": fin_mse,
            "x0_cos": x0_cos_last,
            "max_step_drop": max_drop,
            "drop_at": drop_at,
            "steps": n_steps,
            "verdict": verdict,
        }
        if show_steps:
            row["per_step"] = [
                {
                    "step": i + 1,
                    "x_cos": step_cos[i],
                    "x_mse": _mse_t(fxs[i], nxs[i]),
                    "x0_cos": step_x0_cos[i] if i < len(step_x0_cos) else None,
                }
                for i in range(n_steps)
            ]
        rows.append(row)

    cos_vals = [r["final_cos"] for r in rows]
    mean_cos = sum(cos_vals) / len(cos_vals)
    n_bif = sum(1 for r in rows if r["verdict"].startswith("bifurcated"))
    n_same = sum(1 for r in rows if r["verdict"] == "same-image")
    return {
        "ok": True,
        "op": "trajectory_compare",
        "probe_version": PROBE_VERSION,
        "pid": os.getpid(),
        "reference": ref_name,
        "candidate": cand_name,
        "seed_count": len(rows),
        "final_cosine": {"min": min(cos_vals), "mean": mean_cos, "max": max(cos_vals)},
        "same_image_seeds": n_same,
        "bifurcated_seeds": n_bif,
        "mean_x_cos": (sum(all_step_cos) / len(all_step_cos)) if all_step_cos else None,
        "mean_x0_cos": (sum(all_x0_cos) / len(all_x0_cos)) if all_x0_cos else None,
        "thresholds": {
            "same_image_cos": same_img_cos,
            "bifurc_drop": bifurc_drop,
            "gate_mean_final_cosine_min": 0.95,
        },
        "pass_condition": bool(mean_cos >= 0.95 and n_bif == 0),
        "seeds": rows,
    }


_OPS = {
    "snapshot": _op_snapshot,
    "baseline": _op_baseline,
    "compare": _op_compare,
    "list": _op_list,
    "clear": _op_clear,
    "log_capture_start": _op_log_capture_start,
    "log_capture_stop": _op_log_capture_stop,
    "trajectory_status": _op_trajectory_status,
    "trajectory_compare": _op_trajectory_compare,
    "trajectory_clear": _op_trajectory_clear,
}


def handle_identity_request(body):
    """Return (http_status, payload_dict) for one decoded JSON request body."""
    if not isinstance(body, dict):
        return 400, {"ok": False, "error": "JSON object body required"}
    op = body.get("op")
    handler = _OPS.get(op)
    if handler is None:
        return 400, {
            "ok": False,
            "error": "unknown op %r; expected one of: %s"
            % (op, ", ".join(sorted(_OPS))),
        }
    try:
        return 200, handler(body)
    except (ValueError, LookupError) as exc:
        return 400, {"ok": False, "error": str(exc)}
    except Exception as exc:
        logger.exception("[comfyui-mcp-probe] identity request failed")
        return 500, {"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)}


# ---------------------------------------------------------------------------
# Worker-thread runtime state node (Gate A "scope flags active" check)
# ---------------------------------------------------------------------------

def _find_loader_quant_module():
    """Return (name, module) for the HSWQ loader module holding _int8_quant_conv_tls."""
    candidates = []
    for name, mod in list(sys.modules.items()):
        if mod is None:
            continue
        try:
            if hasattr(mod, "_int8_quant_conv_tls"):
                candidates.append((name, mod))
        except Exception:
            continue
    for name, mod in candidates:
        if name.endswith("patches.comfy_quant_int8"):
            return name, mod
    if candidates:
        return candidates[0]
    return None, None


def _collect_worker_state():
    """Read the HSWQ ConvRot scope flags on the calling (prompt worker) thread."""
    mod_name, mod = _find_loader_quant_module()
    state = {
        "pid": os.getpid(),
        "thread_ident": threading.get_ident(),
        "thread_name": threading.current_thread().name,
        "probe_version": PROBE_VERSION,
        "loader_module": mod_name,
    }
    if mod is None:
        state.update({
            "tls_found": False,
            "scope_active_attr_present": False,
            "scope_active": None,
            "should_inject_int8_conv": None,
            "error": "module with _int8_quant_conv_tls not found in sys.modules",
        })
        return state
    tls = getattr(mod, "_int8_quant_conv_tls", None)
    state["tls_found"] = tls is not None
    if tls is not None:
        marker = object()
        value = getattr(tls, "active", marker)
        attr_present = value is not marker
        state["scope_active_attr_present"] = attr_present
        state["scope_active"] = bool(value) if attr_present else None
    else:
        state["scope_active_attr_present"] = False
        state["scope_active"] = None
    fn = getattr(mod, "_should_inject_int8_conv", None)
    if callable(fn):
        try:
            state["should_inject_int8_conv"] = bool(fn({}))
        except Exception as exc:
            state["should_inject_int8_conv"] = None
            state["should_inject_int8_conv_error"] = "%s: %s" % (type(exc).__name__, exc)
    else:
        state["should_inject_int8_conv"] = None
    return state


class MCPProbeRuntimeState:
    """Report HSWQ ConvRot scope-flag state read inside the prompt worker thread."""

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {}}

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("state_json",)
    FUNCTION = "collect"
    OUTPUT_NODE = True
    CATEGORY = "MCP Probe"
    DESCRIPTION = (
        "Reads the HSWQ ConvRot scope flags (_int8_quant_conv_tls.active and "
        "_should_inject_int8_conv({})) on the thread that executes this prompt "
        "and returns them as JSON text."
    )

    def collect(self):
        text = json.dumps(_collect_worker_state(), ensure_ascii=False)
        return {"ui": {"text": (text,)}, "result": (text,)}


# ---------------------------------------------------------------------------
# Model / conditioning inspection node (Gate B per-module checks)
# ---------------------------------------------------------------------------

def _summarize_weight_modules(root_module):
    """Walk a model's modules and summarize quantized Linear/Conv2d weights."""
    try:
        from comfy.quant_ops import QuantizedTensor
    except Exception:
        from comfy_kitchen.tensor import QuantizedTensor

    summary = {
        "linear": {"total": 0, "quantized": 0, "convrot_true": 0, "convrot_false": 0, "convrot_missing": 0, "layouts": {}},
        "conv2d": {"total": 0, "quantized": 0, "convrot_true": 0, "convrot_false": 0, "convrot_missing": 0, "layouts": {}},
    }
    quantized_conv2d = []
    quantized_linear = []
    for name, module in root_module.named_modules():
        try:
            weight = getattr(module, "weight", None)
        except Exception:
            weight = None
        if weight is None:
            continue
        module_class = type(module).__name__
        weight_class = type(weight).__name__
        try:
            ndim = int(weight.dim())
        except Exception:
            ndim = None
        lowered = module_class.lower()
        if "conv2d" in lowered or (ndim == 4 and hasattr(module, "in_channels")):
            kind = "conv2d"
        elif "linear" in lowered or hasattr(module, "in_features") or ndim == 2:
            kind = "linear"
        else:
            continue
        bucket = summary[kind]
        bucket["total"] += 1
        if not isinstance(weight, QuantizedTensor):
            continue
        bucket["quantized"] += 1
        layout = getattr(weight, "_layout_cls", None)
        params = getattr(weight, "_params", None)
        try:
            convrot = getattr(params, "convrot", None) if params is not None else None
        except Exception:
            convrot = None
        if convrot is True:
            bucket["convrot_true"] += 1
        elif convrot is False:
            bucket["convrot_false"] += 1
        else:
            bucket["convrot_missing"] += 1
        layout_key = str(layout)
        bucket["layouts"][layout_key] = bucket["layouts"].get(layout_key, 0) + 1
        entry = {
            "name": name,
            "module_class": module_class,
            "weight_class": weight_class,
            "layout": layout_key,
            "convrot": convrot,
        }
        if kind == "conv2d":
            quantized_conv2d.append(entry)
        else:
            quantized_linear.append(entry)

    sample = []
    n = len(quantized_linear)
    if n > 0:
        limit = min(8, n)
        for i in range(limit):
            sample.append(quantized_linear[(i * n) // limit])
    return {
        "module_tree_root_class": type(root_module).__name__,
        "summary": summary,
        "quantized_conv2d_modules": quantized_conv2d,
        "quantized_linear_sample": sample,
        "quantized_linear_total": n,
    }


def _summarize_conditioning(conditioning):
    import torch

    entries = []
    for idx, item in enumerate(conditioning):
        tensor = None
        if isinstance(item, (list, tuple)) and len(item) > 0:
            tensor = item[0]
        elif torch.is_tensor(item):
            tensor = item
        if tensor is None or not torch.is_tensor(tensor):
            entries.append({"index": idx, "tensor": False})
            continue
        try:
            values = tensor.detach().to(torch.float32)
            numel = int(values.numel())
            finite = bool(torch.isfinite(values).all().item()) if numel > 0 else False
            entry = {
                "index": idx,
                "tensor": True,
                "shape": list(values.shape),
                "dtype": str(tensor.dtype),
                "numel": numel,
                "non_empty": numel > 0,
                "is_finite": finite,
            }
            if numel > 0:
                entry["min"] = float(values.min().item())
                entry["max"] = float(values.max().item())
                entry["abs_mean"] = float(values.abs().mean().item())
            entries.append(entry)
        except Exception as exc:
            entries.append({"index": idx, "tensor": True, "error": "%s: %s" % (type(exc).__name__, exc)})
    return entries


def _collect_model_report(model_obj, conditioning=None):
    report = {
        "pid": os.getpid(),
        "thread_ident": threading.get_ident(),
        "thread_name": threading.current_thread().name,
        "probe_version": PROBE_VERSION,
        "model_object_class": type(model_obj).__name__,
    }
    base = getattr(model_obj, "model", model_obj)
    diffusion = getattr(base, "diffusion_model", None)
    if diffusion is None and hasattr(base, "named_modules"):
        diffusion = base
    if diffusion is None:
        report["error"] = "could not resolve diffusion_model from MODEL input"
    else:
        try:
            report["diffusion_model_class"] = type(diffusion).__name__
            report["modules"] = _summarize_weight_modules(diffusion)
        except Exception as exc:
            report["error"] = "%s: %s" % (type(exc).__name__, exc)
    if conditioning is not None:
        try:
            report["conditioning"] = _summarize_conditioning(conditioning)
        except Exception as exc:
            report["conditioning"] = [{"error": "%s: %s" % (type(exc).__name__, exc)}]
    return report


class MCPProbeModelInspect:
    """Report loaded UNet module weight classes and ConvRot flags (Gate B)."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {"model": ("MODEL",)},
            "optional": {
                "conditioning": ("CONDITIONING",),
            },
        }

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("report_json",)
    FUNCTION = "inspect"
    OUTPUT_NODE = True
    CATEGORY = "MCP Probe"
    DESCRIPTION = (
        "Inspects the loaded model module tree for QuantizedTensor weights and "
        "their _params.convrot flags; returns counts, all quantized Conv2d "
        "entries and a deterministic sample of quantized Linear entries as "
        "JSON text. Optionally reports CONDITIONING tensor stats (shape, "
        "dtype, finite, non-empty)."
    )

    def inspect(self, model, conditioning=None):
        report = _collect_model_report(model, conditioning)
        text = json.dumps(report, ensure_ascii=False)
        return {"ui": {"text": (text,)}, "result": (text,)}


# ---------------------------------------------------------------------------
# Trajectory sampler node (Gate C: per-step latent capture for 25 seeds)
# ---------------------------------------------------------------------------

class MCPProbeTrajectorySampler:
    """Run comfy.sample.sample over one or more seeds with a per-step callback.

    Stores per-seed per-step latent x and x0 tensors plus the final sample in
    the probe process under `slot`, for later `trajectory_compare` against
    another slot. Returns the final latent of `image_seed` (or the first seed)
    and a JSON summary.
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "model": ("MODEL",),
                "positive": ("CONDITIONING",),
                "negative": ("CONDITIONING",),
                "latent_image": ("LATENT",),
                "seeds": ("STRING", {"default": "42", "multiline": False}),
                "steps": ("INT", {"default": 25, "min": 1, "max": 10000}),
                "cfg": ("FLOAT", {"default": 7.0, "min": 0.0, "max": 100.0, "step": 0.1}),
                "sampler_name": ("STRING", {"default": "dpmpp_2m"}),
                "scheduler": ("STRING", {"default": "karras"}),
                "slot": ("STRING", {"default": "run"}),
            },
            "optional": {
                "denoise": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01}),
                "image_seed": ("INT", {"default": 0, "min": 0, "max": 0xFFFFFFFFFFFFFFFF}),
                "disable_pbar": ("BOOLEAN", {"default": True}),
            },
        }

    RETURN_TYPES = ("LATENT", "STRING")
    RETURN_NAMES = ("final_latent", "summary_json")
    FUNCTION = "run"
    OUTPUT_NODE = True
    CATEGORY = "MCP Probe"
    DESCRIPTION = (
        "Samples the given MODEL with comfy.sample.sample for each seed in the "
        "comma-separated `seeds` list, recording per-step latent x and x0 in the "
        "probe's in-process trajectory store under `slot`. Returns the final "
        "latent of image_seed (or the first seed) and a JSON summary. Use with "
        "get_system_stats action:\"identity\" mode:\"trajectory_compare\"."
    )

    def run(self, model, positive, negative, latent_image, seeds, steps, cfg,
            sampler_name, scheduler, slot, denoise=1.0, image_seed=0,
            disable_pbar=True):
        import time

        import torch

        import comfy.sample as comfy_sample

        seed_list = [int(x) for x in str(seeds).replace(" ", "").split(",") if x.strip()]
        if not seed_list:
            raise ValueError("seeds must be a non-empty comma-separated integer list")
        if not isinstance(slot, str) or not slot.strip():
            raise ValueError("slot must be a non-empty string")
        slot = slot.strip()

        latent_samples = latent_image["samples"]
        fixed = comfy_sample.fix_empty_latent_channels(
            model, latent_samples, latent_image.get("downscale_ratio_spacial"), None
        )

        slots_map = {}
        seconds_by_seed = {}
        started = time.perf_counter()
        chosen = int(image_seed) if int(image_seed) in seed_list else seed_list[0]
        chosen_final = None
        for s in seed_list:
            noise = comfy_sample.prepare_noise(fixed, s, None)
            xs = []
            x0s = []

            def _cb(step, x0, x, total_steps):
                xs.append(x.detach().to(torch.float32).cpu())
                x0s.append(x0.detach().to(torch.float32).cpu())

            t0 = time.perf_counter()
            samples = comfy_sample.sample(
                model, noise, int(steps), float(cfg), str(sampler_name), str(scheduler),
                positive, negative, fixed, denoise=float(denoise), disable_noise=False,
                start_step=None, last_step=None, force_full_denoise=False,
                noise_mask=None, callback=_cb, disable_pbar=bool(disable_pbar), seed=s,
            )
            seconds_by_seed[s] = time.perf_counter() - t0
            final_cpu = samples.detach().to(torch.float32).cpu()
            slots_map[s] = {"xs": xs, "x0s": x0s, "final": final_cpu}
            if s == chosen:
                chosen_final = samples
        elapsed = time.perf_counter() - started

        if slot not in _TRAJECTORIES and len(_TRAJECTORIES) >= _MAX_TRAJECTORY_SLOTS:
            _TRAJECTORIES.pop(next(iter(_TRAJECTORIES)))
        _TRAJECTORIES[slot] = {
            "created_at": time.time(),
            "seeds": slots_map,
            "steps": int(steps),
            "cfg": float(cfg),
            "sampler_name": str(sampler_name),
            "scheduler": str(scheduler),
            "denoise": float(denoise),
            "seconds_total": elapsed,
            "seconds_per_seed": seconds_by_seed,
        }

        summary = {
            "pid": os.getpid(),
            "thread_ident": threading.get_ident(),
            "thread_name": threading.current_thread().name,
            "probe_version": PROBE_VERSION,
            "slot": slot,
            "seeds": seed_list,
            "steps": int(steps),
            "cfg": float(cfg),
            "sampler_name": str(sampler_name),
            "scheduler": str(scheduler),
            "denoise": float(denoise),
            "seconds_total": elapsed,
            "seconds_per_seed": {str(k): v for k, v in seconds_by_seed.items()},
            "image_seed": chosen,
            "step_counts": {str(s): len(slots_map[s]["xs"]) for s in seed_list},
        }
        text_out = json.dumps(summary, ensure_ascii=False)
        return {"ui": {"text": (text_out,)}, "result": ({"samples": chosen_final}, text_out)}


# ---------------------------------------------------------------------------
# Route registration
# ---------------------------------------------------------------------------

def _register_routes():
    try:
        from aiohttp import web
        from server import PromptServer
    except Exception as exc:
        logger.debug("[comfyui-mcp-probe] route registration skipped: %s", exc)
        return False
    instance = getattr(PromptServer, "instance", None)
    routes = getattr(instance, "routes", None) if instance is not None else None
    if routes is None:
        logger.debug("[comfyui-mcp-probe] route registration skipped: no PromptServer routes")
        return False
    if getattr(routes, "_comfyui_mcp_probe_registered", False):
        return True

    @routes.post(ROUTE_PATH)
    async def comfyui_mcp_probe_identity(request):
        if (request.remote or "") not in _LOOPBACK_ADDRS:
            return web.json_response(
                {"ok": False, "error": "runtime identity probe accepts loopback callers only"},
                status=403,
            )
        try:
            body = await request.json()
        except Exception as exc:
            return web.json_response(
                {"ok": False, "error": "invalid JSON body: %s" % (exc,)}, status=400
            )
        status, payload = handle_identity_request(body)
        return web.json_response(payload, status=status)

    try:
        routes._comfyui_mcp_probe_registered = True
    except Exception:
        pass
    logger.info("[comfyui-mcp-probe] identity route active at %s", ROUTE_PATH)
    return True


NODE_CLASS_MAPPINGS = {
    "MCPProbeRuntimeState": MCPProbeRuntimeState,
    "MCPProbeModelInspect": MCPProbeModelInspect,
    "MCPProbeTrajectorySampler": MCPProbeTrajectorySampler,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "MCPProbeRuntimeState": "MCP Probe Runtime State",
    "MCPProbeModelInspect": "MCP Probe Model Inspect",
    "MCPProbeTrajectorySampler": "MCP Probe Trajectory Sampler",
}

_register_routes()
