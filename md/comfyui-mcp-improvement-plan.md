# `comfyui-mcp` Improvement Plan

## Overview

End-to-end execution of a custom-node workflow template (`moss t2i` from `ComfyUI-HSWQ-Loader-and-Tools`, running `Moody-Moss-Mix-V7.1_hswq_r128_1off_s32_convrot_int8.safetensors` with `Qwen3.5-9B` and `flux2-vae.safetensors`) exercised model discovery, template inspection, UI-to-API conversion, static validation, runtime traceback diagnosis, queue polling, and output retrieval exclusively through `comfyui-mcp`.

While the full pipeline succeeded, six concrete gaps and friction points were observed. This document captures the technical details, root causes, and concrete remediation plans for each item.

---

## Priority Matrix

| # | Area | Impact | Effort | Status | Target Files / Modules |
|---|---|---|---|---|---|
| 1 | `action:"run_template"` parity with `action:"template_schema"` (`server-template:*`) | High | Low | **Implemented (`ce9622b7`)** | `src/tools/template-schema.ts`, `src/tools/run-template.ts`, `src/tools/workflow-execute.ts` |
| 2 | `wait` / `timeout_s` support on `enqueue_workflow (action:"enqueue")` | High | Low–Medium | **Implemented** | `src/tools/workflow-execute.ts`, `src/services/prompt-waiter.ts`, `src/tools/run-template.ts` |
| 3 | Preserve `custom_nodes/<pack>` names in `get_system_stats (action:"logs")` redaction | High | Low | **Implemented** | `src/comfyui/json-guard.ts` |
| 4 | Range & type validation for suspected widget-shift in `validate` / `strip` | Medium | Medium | **Implemented** | `src/services/workflow-converter.ts`, `src/services/workflow-validator.ts` |
| 5 | `moss-image` family skill & pack documentation | Medium | Low | Planned | `plugin/skills/`, `packs/` |
| 6 | Fallback warning visibility & canonical local output path reporting | Low–Medium | Low–Medium | Planned | `src/tools/image-tools` / `src/tools/history` / `queue-manager.ts` |

---

## 1. Unify `action:"template_schema"` and `action:"run_template"` Template Resolution

### Observed Behavior
- `list_packs (action:"list_templates")` returned `"moss t2i"` under `ComfyUI-HSWQ-Loader-and-Tools`.
- `enqueue_workflow (action:"template_schema", template:"moss t2i")` succeeded, resolved `source: "server-template:ComfyUI-HSWQ-Loader-and-Tools"`, and instructed:
  `'<nodeId>.<widget_name> — pass these keys as enqueue_workflow (action:"run_template") overrides'`.
- Calling `enqueue_workflow` (`action:"run_template"`, `template:"moss t2i"`) failed with:
  `VALIDATION_ERROR: No template named "moss t2i"`.
- Root cause: `templateSchemaAction` fell back to `loadServerTemplate(name)` (`/api/workflow_templates`) when `resolvePackWorkflowFile(name)` returned `null`, whereas `runTemplateAction` only checked `resolvePackWorkflowFile(args.template)` (`packs/`).
- Workaround required: locating the `.json` file on disk, calling `get_workflow (action:"strip", path=...)`, manually patching widgets, and calling `enqueue_workflow (action:"enqueue")`.

### Implemented Solution (Commit `ce9622b7`)
1. Exported `loadServerTemplate` from `src/tools/template-schema.ts`.
2. Updated `runTemplateAction` in `src/tools/run-template.ts` to follow the identical resolution order as `template_schema`:
   - Bundled pack via `resolvePackWorkflowFile(templateName)` (`source: "pack:<name>"`).
   - Live server custom-node template via `loadServerTemplate(templateName)` (`source: "server-template:<module>"`).
3. Extracted `normalizeTemplateApiGraph(parsed)` to handle both disk-loaded pack JSONs and server-fetched template JSONs uniformly (API format pass-through or UI-to-API conversion via `convertUiToApi`).
4. Updated error handling in `runTemplateAction` so unresolvable names surface near-matches from both bundled packs and indexed server templates.
5. Included `source` in the `action:"run_template"` JSON response payload.
6. Updated the `action:"run_template"` tool description in `src/tools/workflow-execute.ts` to document support for both `list_packs (action:"list")` and `list_packs (action:"list_templates")`.
7. Added unit tests in `src/__tests__/tools/run-template.test.ts` covering server-template resolution + overrides and combined pack/server near-match errors.

---

## 2. Add `wait` and `timeout_s` Options to `enqueue_workflow (action:"enqueue")`

### Observed Behavior
- `enqueue_workflow (action:"run_template")` supports `wait: true` and `timeout_s` to block until job completion and return `outputs` and `text_outputs`.
- `enqueue_workflow (action:"enqueue")` returns immediately with `{ status: "enqueued", prompt_id, queue_remaining }` and provides no `wait` parameter.
- For dynamically constructed or modified API graphs (such as stripped/fixed workflows), tracking a 3-minute render required repeated timer waits (`schedule`) interleaved with `queue (action:"status")`, `get_system_stats (action:"logs")`, and `get_history (action:"list")`.

### Improvement Plan
1. **Schema & Parameters (`src/tools/workflow-execute.ts`)**:
   - Allow optional `wait?: boolean` (default `false`) and `timeout_s?: number` (default `300`) on `action:"enqueue"` (reusing the same parameter definitions already present for `action:"run_template"`).
   - Update `action:"enqueue"` description to document both default non-blocking mode and optional `wait: true` completion mode.
2. **Shared Wait Helper (`src/tools/run-template.ts` / `src/services/queue-manager.ts`)**:
   - Extract the completion polling loop (or WebSocket completion listener with polling fallback) currently embedded in `runTemplateAction` into a shared helper `waitForPromptCompletion(promptId, timeoutS, basePayload)`.
   - Return the same structured completion envelope on `done`:
     - `status: "completed" | "failed"`
     - `error` (when failed, with `isError: true`)
     - `text_outputs` (when present, e.g. from `ShowText|pysssss` / `HSWQMossImagePromptEnhancer`)
     - `outputs` (from `getHistory(promptId)`)
     - `asset_id` (when registered in the asset registry)
   - On timeout, return `status: "timeout"` without cancelling the running ComfyUI job, clearly stating the `prompt_id` for follow-up polling via `queue (action:"status")`.
3. **Tests**:
   - Add unit tests in `workflow-execute` / `enqueue` test suites covering `wait: false` (default), `wait: true` success with `outputs` + `text_outputs`, `wait: true` execution error (`isError: true`), and `wait: true` non-cancelling timeout.

---

## 3. Preserve `custom_nodes/<pack>` Directory Names in `get_system_stats (action:"logs")`

### Observed Behavior
- During execution of `CLIPLoaderMultiGPU` (Node 39), ComfyUI raised:
  `ImportError: cannot import name 'lowvram_available' from 'comfy.model_management'`
- `queue (action:"status")` truncated the traceback at 2000 characters before the failing frame.
- `get_system_stats (action:"logs")` contained the full traceback, but redaction masked the custom node directory name:
  `File "D:\USERFILES\ComfyUI\ComfyUI\custom_nodes\«redacted»\src\distorch2\distorch_2.py", line 41, in patched_load_models_gpu`
- Because the pack folder name was replaced with `«redacted»`, diagnosing which custom node owned the active monkey-patch required an extra recursive filesystem search across all `custom_nodes/` directories (`ComfyUI-HSWQ-Loader-and-Tools`, `comfyui-multigpu`, and `ComfyUI-SeedVR2-VideoUpscaler-with-TensorRT` all contained a `distorch_2.py`).

### Root Cause & Risk Analysis
- The log sanitizer is over-matching segments inside ComfyUI's own `custom_nodes\<pack_name>\...` path (likely triggered by regexes targeting tokens, user directories, or case-insensitive substrings inside module/package names).
- While redacting API keys, authorization headers, and OS user home directories (`C:\Users\<username>\...`) is necessary, masking ComfyUI custom-node package names destroys essential diagnostic context in Python tracebacks.

### Improvement Plan
1. **Audit Log Redaction Rules**:
   - Identify the redaction filter applied to `get_system_stats (action:"logs")` and `queue (action:"status")` tracebacks.
   - Ensure paths matching `[\\/]custom_nodes[\\/][^\\/]+` preserve the `<pack_name>` segment verbatim unless it matches an explicit secret/credential pattern (e.g. `Bearer ...`, `sk-...`, `hf_...`).
2. **Preserve Full Traceback Tail on `queue (action:"status")` / `get_history (action:"diagnose")`**:
   - When truncating tracebacks to a character cap, prioritize retaining the **tail** (the innermost frames and final `Exception: message`) rather than only the head (`execution.py` outer frames), since the failing custom node frame is almost always at the bottom of the stack.
3. **Tests**:
   - Add regression tests verifying that:
     - Traceback paths under `custom_nodes\ComfyUI-SeedVR2-VideoUpscaler-with-TensorRT\src\...` are NOT replaced with `«redacted»`.
     - Actual credentials/tokens and `Users\<username>` paths remain redacted.
     - Traceback truncation retains the final exception frame.

---

## 4. Widget-Shift Detection and Schema Bounds Checking in `validate` / `strip`

### Observed Behavior
- Converting `moss t2i.json` (UI format) produced the warning:
  `Node 55 (HSWQMossImagePromptEnhancer): skipped serialized value 0.7 before widget "top_k" — it is a frontend-only action button that /object_info does not describe. If that value was real, this node's inputs may be shifted.`
- As a direct consequence of that shift:
  - `seed` received `0` instead of `88473307084727`.
  - `temperature` received `88473307084727` instead of `0.7` (even though `/object_info` specifies `FLOAT`, `min: 0.01`, `max: 2`).
- `create_workflow (action:"validate")` does not validate numeric widget values against `/object_info` `min`/`max` bounds, so passing the converted workflow directly to `enqueue` would fail at ComfyUI validation time rather than during `validate`.

### Improvement Plan
1. **Numeric Bounds & Type Validation in `validate`**:
   - During `create_workflow (action:"validate")`, for every non-link widget input whose node definition exists in `/object_info`:
     - Check `INT` / `FLOAT` values against declared `min` and `max` metadata.
     - Emit a clear validation error or high-severity warning (e.g. `Node 55 (HSWQMossImagePromptEnhancer): input "temperature" = 88473307084727 exceeds schema max 2 (possible UI→API widget-value shift)`).
2. **Heuristic Shift Recovery Hint in `convertUiToApi` (`src/services/workflow-converter.ts`)**:
   - When the converter detects a skipped value before a widget and a subsequent value violates the target widget's `min`/`max` or `COMBO` enum while matching the *previous* widget's schema (e.g. `0.7` fits `temperature [0.01..2]` and `88473307084727` fits `seed [0..18446744073709552000]`), surface an explicit alignment warning identifying the exact shifted widget pair (`seed` / `temperature`).
3. **Tests**:
   - Add a fixture replicating the `HSWQMossImagePromptEnhancer` `widgets_values` layout (`[seed, 0.7, top_k, ...]`) and assert that `validate` catches `temperature > 2` and `strip` flags the likely shift.

---

## 5. Add `moss-image` Family Skill and Pack Guidance

### Observed Behavior
- `list_packs (action:"skill_list")` covers `krea2-txt2img`, `z-image-txt2img`, `qwen-txt2img`, `ernie-image`, `ideogram-ultra`, `flux-txt2img`, and `anima-base`, but has no entry for `moss-image` (`MOSS-Image` / `Moody-Moss-Mix`).
- Local models such as `Moody-Moss-Mix-V7.1_hswq_r128_1off_s32_convrot_int8.safetensors` could only be wired reliably by discovering the custom-node example template `moss t2i` and checking external documentation.

### Improvement Plan
1. **Create `plugin/skills/moss-image/SKILL.md`** documenting the verified `moss-image` architecture and node wiring:
   - **Diffusion Model / UNet**: `Moody-Moss-Mix-*` or `moss_image_*` loaded via `HSWQFP8E4M3UNetLoader` (`weight_dtype: "int8_tensorwise"` for HSWQ ConvRot INT8 checkpoints) or `UNETLoader`.
   - **Text Encoder**: `Qwen3.5-9B` (e.g., `Qwen3.5-9B-..._hswq_convrot_int8.safetensors`) loaded via `CLIPLoader` / `CLIPLoaderMultiGPU` with `type: "moss_image"`.
   - **VAE & Latent Space**: `flux2-vae.safetensors` (FLUX.2 32-channel latent space) paired with `EmptySD3LatentImage` / `EmptyFlux2LatentImage`; dimensions **must be multiples of 16** (recommended 1MP–2MP, e.g. `1440x1440` or `ResolutionSelector` with `multiple: 16`, `megapixels: 2`). Use `VAEDecodeTiled` (`tile_size: 512`, `overlap: 64`) for 2MP+ or lower-VRAM GPUs.
   - **Sampling Defaults**: `steps: 25` (fast/SFT) to `50` (high detail), `cfg: 2.5–3.0`, `sampler_name: "er_sde"` or `"euler"`, `scheduler: "simple"`.
   - **Optional Prompt Expansion**: `HSWQMossImagePromptEnhancer` (expands short prompts or reference images using either the connected `moss_image` `Qwen3.5-9B` CLIP or an optional `vision_llm`; falls back to encoding the raw prompt if generation raises a runtime error).
2. **Register in `list_packs (action:"skill_list")`** and optionally add a corresponding local pack under `packs/moss-image/` (if distributable weights/manifests are desired).

---

## 6. Runtime Diagnostics & Output Path Ergonomics

### 6a. Surface Custom-Node Non-Fatal Fallback Warnings in Execution Results
- **Observed Behavior**:
  During execution, `HSWQMossImagePromptEnhancer` hit a dtype mismatch in `comfy_kitchen/gated_delta.py` (`RuntimeError: expected m1 and m2 to have the same dtype, but got: float != struct c10::BFloat16`) while expanding tokens with `Qwen3.5-9B`. The node caught the exception, logged `[ERROR]` + `Final Prompt:` fallback to ComfyUI stdout, and continued to produce a valid image.
  Because the workflow completed without raising out of `execute()`, `queue (action:"status")` and `get_history (action:"list")` reported pure `success` with no indication that prompt expansion had failed and fallen back.
- **Improvement Plan**:
  When `queue (action:"status")` or `get_history (action:"list")` reports completion, optionally scan recent `/internal/logs` entries within the job's execution timestamp window `[exec_start, exec_end]` and attach a bounded `log_warnings` / `log_errors` summary if `[ERROR]` lines occurred during that run.

### 6b. Include Canonical Local Output Path in `get_history` / `get_image`
- **Observed Behavior**:
  `get_image (action:"get", filename:"ComfyUI_MossRabbit3_00001.png")` saves a copy into `%TEMP%\comfyui-images\ComfyUI_MossRabbit3_00001.png` (and returns an inline/offloaded media path), even when ComfyUI is running locally with a known `--output-directory` (`D:\USERFILES\A1111\outputs\ComfyUI`).
- **Improvement Plan**:
  When connected to a local ComfyUI instance whose output directory is known (`COMFYUI_PATH` / `--output-directory`), include `local_path` (e.g. `D:\USERFILES\A1111\outputs\ComfyUI\ComfyUI_MossRabbit3_00001.png`) alongside `Saved to:` in `get_image (action:"get")` and in `get_history (action:"list")` output entries so downstream workflows and user links can reference the canonical output file directly without duplicating lookups.
