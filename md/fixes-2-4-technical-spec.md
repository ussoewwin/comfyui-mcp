# Technical Specification: Fixes #2–#4 (`enqueue` Wait Mode, Windows `custom_nodes` Log Unredaction, and Numeric Bounds / Widget-Shift Validation)

- **Scope**:
  - **Fix #2**: `enqueue_workflow (action:"enqueue")` synchronous completion waiting (`wait` / `timeout_s`)
  - **Fix #3**: `get_system_stats (action:"logs")` Windows backslash `custom_nodes\<pack>` redaction preservation
  - **Fix #4**: `create_workflow (action:"validate")` numeric bounds verification and `convertUiToApi` widget-shift alignment warnings
- **Repository**: `https://github.com/ussoewwin/comfyui-mcp` (`main`)

---

## 1. Fix #2 — `wait` and `timeout_s` Support for `enqueue_workflow (action:"enqueue")`

### Problem Statement & Root Cause
Prior to this change, `enqueue_workflow (action:"run_template")` accepted `wait: true` and `timeout_s`, whereas `enqueue_workflow (action:"enqueue")` only returned `{ status: "enqueued", prompt_id, queue_remaining }` immediately. Waiting for dynamically built or modified API workflows required repeated external polling round-trips across `queue (action:"status")`, `get_system_stats (action:"logs")`, and `get_history (action:"list")`.

The polling loop was previously embedded directly inside `runTemplateAction()` (`src/tools/run-template.ts`) instead of being exposed as a shared service.

### Architecture & Implementation

1. **Shared Completion Poller (`src/services/prompt-waiter.ts`)**
   - Extracted `waitForPromptCompletion({ promptId, base, timeoutS, logLabel })` into a dedicated service module.
   - Polls `getJobStatus(promptId)` every `1500 ms` up to `(timeoutS ?? 300) * 1000` ms.
   - **On completion (`status.done`)**:
     - Fetches execution outputs from `getHistory(promptId)` (logging a non-fatal warning via `logLabel` if history lookup fails).
     - Preserves `base` fields (`status`, `prompt_id`, `queue_remaining`, optional `rejected_outputs` / `source` / `overrides_applied`) and sets `status` to `"completed"` or `"failed"`.
     - Includes `outputs`, `text_outputs` (when present, e.g. from `ShowText|pysssss` or prompt enhancer nodes), and `error` (setting `isError: true` on failure).
   - **On disappeared prompt (`status.found === false`)**:
     - Allows up to 3 consecutive `found: false` polls (handling brief post-enqueue/history-commit lag), then aborts early with `isError: true` and `status: "lost"` instead of blocking until `timeout_s`.
   - **On timeout**:
     - Returns `status: "timeout"` without cancelling the queued or running ComfyUI prompt, with a message specifying the `prompt_id` for follow-up polling via `queue (action:"status")`.

2. **Dispatcher Integration (`src/tools/workflow-execute.ts` & `src/tools/run-template.ts`)**
   - `runTemplateAction()` delegates step 4 to `waitForPromptCompletion()`.
   - `enqueue_workflow (action:"enqueue")` preserves immediate return when `wait` is omitted or `false`, and delegates to `waitForPromptCompletion()` when `args.wait` is `true` (keeping `disable_random_seed: true` enforced for caller-built graphs per `#865`).
   - Updated parameter descriptions (`wait`, `timeout_s`, `action:"enqueue"`) in `src/tools/workflow-execute.ts` and regenerated `docs/tools/workflow-execution.mdx` via `npm run docs:gen`.

3. **Unit Tests (`src/__tests__/tools/workflow-execute.test.ts`)**
   - Added 4 unit tests verifying:
     - `action:"enqueue"` with `wait: true` polling to `"completed"` with `outputs` and `text_outputs`.
     - `action:"enqueue"` with `wait: true` returning `isError: true` and `"failed"` when execution errors.
     - `action:"enqueue"` with `wait: true` returning non-cancelling `"timeout"` when `timeout_s` elapses.
     - `action:"enqueue"` with `wait: true` aborting early with `isError: true` and `status: "lost"` after 3 consecutive `found: false` polls.

---

## 2. Fix #3 — Preserving Windows `custom_nodes\<pack>` Names in Log Redaction

### Problem Statement & Root Cause
In `src/comfyui/json-guard.ts`, `scrubSecretShapedText()` runs:

```ts
out = out.replace(/[A-Za-z0-9\-._~+/=%]{24,}/g, redactOpaqueRun);
```

On POSIX paths (e.g. `/basedir/custom_nodes/ComfyUI-LTXVideo`), `/` is inside the character class, so `redactOpaqueRun` received the full path, split on `/([/.])/`, observed `parts.length > 1`, and kept word-shaped segments via `looksLikeWords()`.

On **Windows** paths (e.g. `D:\USERFILES\ComfyUI\ComfyUI\custom_nodes\ComfyUI-SeedVR2-VideoUpscaler-with-TensorRT\src\distorch2\distorch_2.py`), `\` is outside `[A-Za-z0-9\-._~+/=%]`. Consequently:
1. The regex matched `"ComfyUI-SeedVR2-VideoUpscaler-with-TensorRT"` (43 chars) as an isolated segment without `/` or `.`.
2. `redactOpaqueRun()` hit `if (parts.length === 1) return REDACTED;` before calling `looksLikeWords()`.
3. Both raw traceback lines and JSON-escaped logs replaced the custom-node pack folder with `«redacted»`, hiding which pack raised an `ImportError`.

### Architecture & Implementation

1. **Windows Path-Segment Guard (`src/comfyui/json-guard.ts`)**
   - Updated `redactOpaqueRun(run, offset, fullText)` to receive the match offset and source string from `String.prototype.replace`.
   - Added `isWindowsPathSegment(run, offset, fullText)` requiring a genuine Windows path anchor earlier in the same path token (drive letter `[A-Za-z]:\`, UNC prefix `\\server\`, or `custom_nodes\`) plus either a trailing `\` (interior directory segment) or direct `custom_nodes\` parent.
   - When `parts.length === 1`, `redactOpaqueRun` only lets `run` pass if **both** `isWindowsPathSegment(run, offset, fullText)` and `looksLikeWords(run, { mixed: 1 })` hold; otherwise it still returns `REDACTED`.

2. **Security Invariants Preserved**
   - **Embedded secrets inside Windows paths** (e.g. `D:\...\custom_nodes\QNhK3xVmZp0RtLwYc7BdEf9Gs2Ju\x.py` or hex digests) still fail `looksLikeWords()` (`> MAX_WORD_CHUNK` or interleaved digits exceeding budget) and remain redacted.
   - **Configured tokens and labelled secrets** (`api_key=`, `Bearer ...`, `hf_...`) remain caught by passes 1, 2, and 2b before pass 3 runs.
   - **JSON string escapes** (both single `"hello\n..."` and paired `"line1\nsecret-token-part-one-two-three\nline2"`) lack any Windows path anchor (`D:\`, UNC, `custom_nodes\`), so `isWindowsPathSegment()` returns `false` and standalone blobs remain redacted.

3. **Unit Tests (`src/__tests__/comfyui/log-overredaction.test.ts`)**
   - Added 6 tests covering:
     - Keeping Windows backslash custom-node traceback paths intact.
     - Keeping Windows backslash `IMPORT FAILED` pack paths intact.
     - Keeping JSON-escaped `\\` Windows paths intact.
     - Still redacting an unknown 28-char token embedded inside a Windows backslash path.
     - Still redacting a single JSON `\n` escape followed by a long hyphenated identifier.
     - Still redacting paired JSON `\n...\n` escapes around a hyphenated secret (`"line1\nsecret-token-part-one-two-three\nline2"`).

---

## 3. Fix #4 — Numeric Widget Bounds Checking & UI→API Shift Detection

### Problem Statement & Root Cause
When converting legacy UI workflows (e.g. `moss t2i.json`), `convertUiToApi()` encountered a serialized extra value (`0.7`) before `top_k` (`INT`) on `HSWQMossImagePromptEnhancer`:
1. `widgets_values` held an extra leading entry (`[0, 88473307084727, 0.7, 64, ...]`) for `seed` (`INT`), `temperature` (`FLOAT`, `min: 0.01, max: 2`), and `top_k` (`INT`, `min: 0, max: 1000`).
2. `0` fit `seed` (`INT`), and `88473307084727` passed `typeof === "number"` for `temperature` (`FLOAT`), so `skipSerializedActionWidgets()` only triggered at `top_k` (`INT`), skipping `0.7` and leaving `temperature = 88473307084727`.
3. `validateWorkflow()` (`create_workflow (action:"validate")`) only validated combo options (`checkComboValues`) and did not check `INT`/`FLOAT` values against `/object_info` `min`/`max` or integer constraints, allowing `temperature: 88473307084727` to pass static validation until ComfyUI rejected `/prompt`.

### Architecture & Implementation

1. **Schema Numeric Bounds Validation (`src/services/workflow-validator.ts`)**
   - Added `checkNumericWidgetBounds(nodeId, classType, inputs, issues, objectInfo)` invoked for every installed node in `validateWorkflow()`.
   - Evaluates literal numeric inputs whose `/object_info` type (or `cfg.widgetType`) is `INT` / `FLOAT` (skipping graph connections `[sourceId, outIdx]` and non-numeric placeholders).
   - Emits `severity: "error"` with `kind: "value_out_of_range"` when:
     - Value is non-finite (`NaN`, `±Infinity`).
     - Value violates declared `cfg.min` or `cfg.max` (except `-1` on `*seed*` inputs, which is preserved as a randomize sentinel).
     - `INT`-only widget receives a non-integer numeric value (e.g. `0.7` shifted onto `top_k`).

2. **UI→API Shift Alignment Warning (`src/services/workflow-converter.ts`)**
   - Collects any values skipped by `skipSerializedActionWidgets()` per node (`skippedActionValues`).
   - After mapping the node's positional widgets, if any mapped `INT`/`FLOAT` widget landed outside its declared `[min..max]` bounds while at least one skipped value on that node fits those bounds and type, emits an explicit alignment warning:
     ```text
     Node <id> (<classType>): input "<name>" = <val> is outside schema bounds [<min>..<max>], while skipped value <skipped> fits — widget values are likely shifted.
     ```
   - Preserves conservative non-mutating conversion semantics (reporting rather than silently guessing positional rewrites) while making shifted parameters immediately visible in both `strip` and `validate`.

3. **Unit Tests (`src/__tests__/services/workflow-validator.test.ts`)**
   - Added 4 tests covering:
     - Out-of-bounds `FLOAT` (`temperature: 88473307084727` vs `[0.01..2]`) returning `valid: false` and `kind: "value_out_of_range"`.
     - Non-integer value on an `INT` widget (`top_k: 0.7`) returning `valid: false` and `kind: "value_out_of_range"`.
     - Permitting `-1` as a randomize sentinel on `seed` widgets (`valid: true`).
     - End-to-end UI→API validation of a shifted `HSWQMossImagePromptEnhancer` node surfacing both the `value_out_of_range` error and the `"likely shifted"` alignment warning naming `temperature` and `0.7`.

---

## 4. Modified Files & Verification Summary

### Modified / Added Files
- `src/services/prompt-waiter.ts` (new)
- `src/tools/run-template.ts`
- `src/tools/workflow-execute.ts`
- `docs/tools/workflow-execution.mdx`
- `src/comfyui/json-guard.ts`
- `src/services/workflow-validator.ts`
- `src/services/workflow-converter.ts`
- `src/__tests__/tools/workflow-execute.test.ts`
- `src/__tests__/comfyui/log-overredaction.test.ts`
- `src/__tests__/services/workflow-validator.test.ts`

### Verification Results
| Check | Command | Result |
|---|---|---|
| TypeScript build | `npm run build` (`tsc`) | Passed (0 errors) |
| Locale completeness | `npm run i18n:check` | Passed (11 locales, 183 keys, 100%) |
| Tool vocabulary guard | `npm run check:vocabulary` | Passed (1,955 files, 0 dead refs) |
| Unknown-collapse gate | `npm run check:unknown-collapse` | Passed (0 sites) |
| Vocabulary ledger check | `npm run vocab:export -- --check` | Passed (38 core, 96 panel, 160 dead) |
| Docs MDX & link checks | `npm run check:docs-mdx` & `npm run check:docs-links` | Passed (314 MDX files, 315 pages) |
| Affected test suites (post-hardening `01f91402`) | `npx vitest run ...` (5 suites) | **162 / 162 passed** |
| Full unit test suite (`4e1d7e3b`) | `npm run test:vitest` | **814 / 814 files passed (15,058 passed, 8 skipped)** |
