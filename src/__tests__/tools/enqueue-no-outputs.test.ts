import { describe, expect, it, vi, beforeEach } from "vitest";
import type { z } from "zod";

const mocks = vi.hoisted(() => ({
  enqueueWorkflow: vi.fn(),
  peekObjectInfoCache: vi.fn(),
}));

vi.mock("../../services/workflow-executor.js", () => ({
  enqueueWorkflow: (...a: unknown[]) => mocks.enqueueWorkflow(...a),
  getSystemInfo: vi.fn(),
}));
vi.mock("../../comfyui/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../comfyui/client.js")>();
  return {
    ...actual,
    getHistory: vi.fn(async () => ({})),
    peekObjectInfoCache: (...a: unknown[]) => mocks.peekObjectInfoCache(...a),
  };
});
vi.mock("../../services/prompt-waiter.js", () => ({
  waitForPromptCompletion: vi.fn(),
}));

import { registerWorkflowExecuteTools } from "../../tools/workflow-execute.js";
import { WorkflowExecutionError } from "../../utils/errors.js";

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}>;

function getHandler(): ToolHandler {
  let handler: ToolHandler | undefined;
  const server = {
    tool: (name: string, _d: string, _s: Record<string, z.ZodTypeAny>, h: ToolHandler) => {
      if (name === "enqueue_workflow") handler = h;
    },
  };
  registerWorkflowExecuteTools(server as never);
  if (!handler) throw new Error("enqueue_workflow not registered");
  return handler;
}

describe('enqueue_workflow - output-node guard and prompt_no_outputs remedy', () => {
  beforeEach(() => {
    mocks.enqueueWorkflow.mockReset();
    mocks.peekObjectInfoCache.mockReset();
    mocks.enqueueWorkflow.mockResolvedValue({ prompt_id: "pid-1", queue_remaining: 0 });
  });

  it("refuses before enqueueing when cached object_info proves no output node exists", async () => {
    mocks.peekObjectInfoCache.mockReturnValue({
      UpscaleModelLoader: { output_node: false },
      LoadImage: { output_node: false },
    });
    const res = await getHandler()({
      action: "enqueue",
      workflow: {
        "1": { class_type: "UpscaleModelLoader", inputs: { model_name: "4x.pth" } },
        "2": { class_type: "LoadImage", inputs: { image: "a.png" } },
      },
    });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("VALIDATION_ERROR");
    expect(res.content[0].text).toContain("prompt_no_outputs");
    expect(res.content[0].text).toContain("Nothing was enqueued");
    expect(mocks.enqueueWorkflow).not.toHaveBeenCalled();
  });

  it("does not pre-refuse when object_info cache is empty or has unknown node types", async () => {
    mocks.peekObjectInfoCache.mockReturnValue(null);
    await getHandler()({
      action: "enqueue",
      workflow: { "1": { class_type: "UpscaleModelLoader", inputs: {} } },
    });
    expect(mocks.enqueueWorkflow).toHaveBeenCalledTimes(1);

    mocks.peekObjectInfoCache.mockReturnValue({
      UpscaleModelLoader: { output_node: false },
    });
    await getHandler()({
      action: "enqueue",
      workflow: { "1": { class_type: "SomeCustomLoaderNotInCache", inputs: {} } },
    });
    expect(mocks.enqueueWorkflow).toHaveBeenCalledTimes(2);
  });

  it("appends a concrete remedy hint when ComfyUI itself returns prompt_no_outputs", async () => {
    mocks.peekObjectInfoCache.mockReturnValue(null);
    mocks.enqueueWorkflow.mockRejectedValueOnce(
      new WorkflowExecutionError('ComfyUI rejected the workflow (400): Prompt has no outputs', {
        status: 400,
        error: { type: "prompt_no_outputs", message: "Prompt has no outputs" },
      }),
    );
    const res = await getHandler()({
      action: "enqueue",
      workflow: { "1": { class_type: "UpscaleModelLoader", inputs: {} } },
    });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("Prompt has no outputs");
    expect(res.content[0].text).toContain("SaveImage or PreviewImage");
  });
});
