import { describe, expect, it, vi, beforeEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { z } from "zod";

const mocks = vi.hoisted(() => ({
  getOutputImage: vi.fn(),
  viewAssetImage: vi.fn(),
  viewAssetBatch: vi.fn(),
}));

vi.mock("../../services/image-management.js", () => ({
  getOutputImage: (...a: unknown[]) => mocks.getOutputImage(...a),
  listOutputImages: vi.fn(async () => []),
  listOutputMedia: vi.fn(async () => ({ images: [] })),
  uploadImageAuto: vi.fn(),
  uploadVideoAuto: vi.fn(),
  uploadAudioAuto: vi.fn(),
  stageOutputAsInput: vi.fn(),
  extractWorkflowFromImage: vi.fn(),
}));
vi.mock("../../services/view-image.js", () => ({
  viewAssetImage: (...a: unknown[]) => mocks.viewAssetImage(...a),
  viewAssetBatch: (...a: unknown[]) => mocks.viewAssetBatch(...a),
}));

import { registerImageManagementTools } from "../../tools/image-management.js";

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  isError?: boolean;
  content: Array<{ type: string; text?: string; data?: string }>;
}>;

function getHandler(): ToolHandler {
  let handler: ToolHandler | undefined;
  const server = {
    tool: (name: string, _d: string, _s: Record<string, z.ZodTypeAny>, h: ToolHandler) => {
      if (name === "get_image") handler = h;
    },
  };
  registerImageManagementTools(server as never);
  if (!handler) throw new Error("get_image not registered");
  return handler;
}

// 1x1 transparent PNG (67 bytes)
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=";

describe('get_image (action:"view") - accept filename directly from enqueue/get_history', () => {
  beforeEach(() => {
    mocks.getOutputImage.mockReset();
    mocks.viewAssetImage.mockReset();
    mocks.viewAssetBatch.mockReset();
  });

  it("views an image by filename without an asset_id (no asset registry lookup)", async () => {
    mocks.getOutputImage.mockResolvedValueOnce({
      base64: PNG_BASE64,
      mimeType: "image/png",
    });
    const saveDir = mkdtempSync(join(tmpdir(), "cmcp-view-test-"));
    try {
      const res = await getHandler()({
        action: "view",
        filename: "HSWQ_test_00001_.png",
        subfolder: "tests",
        save_dir: saveDir,
      });
      expect(res.isError).toBeUndefined();
      expect(mocks.getOutputImage).toHaveBeenCalledWith(
        "HSWQ_test_00001_.png",
        "output",
        "tests",
        expect.objectContaining({ forInlinePreview: true }),
      );
      expect(mocks.viewAssetImage).not.toHaveBeenCalled();
      expect(res.content.some((c) => c.type === "image")).toBe(true);
    } finally {
      rmSync(saveDir, { recursive: true, force: true });
    }
  });

  it("still supports asset_id view and refuses mixed asset_id + filename", async () => {
    const h = getHandler();
    const mixed = await h({ action: "view", asset_id: "abc", filename: "x.png" });
    expect(mixed.isError).toBe(true);
    expect(mixed.content[0].text).toContain("`asset_id`");

    const empty = await h({ action: "view" });
    expect(empty.isError).toBe(true);
    expect(empty.content[0].text).toContain("get_image action:\"view\" requires `asset_id`");
    expect(mocks.getOutputImage).not.toHaveBeenCalled();
  });
});
