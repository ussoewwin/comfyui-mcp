# Forked Changelog

Changes specific to this fork ([ussoewwin/comfyui-mcp](https://github.com/ussoewwin/comfyui-mcp)). For upstream release history, see [CHANGELOG.md](./CHANGELOG.md).

## [1.0.4] - 2026-12-31

### MCP

#### Changed
- On Windows, `restart_comfyui` (`action:"restart"`) tries a ComfyUI-Manager HTTP reboot first for a local headless install instead of refusing outright. The Manager re-executes ComfyUI in place, so MCP still spawns no process. Only when no Manager reboot can be dispatched (route absent, HTTP 403 security refusal, target changed, or extra launch flags that an in-place reboot cannot replay) does it refuse before stopping anything, carrying the Manager failure reason. `action:"status"` predicts the new route (`comfyui-manager-windows`, evidence `unverified-manager-endpoint`), and the tool header documents the path.
- The `manager-restart` skill makes MCP `restart_comfyui` (`action:"restart"`) the primary path; the manual HTTP reboot stays as a fallback for older builds or a `stopped:false` result.
- See [Release Notes](https://github.com/ussoewwin/comfyui-mcp/releases/tag/v1.0.4).

## [1.0.3] - 2026-12-30

### MCP

#### Added
- `get_history` gains `action:"active"`: returns prompt IDs submitted by this MCP process (currently watched plus up to 50 recent submissions, kept after completion too) with their live running/pending/done state, so a prompt_id dropped by a client-side wait timeout can be recovered instead of blindly re-enqueueing. `enqueue_workflow` documents the client timeout vs `timeout_s` trade-off.
- `get_system_stats` `action:"logs"` gains `source` (`"buffer"` default or `"file"`) and `include_progress`: `source:"file"` searches the on-disk `comfyui.log` tail so lines pushed out of the in-memory ring buffer are still found.

#### Fixed
- `get_system_stats` `action:"logs"` no longer implies absence on a buffer-only miss: zero-match replies from the ~300-record ring buffer say it is not proof nothing was logged and point to `source:"file"`, and log lines are split apart on ANSI codes, carriage returns, and embedded timestamps before keyword filtering.
- `get_image` `action:"view"` accepts `filename` (plus optional `subfolder`/`type`) directly via the same code path as `action:"get"`, so outputs from `enqueue_workflow` or `get_history` can be inspected in one call without an asset_id lookup.
- `enqueue_workflow` refuses up front when cached `object_info` proves every node has `output_node:false` (never refusing unknown classes) and appends a terminal-output remedy (`SaveImage`/`PreviewImage`) to 400 `prompt_no_outputs` rejections.
- See [Release Notes](https://github.com/ussoewwin/comfyui-mcp/releases/tag/v1.0.3).


## [1.0.2] - 2026-12-20

### MCP

#### Added
- `moss-image-prompt-enhancer` skill: expands an image idea into a detailed MOSS-Image caption or a pixel Layout draft and compiles it into a ready-to-paste prompt (caption prose, or centered yxyx boxes from absolute xyxy pixels, with dimensions as multiples of 16 and invalid boxes rejected instead of clipped). See [Release Notes](https://github.com/ussoewwin/comfyui-mcp/releases/tag/v1.0.2).


## [1.0.1] - 2026-12-19

### MCP

#### Fixed
- See [Release Notes](https://github.com/ussoewwin/comfyui-mcp/releases/tag/v1.0.1).
