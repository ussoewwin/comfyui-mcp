# Technical Specification: Unifying `action:"run_template"` with `action:"template_schema"` for Custom-Node Server Templates

- **Scope**: `enqueue_workflow (action:"run_template")` & `enqueue_workflow (action:"template_schema")`
- **Upstream PR**: `https://github.com/artokun/comfyui-mcp/pull/3067` (`fix/run-template-server-templates`)
- **Fork Commits**: `ce9622b7`, `168e6d9f`, `2fced01f` (`https://github.com/ussoewwin/comfyui-mcp`, PR branch `b98c122e`)

---

## 1. Problem Statement & Root Cause

In `comfyui-mcp`, `enqueue_workflow` exposes two paired actions intended to form a strict `schema → run` round-trip:

1. `enqueue_workflow (action:"template_schema", template)` — inspects a named workflow template and emits overridable widget slots keyed as `<nodeId>.<widget_name>`, with `slot_key_format`:
   ```text
   <nodeId>.<widget_name> — pass these keys as enqueue_workflow (action:"run_template") overrides
   ```
2. `enqueue_workflow` (`action:"run_template"`) — resolves the same named template, applies `<nodeId>.<widget_name>` widget overrides via `modifyWorkflow`, and enqueues the graph.

### Architectural Divergence Before the Fix

| Stage | `templateSchemaAction` (`src/tools/template-schema.ts`) | `runTemplateAction` (`src/tools/run-template.ts`) |
|---|---|---|
| 1. Bundled pack lookup | `resolvePackWorkflowFile(name)` (`packs/<name>/workflow.json`) | `resolvePackWorkflowFile(args.template)` (`packs/<name>/workflow.json`) |
| 2. Server template fallback | `loadServerTemplate(name)` (`/api/workflow_templates`) | **Missing** — immediately threw `ValidationError("No template named ...")` |
| 3. Source attribution | Returns `source: "pack:<name>"` or `"server-template:<module>"` | Omitted |
| 4. Error taxonomy | Distinguishes ambiguous (`<module>/<name>`), HTTP/fetch error, unreachable, and not-found | Only emitted `No template named "..."` with bundled-pack near-matches |

### Concrete Failure Mode

When a custom node pack registers an example workflow via ComfyUI's `/api/workflow_templates` index (for example, `ComfyUI-HSWQ-Loader-and-Tools` registering `"moss t2i"`):

1. `list_packs (action:"list_templates")` lists `"moss t2i"` under `ComfyUI-HSWQ-Loader-and-Tools`.
2. `enqueue_workflow (action:"template_schema", template:"moss t2i")` succeeds with `source: "server-template:ComfyUI-HSWQ-Loader-and-Tools"` and returns all overridable `<nodeId>.<widget_name>` keys.
3. Calling `enqueue_workflow` (`action:"run_template"`, `template:"moss t2i"`) fails with:
   ```text
   VALIDATION_ERROR: No template named "moss t2i". Available templates: anima, ...
   ```

This forced callers to abandon `action:"run_template"`, locate the workflow JSON on disk manually, run `get_workflow (action:"strip", path=...)`, manually patch the resulting API graph, and submit it via `enqueue_workflow (action:"enqueue")`.

---

## 2. Design & Execution Pipeline

To eliminate duplication and guarantee identical behavior between `action:"template_schema"` and `action:"run_template"`, `loadServerTemplate()` is exported directly from `src/tools/template-schema.ts` and shared by `runTemplateAction()` in `src/tools/run-template.ts`.

### End-to-End Resolution & Execution Flow

```text
enqueue_workflow (action:"run_template") — template, overrides, wait, timeout_s, disable_random_seed
  │
  ├─ templateName = args.template.trim()
  │
  ├─ 1. Bundled Pack Lookup: resolvePackWorkflowFile(templateName)
  │     ├─ Found  ──► readFileSync + JSON.parse ──► source = "pack:<templateName>"
  │     └─ Null   ──► 2. Server Template Fallback: loadServerTemplate(templateName)
  │                     ├─ GET ${getComfyUIBaseUrl()}/api/workflow_templates (with getComfyUIAuthHeaders())
  │                     ├─ resolveTemplateFromIndex(index, templateName)
  │                     │    ├─ Ambiguous (`kind: "ambiguous"`) ──► ValidationError("Could not resolve template ... Candidates: <mod>/<name>, ...")
  │                     │    ├─ Unavailable (`kind: "unavailable"`) ──► ValidationError("Could not resolve template ...")
  │                     │    └─ Not found (`kind: "not-found"`) ──► ValidationError("No template named ... Did you mean: <packs + server near-matches>?")
  │                     └─ Fetch JSON from candidate endpoints in order:
  │                          - Core (`comfyui-workflow-templates`): `/templates/` → `/api/workflow_templates/<module>/` → `/extensions/<module>/example_workflows/`
  │                          - Custom-node modules: `/api/workflow_templates/<module>/` → `/extensions/<module>/example_workflows/` → `/templates/`
  │                        ──► { ok: true, graph, source: "server-template:<module>" }
  │
  ├─ 3. Graph Normalization: normalizeTemplateApiGraph(parsed)
  │     ├─ isApiFormat(parsed) ──► return parsed
  │     ├─ isUiFormat(parsed)  ──► getObjectInfo() + convertUiToApi(parsed, objectInfo)
  │     └─ Neither             ──► ValidationError("Template workflow is neither UI nor API format ...")
  │
  ├─ 4. Override Translation: overridesToOps(workflow, overrides)
  │     ├─ Splits on FIRST dot: "<nodeId>.<widget_name>" (preserves nested V3 DYNAMICCOMBO "<combo>.<leaf>" keys)
  │     ├─ Rejects missing node IDs, missing widget names, and graph connections (isLinkRef)
  │     └─ Applies via modifyWorkflow(workflow, ops)
  │
  ├─ 5. Enqueue: enqueueWorkflow(workflow, { disable_random_seed })
  │     └─ Returns { status: "enqueued", template, source, prompt_id, queue_remaining, rejected_outputs?, overrides_applied }
  │
  └─ 6. Optional Wait (when wait: true)
        └─ Polls getJobStatus(prompt_id) until done or timeout_s (non-cancelling on timeout)
```

### Key Design Properties

- **Single source of truth for server template resolution**: Reusing `loadServerTemplate` guarantees that reverse-proxy base paths (`getComfyUIBaseUrl()`), gateway authentication headers (`getComfyUIAuthHeaders()`), JSON guard classification (`readComfyJson` / `classifyNonJson`), qualified `<module>/<name>` disambiguation, and multi-endpoint fallback (`/templates/`, `/api/workflow_templates/`, `/extensions/`) behave identically across `action:"template_schema"` and `action:"run_template"`.
- **Uniform UI-to-API conversion**: Replacing file-only `loadTemplateApiGraph(wfFile: string)` with `normalizeTemplateApiGraph(parsed: unknown)` ensures both disk-backed bundled packs and HTTP-fetched server templates follow the exact same `isApiFormat` / `isUiFormat` + `convertUiToApi` path.
- **Explicit `source` provenance**: Adding `source` (`"pack:<name>"` or `"server-template:<module>"`) to the `action:"run_template"` response payload lets callers verify which template provider satisfied an unqualified name.

---

## 3. Error Classification Semantics

`loadServerTemplate()` returns a discriminated `ServerTemplateResult` (`{ ok: true; graph: unknown; source: string } | { ok: false; kind: ServerTemplateErrorKind; error: string; available: string[]; ... }`). `runTemplateAction()` branches directly on `serverRes.kind`:

| `serverRes.kind` | Trigger Conditions | Thrown `ValidationError` Format | Rationale |
|---|---|---|---|
| `"ambiguous"` | Same template name exists in multiple custom-node modules | `Could not resolve template "<name>": <serverRes.error> Candidates: <modA>/<name>, <modB>/<name>.` | Avoids falsely claiming `"No template named ..."` when multiple valid matches exist; surfaces exact qualified `<module>/<name>` identifiers. |
| `"unavailable"` | ComfyUI unreachable, `/api/workflow_templates` returns non-2xx HTTP status or non-JSON body, or indexed template JSON fails to fetch | `Could not resolve template "<name>": <serverRes.error>` | Never claims a template does not exist when the server could not be reached or failed to answer. |
| `"not-found"` | `/api/workflow_templates` answered cleanly without matching `<name>` | `No template named "<name>". Did you mean: <nearPacks + nearServer>? (<serverRes.error>) Use list_packs to browse all templates.` | Combines near-matches from both bundled packs and indexed server templates only when the index was actually consulted. |

---

## 4. File-by-File Change Summary

### 1. `src/tools/template-schema.ts`
- Exported `ServerTemplateErrorKind` (`"not-found" | "ambiguous" | "unavailable"`), `ServerTemplateResult`, and `loadServerTemplate(name)`.
- Tagged every failure path in `loadServerTemplate` with its structured `kind` and updated `templateSchemaAction` to check `if (!res.ok)`.
- Reordered candidate URLs so custom-node modules (`module !== "comfyui-workflow-templates"`) try `/api/workflow_templates/<module>/` and `/extensions/<module>/example_workflows/` before `/templates/`, preventing a same-named core template from shadowing a custom-node template.

### 2. `src/tools/run-template.ts`
- Imported `loadServerTemplate` from `./template-schema.js`.
- Refactored `loadTemplateApiGraph(wfFile)` into `normalizeTemplateApiGraph(parsed)` so JSON parsing is separated from UI/API normalization.
- Updated `runTemplateAction` step 1 to trim `args.template`, check `resolvePackWorkflowFile(templateName)`, and fall back to `loadServerTemplate(templateName)`.
- Switched on `serverRes.kind` (`"ambiguous"` / `"unavailable"` → `Could not resolve template ...`, `"not-found"` → `No template named ...` with merged pack + server `nearMatches`).
- Added `source` to the `base` response object returned for both immediate (`wait: false`) and awaited (`wait: true`) executions.

### 3. `src/tools/workflow-execute.ts`
- Updated the `action:"run_template"` tool description from:
  `run a named workflow template (a bundled pack from list_packs)`
  to:
  `run a named workflow template (a bundled pack from list_packs action:"list" or a custom-node-contributed workflow template from list_packs action:"list_templates")`.

### 4. `docs/tools/workflow-execution.mdx`
- Regenerated via `npm run docs:gen` so the published tool reference matches the updated `enqueue_workflow` schema description.

### 5. `src/__tests__/tools/run-template.test.ts`
Made the entire suite hermetic by stubbing `globalThis.fetch` in `beforeEach` (returning `{}` for `/api/workflow_templates`) and restoring via `vi.unstubAllGlobals()` in `afterEach`, and added six unit tests:
1. **`resolves and runs a custom-node-contributed server template when not a bundled pack`**: Mocks `/api/workflow_templates` returning `{"ComfyUI-HSWQ-Loader-and-Tools": ["moss t2i"]}` and `/api/workflow_templates/ComfyUI-HSWQ-Loader-and-Tools/moss%20t2i.json` returning `TEMPLATE_GRAPH`; asserts overrides (`6.text`, `3.steps`) are applied to the enqueued graph and `out.source === "server-template:ComfyUI-HSWQ-Loader-and-Tools"`.
2. **`includes near-matches from server templates when neither pack nor server resolves`**: Mocks `/api/workflow_templates` with `"moss t2i"`, queries `"moss"`, and asserts `No template named "moss"` plus `ComfyUI-HSWQ-Loader-and-Tools/moss t2i` in the error output without enqueueing.
3. **`surfaces ambiguity without claiming the template does not exist`**: Mocks `/api/workflow_templates` with `{"pack-a": ["shared"], "pack-b": ["shared"]}`, queries `"shared"`, and asserts `Could not resolve template` (and NOT `No template named`), plus both `pack-a/shared` and `pack-b/shared` candidates.
4. **`reports unavailable (not 'No template named') when ComfyUI is unreachable`**: Mocks `fetch` rejecting with `TypeError("fetch failed")` and asserts `Could not resolve template` + `"unreachable"` (and NOT `No template named`).
5. **`reports unavailable (not 'No template named') when /api/workflow_templates returns HTTP 502`**: Mocks `502 Bad Gateway` and asserts `Could not resolve template` + `"502"` (and NOT `No template named`).
6. **`prefers custom-node module endpoint over /templates/<name>.json so a same-named core template cannot shadow it`**: Mocks both `/templates/shared.json` and `/api/workflow_templates/MyPack/shared.json`, and asserts the module graph is enqueued with `source: "server-template:MyPack"` without fetching `/templates/shared.json`.

---

## 5. Verification Results

| Check | Command | Result |
|---|---|---|
| TypeScript lint / build | `npm run lint` (`tsc --noEmit`) & `npm run build` | Passed (0 errors) |
| Targeted template & execution suites (`b98c122e` / `2fced01f`) | `npx vitest run src/__tests__/tools/run-template.test.ts src/__tests__/tools/template-schema.test.ts src/__tests__/tools/html-instead-of-json.test.ts src/__tests__/tools/workflow-execute.test.ts` | 75 / 75 passed on PR branch (`b98c122e`); 79 / 79 passed on `main` (`2fced01f`) |
| Full unit test suite (`ce9622b7`) | `npm run test:vitest` | 814 / 814 test files passed (15,045 passed, 8 skipped) |
| Locale completeness | `npm run i18n:check` | Passed (11 locales, 183 keys, 100%) |
| Tool vocabulary guard | `npm run check:vocabulary` | Passed (1,955 files on `main`, 0 dead refs) |
| Unknown-collapse gate | `npm run check:unknown-collapse` | Passed (0 sites, no new collapses) |
| Vocabulary ledger check | `npm run vocab:export -- --check` | Passed (38 core, 96 panel, 160 dead) |
| Docs MDX & link checks | `npm run check:docs-mdx` & `npm run check:docs-links` | Passed (314 MDX files, 315 pages) |

---

## 6. Deployment & Branch Hygiene Notes

- **Local MCP runtime**: `comfyui-mcp` executes compiled JavaScript from `dist/` (`node dist/index.js`). Running `npm run build` updates `dist/tools/run-template.js`, `dist/tools/template-schema.js`, and `dist/tools/workflow-execute.js`; an active MCP server process picks up the updated build on its next restart.
- **Upstream PR isolation**: The fork's `main` branch also carries local planning documentation under `md/`. The upstream PR (`artokun/comfyui-mcp#3067`) was cut cleanly from upstream `f1ed0484` onto `fix/run-template-server-templates` containing only the functional commits (`7bf711e0`, `6537a4aa`, `b98c122e`) across the 5 code/test/doc files.
