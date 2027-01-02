/**
 * In-process runtime identity probe (Gate A support for model-loader
 * isolation checks).
 *
 * The probe itself runs inside the ComfyUI Python process
 * (companion/comfyui_mcp_probe, installed as a custom node) and owns the
 * strict `is` comparison: a named "baseline" keeps live object references,
 * and "compare" reports whether the current target resolves to the very same
 * object. This module is only the HTTP client plus the companion installer.
 *
 * The endpoint accepts loopback callers only; baselines live in the ComfyUI
 * process memory and vanish on restart.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getComfyUIBaseUrl } from "../config.js";
import { comfyuiFetch } from "../comfyui/fetch.js";
import { ComfyUIError } from "../utils/errors.js";

export const RUNTIME_IDENTITY_ROUTE = "/comfyui_mcp_probe/identity";
export const RUNTIME_IDENTITY_MODULE = "comfyui_mcp_probe";

function probeUrl(): string {
  return `${getComfyUIBaseUrl()}${RUNTIME_IDENTITY_ROUTE}`;
}

function bodyErrorOf(body: unknown): string | undefined {
  if (body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string") {
    return (body as { error: string }).error;
  }
  return undefined;
}

/**
 * POST one request to the probe route and return its decoded JSON payload.
 * 404 means the companion node is not installed (or not loaded yet) — that is
 * reported as an actionable error instead of a bare HTTP failure.
 */
export async function callRuntimeIdentityProbe(
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const url = probeUrl();
  let res: Response;
  try {
    res = await comfyuiFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new ComfyUIError(
      `Cannot reach the runtime identity probe at ${url}: ` +
        `${err instanceof Error ? err.message : String(err)}. ` +
        `Install the comfyui_mcp_probe companion node in ComfyUI ` +
        `(get_system_stats action:"identity" mode:"install") and restart ComfyUI.`,
      "RUNTIME_IDENTITY_UNREACHABLE",
    );
  }

  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    /* non-JSON error page */
  }

  if (!res.ok) {
    const msg = bodyErrorOf(parsed) ?? `HTTP ${res.status}`;
    if (res.status === 404) {
      throw new ComfyUIError(
        `Runtime identity probe route not found (${url}, HTTP 404). ` +
          `The comfyui_mcp_probe companion node is not installed or not loaded: ` +
          `run get_system_stats action:"identity" mode:"install" on a local ComfyUI ` +
          `and restart ComfyUI, then retry.`,
        "RUNTIME_IDENTITY_PROBE_MISSING",
      );
    }
    throw new ComfyUIError(`Runtime identity probe error: ${msg}`, "RUNTIME_IDENTITY_ERROR");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ComfyUIError(
      "Runtime identity probe returned a non-object response.",
      "RUNTIME_IDENTITY_ERROR",
    );
  }
  const record = parsed as Record<string, unknown>;
  if (record.ok === false) {
    throw new ComfyUIError(
      `Runtime identity probe error: ${bodyErrorOf(parsed) ?? "unknown error"}`,
      "RUNTIME_IDENTITY_ERROR",
    );
  }
  return record;
}

/**
 * Copy the bundled companion node into the connected LOCAL ComfyUI's
 * custom_nodes directory (resolved the same way node_pack resolves the scan
 * base that the running server really reads). Never touches anything outside
 * that one probe directory, and only rewrites __init__.py when its bytes
 * differ from the bundled copy.
 */
export async function installRuntimeIdentityProbe(): Promise<Record<string, unknown>> {
  const { resolveCustomNodesScanBaseLiveStrict } = await import("./workspace-env.js");
  const base = await resolveCustomNodesScanBaseLiveStrict();
  if (!base) {
    throw new ComfyUIError(
      "Cannot resolve the local ComfyUI custom_nodes directory (remote mode, or no local install detected). " +
        "Install the companion manually: copy companion/comfyui_mcp_probe/ into <ComfyUI>/custom_nodes/ " +
        "and restart ComfyUI.",
      "RUNTIME_IDENTITY_INSTALL_UNAVAILABLE",
    );
  }

  const source = fileURLToPath(
    new URL("../../companion/comfyui_mcp_probe/__init__.py", import.meta.url),
  );
  if (!existsSync(source)) {
    throw new ComfyUIError(
      `Bundled runtime identity probe source is missing: ${source}`,
      "RUNTIME_IDENTITY_INSTALL_UNAVAILABLE",
    );
  }

  const customNodesDir = join(base, "custom_nodes");
  const destDir = join(customNodesDir, RUNTIME_IDENTITY_MODULE);
  const dest = join(destDir, "__init__.py");
  const sourceBytes = readFileSync(source);

  let upToDate = false;
  if (existsSync(dest)) {
    try {
      upToDate = readFileSync(dest).equals(sourceBytes);
    } catch {
      upToDate = false;
    }
  }
  if (!upToDate) {
    mkdirSync(destDir, { recursive: true });
    writeFileSync(dest, sourceBytes);
  }

  let loaded = false;
  let loadedVersion: unknown;
  try {
    const list = await callRuntimeIdentityProbe({ op: "list" });
    loaded = true;
    loadedVersion = list.probe_version;
  } catch {
    loaded = false;
  }

  return {
    ok: true,
    installed: !upToDate,
    up_to_date: upToDate,
    path: dest,
    custom_nodes_dir: customNodesDir,
    probe_loaded: loaded,
    loaded_probe_version: loadedVersion,
    restart_required: !loaded,
    note: loaded
      ? "The probe route is already answering; no restart is needed."
      : "Restart ComfyUI (restart_comfyui action:\"restart\"), then call get_system_stats action:\"identity\".",
  };
}
