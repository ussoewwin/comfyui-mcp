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

PROBE_VERSION = 2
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


_OPS = {
    "snapshot": _op_snapshot,
    "baseline": _op_baseline,
    "compare": _op_compare,
    "list": _op_list,
    "clear": _op_clear,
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


NODE_CLASS_MAPPINGS = {"MCPProbeRuntimeState": MCPProbeRuntimeState}
NODE_DISPLAY_NAME_MAPPINGS = {"MCPProbeRuntimeState": "MCP Probe Runtime State"}

_register_routes()
