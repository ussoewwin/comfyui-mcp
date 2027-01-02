import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getSystemInfo } from "../services/workflow-executor.js";
import { errorToToolResult } from "../utils/errors.js";
import { getLogsAction } from "./diagnostics.js";
import { healthCheckAction } from "./health-check.js";
import {
  callRuntimeIdentityProbe,
  collectRuntimeWorkerState,
  installRuntimeIdentityProbe,
} from "../services/runtime-identity.js";

/**
 * The server/machine READS collapsed into one action-parameterized
 * `get_system_stats` tool (0.50.0 surface consolidation, slice 13): three
 * tools, three actions.
 *
 * The slice originally folded six. Review took the RFC's documented fallback
 * for three of them and left `clear_vram`, `report_issue` and `calculate`
 * STANDALONE: the first is the OOM panic button and belongs at one call's
 * reach, the second files a PUBLIC GitHub issue and had no business on a tool
 * named 'get system stats', and the third is a pure offline utility with
 * nothing to do with server state. What is left here is coherent — three
 * read-only views of the same connected server.
 *
 * SHAPE: a FLAT object with an `action` enum — deliberately NOT a
 * z.discriminatedUnion, which the MCP SDK renders as a schema with ZERO visible
 * parameters, hiding every input from the model.
 *
 * REQUIREDNESS: only `action` can be schema-required — `max_lines`/`keyword`
 * belong to "logs" and `model_categories`/`recent_errors` to "health", and
 * none of them is required by anything ("stats" takes no parameters at all).
 * Every VALUE constraint the old tools had is unchanged at the zod layer:
 * `max_lines` keeps its .int().min(1).max(2000) and `recent_errors` its
 * .int().min(0).max(200), so an out-of-range value fails exactly where it did
 * before. There is therefore no per-action presence guard on this tool — no
 * action has a required field — and adding one would be inventing a refusal
 * the old tools never had.
 *
 * READ-ONLY except the fork-added "identity" action: its mode:"install"
 * copies the bundled comfyui_mcp_probe companion node into the local
 * ComfyUI custom_nodes directory, and its "baseline" mode stores live object
 * references in the ComfyUI process memory for strict `is` comparisons.
 * Nothing here leaves the machine.
 */
type IdentityMode =
  | "snapshot"
  | "baseline"
  | "compare"
  | "list"
  | "clear"
  | "install"
  | "worker_state"
  | "log_capture_start"
  | "log_capture_stop"
  | "trajectory_status"
  | "trajectory_compare"
  | "trajectory_clear";

async function identityAction(args: {
  mode?: IdentityMode;
  name?: string;
  targets?: string[];
  reference?: string;
  candidate?: string;
  slot?: string;
  seeds?: number[];
  show_steps?: boolean;
}): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  const mode = args.mode ?? "snapshot";
  let result: unknown;
  if (mode === "install") {
    result = await installRuntimeIdentityProbe();
  } else if (mode === "worker_state") {
    result = await collectRuntimeWorkerState();
  } else {
    const body: Record<string, unknown> = { op: mode };
    if (args.name !== undefined) body.name = args.name;
    if (args.targets !== undefined) body.targets = args.targets;
    if (args.reference !== undefined) body.reference = args.reference;
    if (args.candidate !== undefined) body.candidate = args.candidate;
    if (args.slot !== undefined) body.slot = args.slot;
    if (args.seeds !== undefined) body.seeds = args.seeds;
    if (args.show_steps !== undefined) body.show_steps = args.show_steps;
    result = await callRuntimeIdentityProbe(body);
  }
  return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
}

export function registerSystemStatsTools(server: McpServer): void {
  const ACTIONS = ["stats", "logs", "health", "identity"] as const;
  server.tool(
    "get_system_stats",
    "Inspect the connected ComfyUI server: what it is running on, what it has logged, and whether it is healthy enough to dispatch work to. Read-only except the identity action's install mode and its in-memory baseline store. Driven by the `action` parameter:\n" +
      '- action:"stats" — Get system information from the connected ComfyUI server: GPU device(s), total/free VRAM, ComfyUI/Python/PyTorch versions, and OS details. Requires a running ComfyUI server (works against local or remote targets); read-only, takes no parameters. Returns the raw /system_stats JSON. Use to confirm connectivity and check available VRAM before enqueuing large workflows. Errors if the server is unreachable.\n' +
      '- action:"logs" - Get ComfyUI server runtime logs. Useful for debugging execution errors, model loading issues, missing nodes, and Python tracebacks. `max_lines` tails the end (default 100), `keyword` filters case-insensitively. `source` selects where to read from: `"buffer"` (default, ComfyUI in-memory /internal/logs ring buffer of only ~300 records - 0 matches does NOT prove nothing was logged) or `"file"` (the on-disk comfyui.log on a local ComfyUI, which retains earlier lines that were pushed out of the ring buffer).\n' +
      '- action:"health" — Pre-flight diagnostic for the connected ComfyUI: one call that aggregates the signals an agent should check before dispatching a batch. Reports ComfyUI version/Python/PyTorch, the MCP process Node version and TLS trust settings (proxy names only), GPU name + VRAM free/total, system RAM free, queue depth (running + pending), per-category /models populations (catches empty dropdowns from a misconfigured extra_model_paths.yaml), and recent errors from /internal/logs. Read-only — no mutation. Use this when a job fails for an unexpected reason, before a long batch run, or to confirm a remote ComfyUI is healthy. Originally contributed by github.com/joaolvivas.\n' +
      '- action:"identity" — Read in-process Python object identities (strict `is`) inside the running ComfyUI process for isolation gates such as Gate A, via the bundled comfyui_mcp_probe companion node. `mode` picks the operation: "snapshot" (default) returns each target\'s id/module/qualname/code position; "baseline" stores the current live object references under `name` (default "default") in the ComfyUI process; "compare" re-resolves the stored targets and reports whether each is the SAME object as at baseline time (all_unchanged + changed[]); "list" lists baselines; "clear" removes one; "install" copies the companion node into the local ComfyUI custom_nodes directory (restart ComfyUI first; remote ComfyUI cannot auto-install); "worker_state" runs a one-node workflow (MCPProbeRuntimeState) on the ComfyUI prompt worker thread and returns the HSWQ ConvRot scope flags read on that thread (`_int8_quant_conv_tls.active`, `_should_inject_int8_conv({})`); "log_capture_start" / "log_capture_stop" open and close a temporary root-logger DEBUG capture window and return captured "clip unexpected" / "unet unexpected" / "unet missing" / "clip missing" lines (start -> run the load workflow -> stop); "trajectory_status" lists stored trajectory slots; "trajectory_compare" compares trajectory slots `reference` and `candidate` (common seeds or `seeds`) and returns per-seed final cosine, max step drop, verdicts and the Gate C pass condition; "trajectory_clear" removes `slot` or all slots. `targets` overrides the built-in Gate A preset with dotted attribute paths. Read-only except mode:"install" and the in-memory baseline store.',
    {
      action: z
        .enum(ACTIONS)
        .describe(
          'Which read to perform. "stats" takes no other parameters; "logs" takes `max_lines`/`keyword` and optionally `source`/`include_progress`; "health" takes `model_categories`/`recent_errors`; "identity" takes optional `mode`/`name`/`targets`. None of them is required.',
        ),
      source: z
        .enum(["buffer", "file"])
        .optional()
        .describe(
          'action:"logs" — "buffer" (default) reads ComfyUI /internal/logs (in-memory ring buffer, ~300 records: 0 matches is NOT proof of absence). "file" reads comfyui.log on disk (requires local ComfyUI / COMFYUI_PATH) for full retained history.',
        ),
      include_progress: z
        .boolean()
        .optional()
        .describe(
          'action:"logs" — set true to include tqdm progress-bar redraw lines (excluded by default for readability).',
        ),
      max_lines: z
        .number()
        .int()
        .min(1)
        .max(2000)
        .optional()
        .describe(
          'action:"logs" — maximum number of log lines to return from the end (default: 100).',
        ),
      keyword: z
        .string()
        .optional()
        .describe(
          'action:"logs" — filter log lines containing this keyword (case-insensitive). Examples: \'error\', \'warning\', \'VRAM\', a node name.',
        ),
      model_categories: z
        .array(z.string())
        .optional()
        .describe(
          'action:"health" — override the model categories to poll (defaults to checkpoints, diffusion_models, loras, vae, text_encoders, controlnet).',
        ),
      recent_errors: z
        .number()
        .int()
        .min(0)
        .max(200)
        .optional()
        .describe(
          'action:"health" — how many recent error/traceback lines to include from /internal/logs (default 20, max 200).',
        ),
      mode: z
        .enum([
          "snapshot",
          "baseline",
          "compare",
          "list",
          "clear",
          "install",
          "worker_state",
          "log_capture_start",
          "log_capture_stop",
          "trajectory_status",
          "trajectory_compare",
          "trajectory_clear",
        ])
        .optional()
        .describe(
          'action:"identity" — which probe operation: "snapshot" (default) reads current identities; "baseline" stores named live object references in the ComfyUI process; "compare" checks strict `is` identity against that baseline; "list" lists baselines; "clear" deletes one; "install" copies the bundled companion into the local custom_nodes (restart ComfyUI afterwards); "worker_state" enqueues a one-node MCPProbeRuntimeState workflow and returns the HSWQ ConvRot scope flags read on the prompt worker thread; "log_capture_start"/"log_capture_stop" capture DEBUG log lines (clip/unet unexpected/missing) around a workflow; "trajectory_status"/"trajectory_compare"/"trajectory_clear" inspect, compare and clear per-step latent trajectories stored by the MCPProbeTrajectorySampler workflow node.',
        ),
      name: z
        .string()
        .optional()
        .describe('action:"identity" — baseline name for "baseline"/"compare"/"clear" (default "default").'),
      targets: z
        .array(z.string())
        .optional()
        .describe(
          'action:"identity" — custom dotted attribute paths to inspect (e.g. "comfy.ops.mixed_precision_ops") instead of the built-in Gate A preset; used by "snapshot" and "baseline".',
        ),
      reference: z
        .string()
        .optional()
        .describe(
          'action:"identity" mode:"trajectory_compare" — reference trajectory slot name (e.g. "fp16").',
        ),
      candidate: z
        .string()
        .optional()
        .describe(
          'action:"identity" mode:"trajectory_compare" — candidate trajectory slot name (e.g. "int8").',
        ),
      slot: z
        .string()
        .optional()
        .describe(
          'action:"identity" mode:"trajectory_clear" — trajectory slot to delete (omit or "all" to clear all slots).',
        ),
      seeds: z
        .array(z.number().int())
        .optional()
        .describe(
          'action:"identity" mode:"trajectory_compare" — optional seed subset; default is every seed present in both slots.',
        ),
      show_steps: z
        .boolean()
        .optional()
        .describe(
          'action:"identity" mode:"trajectory_compare" — include per-step x/x0 cosine arrays for each seed.',
        ),
    },
    async (args) => {
      try {
        switch (args.action) {
          case "stats":
            return {
              content: [
                { type: "text" as const, text: JSON.stringify(await getSystemInfo(), null, 2) },
              ],
            };
          case "logs":
            return await getLogsAction({
              max_lines: args.max_lines,
              keyword: args.keyword,
              source: args.source,
              include_progress: args.include_progress,
            });
          case "health":
            return await healthCheckAction({
              model_categories: args.model_categories,
              recent_errors: args.recent_errors,
            });
          case "identity":
            return await identityAction({
              mode: args.mode,
              name: args.name,
              targets: args.targets,
              reference: args.reference,
              candidate: args.candidate,
              slot: args.slot,
              seeds: args.seeds,
              show_steps: args.show_steps,
            });
          default: {
            // Unreachable given the zod enum, but a clear runtime guard beats a
            // silent undefined if the schema and switch ever drift apart.
            const exhaustive: never = args.action;
            throw new Error(
              `Unknown get_system_stats action "${String(exhaustive)}". Expected one of: ${ACTIONS.join(", ")}.`,
            );
          }
        }
      } catch (err) {
        return errorToToolResult(err);
      }
    },
  );
}
