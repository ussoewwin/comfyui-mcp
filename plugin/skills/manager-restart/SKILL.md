---
name: manager-restart
description: Restart ComfyUI through ComfyUI-Manager (reboot API) on Windows, where restart_comfyui (action "restart") is intentionally refused for local manual-start processes. Use whenever live code changes must be loaded without stop+start or spawning a new process manually.
---

# Restart ComfyUI via ComfyUI-Manager (Manager Reboot)

Use this skill when ComfyUI must be restarted to load updated code or custom nodes and `restart_comfyui` (action: "restart") is refused, especially on local Windows installs started manually (for example via `run_nvidia_gpu.bat` or `python main.py`).

## Why `restart_comfyui` refuses on Windows (by design, not a bug)

`restart_comfyui` with `action: "restart"` is intentionally refused for local, non-Desktop, non-proxy processes on Windows (`src/services/process-control.ts`, guard introduced in commit `d36a05c3`, issue #2990). It is a deliberate containment rule.

- Refusal shape: `stopped: false`, `started: false`, `message` starting with `Refusing to restart: On Windows, restart_comfyui does not launch ComfyUI itself ...`. Nothing is stopped.
- Reason: a process spawned by the MCP server on Windows stays inside the agent's process tree even with `detached` + `unref()`. Later agent teardown or `taskkill /T` can kill ComfyUI along with the agent.
- Built-in `restart` avoids this refusal only when one of these holds:
  - `COMFYUI_RESTART_COMMAND` is set in the MCP server's environment at startup (read from `process.env`, not from a config file), or
  - A Manager reboot branch is reached: remote target (`isRemoteMode()`), a verified EZi/CEI proxy, or a supervised ComfyUI Desktop instance (`isDesktopApp`).
- `action: "stop"` DOES stop the server on Windows even though `action: "start"` and `action: "restart"` cannot bring it back. Never call `stop` expecting a follow-up start.

## Never do these (they break servers, they are not restarts)

- Do NOT call `restart_comfyui` with `action: "stop"` and then start ComfyUI yourself.
- Do NOT spawn a new process with `Start-Process`, `Win32_Process.Create`, `subprocess.Popen`, hand-written `.bat` files, or direct `python.exe` / `python_embeded` invocations (that is a manual new-start, not a restart).
- Do NOT use `taskkill` to kill ComfyUI and start another instance.
- Do NOT edit ComfyUI-Manager `security_level`, `config.ini`, or MCP configuration to force a restart unless the user explicitly asks you to.
- Do NOT treat `curl` exit code `56` (or `HTTP 000`) from the reboot request as a failure and spawn another server. A dropped connection here is expected.

## Target URL

Use the base URL of the ComfyUI server you are managing (`<BASE_URL>`), not a hard-coded port:
- Default local instance: `http://127.0.0.1:8188` (check the configured `COMFYUI_URL` or the MCP `status` target if unsure).
- If ComfyUI runs on a non-default port or another machine, use that exact base URL.

## Correct procedure

ComfyUI-Manager's reboot endpoint makes ComfyUI restart itself in place:
- With `__COMFY_CLI_SESSION__` (comfy-cli managed): writes a `.reboot` marker file and calls `exit(0)` so comfy-cli respawns it.
- Without `__COMFY_CLI_SESSION__` (Legacy mode): calls `os.execv(sys.executable, cmds)` to re-execute the current process.

Either way, the restart is performed by ComfyUI / its manager, not by spawning a separate new process yourself.

### Step 1 - Confirm the queue is idle (via ComfyUI MCP)

Call MCP tool `queue` with `action: "list"` and confirm `running: 0` and `pending: 0`. Never restart while a render is running or queued.

### Step 2 - Record the current Manager `boot_id`

`boot_id` is regenerated (`uuid.uuid4().hex`) at every ComfyUI startup, so a changed `boot_id` proves the process actually restarted.

```bash
BASE="http://127.0.0.1:8188"   # set to your ComfyUI base URL (<BASE_URL>)
OLD_BOOT=$(curl -s -m 5 "$BASE/api/manager/boot_id")
echo "current boot_id: $OLD_BOOT"
```

Use the `/api/...` prefix for ComfyUI REST calls (`/api/manager/boot_id`, `/api/manager/reboot`, `/api/system_stats`). Both `/api/...` and unprefixed routes serve the same handlers, but ComfyUI 0.50+ logs `[DEPRECATION WARNING] ... called without the /api prefix` on unprefixed calls. Keep `$OLD_BOOT` (do not close this shell before Step 4, or copy the printed value).

### Step 3 - Trigger Manager reboot

Requests MUST be `POST` with `Content-Type: application/json` and a JSON body (`{}`). Without `Content-Type: application/json`, Manager returns HTTP 400 (`Invalid Content-Type for this endpoint`).

Try the current Manager 4.x route first, then fall back to the legacy route if the endpoint returns HTTP 404 or 405:

```bash
# Manager 4.x route:
curl -s -m 15 -X POST -H "Content-Type: application/json" -d '{}' -w "\nhttp_code=%{http_code}\n" "$BASE/api/v2/manager/reboot"
# Fallback for Manager 3.x (if the call above returned HTTP 404 or 405 without dropping the connection):
curl -s -m 15 -X POST -H "Content-Type: application/json" -d '{}' -w "\nhttp_code=%{http_code}\n" "$BASE/api/manager/reboot"
# Unprefixed legacy fallback (only if all above returned HTTP 404):
curl -s -m 15 -X POST -H "Content-Type: application/json" -d '{}' -w "\nhttp_code=%{http_code}\n" "$BASE/manager/reboot"
```

How to read the output:
- **`curl` exit code 56** or **`http_code=000`** (connection reset, empty body): normal when the server re-executes before sending an HTTP response (`os.execv` / `exit(0)`). Proceed directly to Step 4. Do NOT send another reboot and do NOT start a process.
- **HTTP 403**: security level or system-user API check refused (`is_allowed_security_level('middle')` requires `security_level` in `weak` / `normal` / `normal-` and ComfyUI's System User API). Report HTTP 403 verbatim and stop; never change security settings yourself.
- **HTTP 404 / 405 on both**: report the exact status codes and stop.

### Step 4 - Confirm restart by `boot_id` change + HTTP 200

Poll every 2 seconds (bounded, up to ~120s) until BOTH hold:
1. `/api/manager/boot_id` is non-empty and differs from `$OLD_BOOT`.
2. `/api/system_stats` returns HTTP 200.

```bash
for i in $(seq 1 60); do
  b=$(curl -s -m 3 "$BASE/api/manager/boot_id" 2>/dev/null)
  s=$(curl -s -o /dev/null -m 3 -w "%{http_code}" "$BASE/api/system_stats" 2>/dev/null)
  if [ -n "$b" ] && [ "$b" != "$OLD_BOOT" ] && [ "$s" = "200" ]; then
    echo "REBOOT_CONFIRMED old=$OLD_BOOT new=$b"
    break
  fi
  sleep 2
done
```

If it does not recover within the budget, report the measured `boot_id`, HTTP status, and read-only process state, and stop. Never start a replacement process by hand.

### Step 5 - Refresh MCP caches and verify before testing (via ComfyUI MCP)

1. Call MCP `create_workflow` with `action: "node_info"` and `refresh: true`. A restart performed outside MCP does not automatically clear comfyui-mcp's cached `/object_info` snapshot, so `refresh: true` is required.
2. Call MCP `get_system_stats` with `action: "logs"` and `max_lines: 150`. Confirm the target custom node pack appears under `Import times for custom nodes` with no import traceback. Note: on some ComfyUI / comfyui-mcp combinations, passing `keyword` to `logs` returns 0 matches even for strings that exist in the returned tail; if `keyword` filtering comes back empty unexpectedly, call `logs` WITHOUT `keyword` and a bounded `max_lines` (e.g. 150-250) and read the returned lines directly instead of concluding the logs are absent.
3. Run functional verification through ComfyUI MCP (`enqueue_workflow`, then `get_history` and `get_image` for direct visual inspection of outputs). Do not replace production verification with self-written Python scripts or direct interpreter probes.

## Checklist

1. Queue idle via MCP (`queue` `action: "list"`).
2. Save `OLD_BOOT` from `GET <BASE>/api/manager/boot_id`.
3. `POST` reboot with `Content-Type: application/json` and `{}` (`/api/v2/manager/reboot`, fallback `/api/manager/reboot`, then unprefixed). Expect possible curl `exit 56` / `HTTP 000`.
4. Poll until `boot_id` differs from `OLD_BOOT` AND HTTP 200.
5. MCP `node_info (refresh: true)` and `get_system_stats (action: "logs")`, then MCP-only tests.
6. Never use `stop`, `taskkill`, manual process spawns, or custom `.bat` launches to reload ComfyUI.

## Sources

- **Official:** https://github.com/Comfy-Org/ComfyUI-Manager (`glob/manager_server.py` `/manager/reboot` route, `_reject_non_json_content_type`, `is_allowed_security_level('middle')`, Legacy `os.execv` vs `__COMFY_CLI_SESSION__` marker; `manager_util.py` `build_restart_command`) and comfyui-mcp (`src/services/process-control.ts` `restartComfyUI` Windows refusal and `restartViaManagerReboot` call sites, commit `d36a05c3` / #2990, Manager 4.x `/v2/manager/reboot` vs legacy `/manager/reboot` route list; `src/config.ts` `comfyuiRestartCommand` from `process.env.COMFYUI_RESTART_COMMAND`; this repo `restart-windows-direct-launch.test.ts`).
- **Empirical:** Observed on local Windows ComfyUI 0.50.0 instances started manually (`python` / `.bat`, non-Desktop, `security_level = normal`): `restart_comfyui (action: "restart")` returned `stopped: false` with `Refusing to restart: On Windows, restart_comfyui does not launch ComfyUI itself ...`, whereas `POST /api/manager/reboot` with `Content-Type: application/json` and `{}` dropped the HTTP socket (`curl` exit 56 / `http_code=000`) and ComfyUI re-executed in place with a new `/api/manager/boot_id` and HTTP 200 on `/api/system_stats` without any manual respawn and without `/api` deprecation warnings. Also observed that `get_system_stats (action: "logs", keyword=...)` returned 0 matches on this setup while `logs` with `max_lines` alone returned the matching lines.
