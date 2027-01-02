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
export const RUNTIME_STATE_NODE = "MCPProbeRuntimeState";
export const BUNDLED_PROBE_VERSION = 3;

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


function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Measure the HSWQ ConvRot scope flags on the ComfyUI prompt worker thread.
 *
 * A `threading.local` (`_int8_quant_conv_tls`) can only be read from the thread
 * that owns it, and ComfyUI executes prompts on its own worker thread. This
 * posts a one-node workflow (MCPProbeRuntimeState, from the probe companion)
 * through /prompt, waits for its history entry, and returns the JSON text the
 * node read on that worker thread together with the prompt_id.
 */
export async function collectRuntimeWorkerState(timeoutS = 30): Promise<Record<string, unknown>> {
  const base = getComfyUIBaseUrl();
  const workflow = { "1": { class_type: RUNTIME_STATE_NODE, inputs: {} } };
  const promptUrl = `${base}/prompt`;

  let res: Response;
  try {
    res = await comfyuiFetch(promptUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: workflow, client_id: "comfyui-mcp-runtime-identity" }),
    });
  } catch (err) {
    throw new ComfyUIError(
      `Cannot reach ComfyUI to run the runtime state probe: ${err instanceof Error ? err.message : String(err)}`,
      "RUNTIME_IDENTITY_UNREACHABLE",
    );
  }

  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      detail = JSON.stringify(body).slice(0, 800);
    } catch {
      /* keep HTTP status */
    }
    throw new ComfyUIError(
      `ComfyUI rejected the runtime state probe workflow: ${detail}. ` +
        `The loaded comfyui_mcp_probe companion may predate the ${RUNTIME_STATE_NODE} node: ` +
        `run get_system_stats action:"identity" mode:"install" and restart ComfyUI.`,
      "RUNTIME_IDENTITY_WORKER_STATE_REJECTED",
    );
  }

  const promptId =
    body && typeof body === "object" ? (body as { prompt_id?: unknown }).prompt_id : undefined;
  if (typeof promptId !== "string" || promptId.length === 0) {
    throw new ComfyUIError(
      "ComfyUI /prompt returned no prompt_id for the runtime state probe.",
      "RUNTIME_IDENTITY_WORKER_STATE_ERROR",
    );
  }

  const deadline = Date.now() + timeoutS * 1000;
  for (;;) {
    let hres: Response;
    try {
      hres = await comfyuiFetch(`${base}/history/${encodeURIComponent(promptId)}`);
    } catch (err) {
      throw new ComfyUIError(
        `Cannot read the runtime state probe history: ${err instanceof Error ? err.message : String(err)}`,
        "RUNTIME_IDENTITY_UNREACHABLE",
      );
    }
    let hbody: unknown = null;
    try {
      hbody = await hres.json();
    } catch {
      /* history not readable yet */
    }
    const entry =
      hres.ok && hbody && typeof hbody === "object"
        ? (hbody as Record<string, unknown>)[promptId]
        : undefined;
    if (entry && typeof entry === "object") {
      const e = entry as {
        status?: { status_str?: string; completed?: boolean };
        outputs?: Record<string, unknown>;
      };
      const statusStr = e.status?.status_str;
      const outNode = (e.outputs ?? {})["1"];
      let raw: string | undefined;
      if (outNode && typeof outNode === "object") {
        const text = (outNode as Record<string, unknown>).text;
        if (Array.isArray(text) && typeof text[0] === "string") raw = text[0];
        else if (typeof text === "string") raw = text;
      }
      if (raw !== undefined) {
        let state: Record<string, unknown>;
        try {
          state = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          throw new ComfyUIError(
            `Runtime state probe returned non-JSON text: ${raw.slice(0, 200)}`,
            "RUNTIME_IDENTITY_WORKER_STATE_ERROR",
          );
        }
        return { ok: true, op: "worker_state", prompt_id: promptId, status: statusStr ?? null, ...state };
      }
      if (statusStr && statusStr !== "success") {
        throw new ComfyUIError(
          `Runtime state probe finished with status "${statusStr}".`,
          "RUNTIME_IDENTITY_WORKER_STATE_ERROR",
        );
      }
    }
    if (Date.now() >= deadline) {
      throw new ComfyUIError(
        `Runtime state probe did not finish within ${timeoutS}s (prompt_id ${promptId})`,
        "RUNTIME_IDENTITY_WORKER_STATE_TIMEOUT",
      );
    }
    await sleepMs(500);
  }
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

  const versionMatches = loaded && Number(loadedVersion) === BUNDLED_PROBE_VERSION;
  return {
    ok: true,
    installed: !upToDate,
    up_to_date: upToDate,
    bundled_probe_version: BUNDLED_PROBE_VERSION,
    path: dest,
    custom_nodes_dir: customNodesDir,
    probe_loaded: loaded,
    loaded_probe_version: loadedVersion,
    restart_required: !versionMatches,
    note: versionMatches
      ? "The probe route is already answering the bundled probe version; no restart is needed."
      : loaded
        ? "The running ComfyUI still answers with a different probe version; restart ComfyUI (restart_comfyui action:\"restart\")."
        : "Restart ComfyUI (restart_comfyui action:\"restart\"), then call get_system_stats action:\"identity\".",
  };
}
