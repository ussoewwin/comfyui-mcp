import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The runtime identity probe client (Gate A support).
 *
 * The strict `is` comparison happens inside the ComfyUI Python process (the
 * comfyui_mcp_probe companion node); this MCP side only posts the request and
 * maps failures to actionable errors. Tests pin:
 *   1. the exact route/method/body the probe expects;
 *   2. a missing companion (HTTP 404) points at mode:"install" + restart,
 *      instead of reading as a generic HTTP failure;
 *   3. a probe-reported error (HTTP 400, ok:false or plain error message)
 *      surfaces its own text;
 *   4. the installer writes the bundled companion into custom_nodes and
 *      reports whether a restart is still required.
 */

const hoisted = vi.hoisted(() => ({
  calls: [] as Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: string;
  }>,
  respond: (async () => new Response("{}", { status: 404 })) as (
    url: string,
    init?: RequestInit,
  ) => Promise<Response>,
  resolveBase: (async () => undefined) as () => Promise<string | undefined>,
}));

vi.mock("../../comfyui/fetch.js", async () => {
  const actual = await vi.importActual<typeof import("../../comfyui/fetch.js")>(
    "../../comfyui/fetch.js",
  );
  return {
    ...actual,
    comfyuiFetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      hoisted.calls.push({
        url,
        method: init?.method ?? "GET",
        headers: { ...((init?.headers as Record<string, string>) ?? {}) },
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      return hoisted.respond(url, init);
    }),
  };
});

vi.mock("../../config.js", async () => {
  const actual = await vi.importActual<typeof import("../../config.js")>("../../config.js");
  return {
    ...actual,
    getComfyUIBaseUrl: () => "http://127.0.0.1:8188",
  };
});

vi.mock("../../services/workspace-env.js", () => ({
  resolveCustomNodesScanBaseLiveStrict: () => hoisted.resolveBase(),
}));

import {
  callRuntimeIdentityProbe,
  collectRuntimeWorkerState,
  installRuntimeIdentityProbe,
  RUNTIME_IDENTITY_ROUTE,
  RUNTIME_STATE_NODE,
} from "../../services/runtime-identity.js";

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

beforeEach(() => {
  hoisted.calls.length = 0;
  hoisted.respond = async () => jsonResponse({ ok: true });
  hoisted.resolveBase = async () => undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("callRuntimeIdentityProbe", () => {
  it("POSTs JSON to the probe route and returns the parsed payload", async () => {
    hoisted.respond = async () =>
      jsonResponse({ ok: true, op: "snapshot", probe_version: 1, targets: [] });
    const out = await callRuntimeIdentityProbe({ op: "snapshot" });
    expect(out).toEqual({ ok: true, op: "snapshot", probe_version: 1, targets: [] });
    expect(hoisted.calls).toHaveLength(1);
    const call = hoisted.calls[0];
    expect(call.url).toBe(`http://127.0.0.1:8188${RUNTIME_IDENTITY_ROUTE}`);
    expect(call.method).toBe("POST");
    expect(call.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(call.body ?? "{}")).toEqual({ op: "snapshot" });
  });

  it("maps HTTP 404 to an actionable missing-companion error naming mode:\"install\"", async () => {
    hoisted.respond = async () => new Response("Not Found", { status: 404 });
    await expect(callRuntimeIdentityProbe({ op: "list" })).rejects.toMatchObject({
      code: "RUNTIME_IDENTITY_PROBE_MISSING",
    });
    await expect(callRuntimeIdentityProbe({ op: "list" })).rejects.toThrow(/mode:"install"/);
  });

  it("surfaces the probe's own error text on HTTP 400", async () => {
    hoisted.respond = async () =>
      jsonResponse({ ok: false, error: 'no baseline named "gateA"' }, 400);
    await expect(callRuntimeIdentityProbe({ op: "compare", name: "gateA" })).rejects.toThrow(
      /Runtime identity probe error: no baseline named "gateA"/,
    );
  });

  it("rejects an ok:false payload even on HTTP 200", async () => {
    hoisted.respond = async () => jsonResponse({ ok: false, error: "unknown op 'x'" });
    await expect(callRuntimeIdentityProbe({ op: "x" })).rejects.toMatchObject({
      code: "RUNTIME_IDENTITY_ERROR",
    });
  });

  it("rejects a non-JSON error page with the HTTP status", async () => {
    hoisted.respond = async () => new Response("oops", { status: 500 });
    await expect(callRuntimeIdentityProbe({ op: "list" })).rejects.toThrow(
      /Runtime identity probe error: HTTP 500/,
    );
  });
});

describe("collectRuntimeWorkerState", () => {
  const promptResponse = (promptId = "prompt-1") =>
    jsonResponse({ prompt_id: promptId, number: 1, node_errors: {} });
  const historyResponse = (promptId: string, entry: unknown) =>
    jsonResponse({ [promptId]: entry });

  it("posts a one-node MCPProbeRuntimeState workflow and returns the JSON text it produced", async () => {
    const state = {
      pid: 4321,
      thread_ident: 999,
      thread_name: "Thread-3",
      probe_version: 2,
      loader_module: "ComfyUI-HSWQ-Loader-and-Tools.patches.comfy_quant_int8",
      tls_found: true,
      scope_active_attr_present: false,
      scope_active: null,
      should_inject_int8_conv: false,
    };
    hoisted.respond = async (url) => {
      if (url.endsWith("/prompt")) return promptResponse("prompt-1");
      if (url.endsWith("/history/prompt-1")) {
        return historyResponse("prompt-1", {
          status: { status_str: "success", completed: true },
          outputs: { "1": { text: [JSON.stringify(state)] } },
        });
      }
      return new Response("unexpected", { status: 500 });
    };

    const out = await collectRuntimeWorkerState(5);

    const promptCall = hoisted.calls.find((c) => c.url.endsWith("/prompt"));
    expect(promptCall?.method).toBe("POST");
    const posted = JSON.parse(promptCall?.body ?? "{}");
    expect(posted.prompt).toEqual({ "1": { class_type: RUNTIME_STATE_NODE, inputs: {} } });
    expect(out).toMatchObject({
      ok: true,
      op: "worker_state",
      prompt_id: "prompt-1",
      status: "success",
      ...state,
    });
  });

  it("maps a /prompt rejection (e.g. old companion without the node) to an actionable error", async () => {
    hoisted.respond = async () =>
      jsonResponse(
        { error: { message: "Error when validating prompt" }, node_errors: { "1": { errors: [{ message: "node missing" }] } } },
        400,
      );
    await expect(collectRuntimeWorkerState(5)).rejects.toMatchObject({
      code: "RUNTIME_IDENTITY_WORKER_STATE_REJECTED",
    });
    await expect(collectRuntimeWorkerState(5)).rejects.toThrow(/mode:"install"/);
  });

  it("throws when the probe prompt finishes with an error status", async () => {
    hoisted.respond = async (url) => {
      if (url.endsWith("/prompt")) return promptResponse("prompt-2");
      if (url.endsWith("/history/prompt-2")) {
        return historyResponse("prompt-2", { status: { status_str: "error", completed: false }, outputs: {} });
      }
      return new Response("unexpected", { status: 500 });
    };
    await expect(collectRuntimeWorkerState(5)).rejects.toMatchObject({
      code: "RUNTIME_IDENTITY_WORKER_STATE_ERROR",
    });
  });

  it("throws a timeout error when history never reports the result", async () => {
    hoisted.respond = async (url) => {
      if (url.endsWith("/prompt")) return promptResponse("prompt-3");
      if (url.endsWith("/history/prompt-3")) return jsonResponse({});
      return new Response("unexpected", { status: 500 });
    };
    await expect(collectRuntimeWorkerState(0)).rejects.toMatchObject({
      code: "RUNTIME_IDENTITY_WORKER_STATE_TIMEOUT",
    });
  });
});

describe("installRuntimeIdentityProbe", () => {
  let base: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "runtime-identity-"));
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it("copies the bundled companion into custom_nodes and reports restart_required when the route is not loaded", async () => {
    mkdirSync(join(base, "custom_nodes"), { recursive: true });
    hoisted.resolveBase = async () => base;
    hoisted.respond = async () => new Response("Not Found", { status: 404 });

    const out = await installRuntimeIdentityProbe();

    const dest = join(base, "custom_nodes", "comfyui_mcp_probe", "__init__.py");
    const bundled = readFileSync(
      join(process.cwd(), "companion", "comfyui_mcp_probe", "__init__.py"),
    );
    expect(readFileSync(dest).equals(bundled)).toBe(true);
    expect(out).toMatchObject({
      ok: true,
      installed: true,
      up_to_date: false,
      probe_loaded: false,
      restart_required: true,
    });
  });

  it("does not rewrite an identical file, and sees a loaded probe as no restart required", async () => {
    mkdirSync(join(base, "custom_nodes"), { recursive: true });
    hoisted.resolveBase = async () => base;
    hoisted.respond = async () => new Response("Not Found", { status: 404 });
    await installRuntimeIdentityProbe();

    hoisted.respond = async () => jsonResponse({ ok: true, op: "list", probe_version: 3, baselines: [] });
    const again = await installRuntimeIdentityProbe();

    expect(again).toMatchObject({
      installed: false,
      up_to_date: true,
      bundled_probe_version: 3,
      probe_loaded: true,
      loaded_probe_version: 3,
      restart_required: false,
    });
  });

  it("flags a loaded probe with an older version as needing a restart", async () => {
    mkdirSync(join(base, "custom_nodes"), { recursive: true });
    hoisted.resolveBase = async () => base;
    hoisted.respond = async () => jsonResponse({ ok: true, op: "list", probe_version: 1, baselines: [] });

    const out = await installRuntimeIdentityProbe();

    expect(out).toMatchObject({
      installed: true,
      probe_loaded: true,
      loaded_probe_version: 1,
      bundled_probe_version: 3,
      restart_required: true,
    });
  });

  it("refuses clearly when no local custom_nodes base can be resolved", async () => {
    hoisted.resolveBase = async () => undefined;
    await expect(installRuntimeIdentityProbe()).rejects.toMatchObject({
      code: "RUNTIME_IDENTITY_INSTALL_UNAVAILABLE",
    });
  });
});
