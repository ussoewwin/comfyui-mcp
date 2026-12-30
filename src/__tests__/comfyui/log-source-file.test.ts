import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = vi.hoisted(() => ({ root: "" }));
const fetchApi = vi.fn();

vi.mock("../../config.js", async () => {
  const actual = await vi.importActual<typeof import("../../config.js")>("../../config.js");
  const cfg = { ...actual.config };
  return {
    ...actual,
    isCloudMode: () => false,
    isRemoteMode: () => false,
    getComfyUIApiHost: () => "127.0.0.1:8188",
    config: new Proxy(cfg, {
      get(target, prop, receiver) {
        if (prop === "comfyuiPath") return state.root || target.comfyuiPath;
        return Reflect.get(target, prop, receiver);
      },
    }),
  };
});

vi.mock("@stable-canvas/comfyui-client", () => ({
  Client: class {
    apiURL(p: string) {
      return p;
    }
    apiHeaders() {
      return {};
    }
    async fetch(u: string, init?: RequestInit) {
      return this.fetchApi(u, init);
    }
    fetchApi = fetchApi;
    close() {}
  },
}));

const { getLogs } = await import("../../comfyui/client.js");
const { getLogsAction } = await import("../../tools/diagnostics.js");

describe("getLogs source:file and log normalization", () => {
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cmcp-logs-"));
    state.root = dir;
    fetchApi.mockReset();
  });

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    state.root = "";
  });

  it("splits ANSI/progress-glued records into individual lines before keyword filtering", async () => {
    const raw =
      "2026-12-30T11:00:00.100000 -   0%|          | 0/30 [00:00<?, ?it/s]2026-12-30T11:00:00.200000 - \u001b[A2026-12-30T11:00:01.000000 - RuntimeError: special-marker-xyz failed";
    fetchApi.mockResolvedValueOnce({ text: async () => JSON.stringify(raw) });
    const lines = await getLogs({ keyword: "special-marker-xyz", maxLines: 10 });
    expect(lines).toEqual([
      "2026-12-30T11:00:01.000000 - RuntimeError: special-marker-xyz failed",
    ]);
  });

  it("reads comfyui.log on disk via source:file so lines pushed out of the ring buffer still match", async () => {
    mkdirSync(join(dir, "user"), { recursive: true });
    writeFileSync(
      join(dir, "user", "comfyui.log"),
      [
        "[2026-12-30 09:00:00] _pickle.UnpicklingError: old-legacy-pth rejected",
        "2026-12-30T09:01:00 - normal line",
      ].join("\n"),
      "utf8",
    );
    fetchApi.mockResolvedValue({ text: async () => JSON.stringify("recent unrelated line") });

    const fromBuffer = await getLogs({ keyword: "old-legacy-pth", source: "buffer" });
    expect(fromBuffer).toEqual([]);

    const fromFile = await getLogs({ keyword: "old-legacy-pth", source: "file" });
    expect(fromFile).toEqual(["[2026-12-30 09:00:00] _pickle.UnpicklingError: old-legacy-pth rejected"]);
    expect(fetchApi).toHaveBeenCalledTimes(1); // buffer call only, file call never hits HTTP
  });

  it("getLogsAction names source:file in the zero-match note for buffer, and never claims absence for buffer-only", async () => {
    fetchApi.mockResolvedValueOnce({ text: async () => JSON.stringify("only recent") });
    const res = await getLogsAction({ keyword: "nothing-here", source: "buffer" });
    expect(res.content[0].type).toBe("text");
    expect((res.content[0] as { text: string }).text).toContain('source:"file"');
    expect((res.content[0] as { text: string }).text).toContain("NOT proof");
  });
});
