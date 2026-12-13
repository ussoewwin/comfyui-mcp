import { getJobStatus } from "./queue-manager.js";
import { getHistory } from "../comfyui/client.js";
import { logger } from "../utils/logger.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface WaitForPromptResult {
  isError?: true;
  content: Array<{ type: "text"; text: string }>;
}

/**
 * Poll a queued ComfyUI prompt until it finishes or exceeds `timeoutS`.
 * On timeout, the running/pending job is NOT cancelled — callers receive
 * `{ status: "timeout", prompt_id, message }` so they can keep polling.
 */
export async function waitForPromptCompletion(opts: {
  promptId: string;
  base: Record<string, unknown>;
  timeoutS?: number;
  logLabel: string;
}): Promise<WaitForPromptResult> {
  const { promptId, base, logLabel } = opts;
  const timeoutS = opts.timeoutS ?? 300;
  const timeoutMs = timeoutS * 1000;
  const start = Date.now();
  // Allow brief post-enqueue / history-commit visibility lag before declaring a
  // disappeared prompt lost (e.g. ComfyUI restarted or queue was cleared).
  const MAX_CONSECUTIVE_NOT_FOUND = 3;
  let consecutiveNotFound = 0;

  for (;;) {
    const status = await getJobStatus(promptId);
    if (status.done) {
      let outputs: unknown = null;
      try {
        const history = await getHistory(promptId);
        outputs = history[promptId]?.outputs ?? null;
      } catch (err) {
        logger.warn(`${logLabel}: could not fetch outputs from history`, {
          prompt_id: promptId,
          error: err instanceof Error ? err.message : err,
        });
      }
      const failed = Boolean(status.error);
      return {
        ...(failed ? { isError: true } : {}),
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                ...base,
                status: failed ? "failed" : "completed",
                ...(status.error ? { error: status.error } : {}),
                ...(status.text_outputs ? { text_outputs: status.text_outputs } : {}),
                outputs,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (status.found === false) {
      consecutiveNotFound += 1;
      if (consecutiveNotFound >= MAX_CONSECUTIVE_NOT_FOUND) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  ...base,
                  status: "lost",
                  message:
                    status.message ??
                    `Job "${promptId}" was not found in ComfyUI's queue or history (ComfyUI may have restarted or cleared the queue).`,
                },
                null,
                2,
              ),
            },
          ],
        };
      }
    } else {
      consecutiveNotFound = 0;
    }

    if (Date.now() - start >= timeoutMs) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                ...base,
                status: "timeout",
                message: `Job still ${status.running ? "running" : "pending"} after ${timeoutS}s — it was NOT cancelled. Poll queue (action:"status") with prompt_id "${promptId}" for completion.`,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    await sleep(1500);
  }
}
