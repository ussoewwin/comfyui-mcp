import { describe, expect, it, vi, beforeEach } from "vitest";
import type { z } from "zod";

const mocks = vi.hoisted(() => ({
  listRecentWatched: vi.fn(),
  getJobStatus: vi.fn(),
}));

vi.mock("../../services/job-watcher.js", () => ({
  JobWatcher: {
    listRecentWatched: (...a: unknown[]) => mocks.listRecentWatched(...a),
  },
}));
vi.mock("../../services/queue-manager.js", () => ({
  getJobStatus: (...a: unknown[]) => mocks.getJobStatus(...a),
}));

import { registerDiagnosticsTools } from "../../tools/diagnostics.js";

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}>;

function getHandler(): ToolHandler {
  let handler: ToolHandler | undefined;
  const server = {
    tool: (name: string, _d: string, _s: Record<string, z.ZodTypeAny>, h: ToolHandler) => {
      if (name === "get_history") handler = h;
    },
  };
  registerDiagnosticsTools(server as never);
  if (!handler) throw new Error("get_history not registered");
  return handler;
}

describe('get_history (action:"active") - prompt_id recovery after client timeout', () => {
  beforeEach(() => {
    mocks.listRecentWatched.mockReset();
    mocks.getJobStatus.mockReset();
  });

  it("is accepted by the action schema and needs no prompt_id", async () => {
    let schema: Record<string, z.ZodTypeAny> = {};
    const server = {
      tool: (name: string, _d: string, s: Record<string, z.ZodTypeAny>) => {
        if (name === "get_history") schema = s;
      },
    };
    registerDiagnosticsTools(server as never);
    expect(schema.action.safeParse("active").success).toBe(true);
    mocks.listRecentWatched.mockReturnValueOnce([]);
    const res = await getHandler()({ action: "active" });
    expect(res.isError).toBeUndefined();
    const body = JSON.parse(res.content[0].text) as { count: number; note: string };
    expect(body.count).toBe(0);
    expect(body.note).toContain("do NOT survive an MCP server restart");
  });

  it("returns running and completed prompt IDs submitted by this MCP process", async () => {
    const now = Date.now();
    mocks.listRecentWatched.mockReturnValueOnce([
      { promptId: "p-new", startTime: now - 5000, active: true },
      { promptId: "p-done", startTime: now - 60000, active: false },
    ]);
    mocks.getJobStatus
      .mockResolvedValueOnce({ running: true, pending: false, done: false })
      .mockResolvedValueOnce({ running: false, pending: false, done: true, status_str: "success" });

    const res = await getHandler()({ action: "active" });
    expect(res.isError).toBeUndefined();
    const body = JSON.parse(res.content[0].text) as {
      count: number;
      jobs: Array<{ prompt_id: string; state: string; running?: boolean; done?: boolean }>;
      note: string;
    };
    expect(body.count).toBe(2);
    expect(body.jobs[0]).toMatchObject({ prompt_id: "p-new", state: "running", running: true });
    expect(body.jobs[1]).toMatchObject({ prompt_id: "p-done", state: "success", done: true });
    expect(body.note).toContain("Do NOT re-enqueue");
  });

  it("surfaces a status-check failure for one prompt without dropping the others", async () => {
    mocks.listRecentWatched.mockReturnValueOnce([
      { promptId: "p-bad", startTime: Date.now() - 1000, active: true },
      { promptId: "p-ok", startTime: Date.now() - 2000, active: true },
    ]);
    mocks.getJobStatus
      .mockRejectedValueOnce(new Error("HTTP 500"))
      .mockResolvedValueOnce({ running: false, pending: true, done: false });

    const res = await getHandler()({ action: "active" });
    expect(res.isError).toBeUndefined();
    const body = JSON.parse(res.content[0].text) as {
      count: number;
      jobs: Array<{ prompt_id: string; state: string }>;
    };
    expect(body.count).toBe(2);
    expect(body.jobs[0].state).toBe("status_check_failed");
    expect(body.jobs[1].state).toBe("pending");
  });
});
