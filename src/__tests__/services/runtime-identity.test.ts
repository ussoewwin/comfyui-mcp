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
  installRuntimeIdentityProbe,
  RUNTIME_IDENTITY_ROUTE,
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

    hoisted.respond = async () => jsonResponse({ ok: true, op: "list", probe_version: 1, baselines: [] });
    const again = await installRuntimeIdentityProbe();

    expect(again).toMatchObject({
      installed: false,
      up_to_date: true,
      probe_loaded: true,
      loaded_probe_version: 1,
      restart_required: false,
    });
  });

  it("refuses clearly when no local custom_nodes base can be resolved", async () => {
    hoisted.resolveBase = async () => undefined;
    await expect(installRuntimeIdentityProbe()).rejects.toMatchObject({
      code: "RUNTIME_IDENTITY_INSTALL_UNAVAILABLE",
    });
  });
});
