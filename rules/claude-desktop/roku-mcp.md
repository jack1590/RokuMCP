# roku-mcp Usage — Claude Desktop system prompt

> Claude Desktop doesn't auto-load files from the project. Paste the body below (everything from the first `# roku-mcp Usage` header onward) into **Settings → Profile / System Prompt** (or into the first message of every conversation) for the most reliable behavior.

---

# roku-mcp Usage

The [`roku-mcp`](https://www.npmjs.com/package/roku-mcp) MCP server exposes the full Roku developer toolchain over MCP — deploy, ECP remote control, SceneGraph inspection, screenshots, the BrightScript debug console, the BrightScript profiler, Perfetto tracing, and runtime UI mutation via the [roku-test-automation](https://github.com/triwav/roku-test-automation) On-Device Component. When any `roku_*` (or `analyze_bsprof`, `analyze_perfetto`, `query_perfetto`, `compare_*`) tool is available, follow this guide.

## Server name and tool invocation

Whatever name the user gave this MCP server in their client config (typically `roku`) is the only valid prefix. **Use the tool names exactly as they appear in your tool list** — do not invent prefixes like `user-roku`, `local-roku`, or `roku-mcp`. If a call fails with `MCP server does not exist: <name>`, re-check the actual server name in your available tools and retry; do not guess a different prefix.

## Tool surface at a glance

| Category | Tools |
|---|---|
| Discovery & device | `roku_discover`, `roku_query_device_info`, `roku_query_active_app`, `roku_sleep` |
| Deploy | `roku_deploy`, `roku_delete_dev_channel`, `roku_launch` |
| Remote control (ECP) | `roku_keypress`, `roku_keypress_sequence`, `roku_type_text` |
| Audio Guide speech (macOS 26+, capture card) | `roku_listen` |
| Certification & deep links | `roku_cert_check`, `roku_deep_link`, `roku_app_state` |
| App registry | `roku_registry` |
| Inspection | `roku_screenshot`, `roku_query_app_ui`, `roku_query_sg_nodes`, `roku_find_node`, `roku_get_focused_node`, `roku_query_media_player` |
| Debug console (port 8085) | `roku_console_connect`, `roku_console_send`, `roku_console_read`, `roku_console_disconnect`, `roku_console_capture_start`, `roku_console_wait`, `roku_console_capture_stop`, `roku_console_capture_status` |
| Runtime UI editing (RTA, port 9000) | `roku_edit_node`, `roku_set_node_visible`, `roku_move_node`, `roku_focus_node`, `roku_remove_node`, `roku_create_node`, `roku_get_value`, `roku_observe_field`, `roku_count_nodes`, `roku_get_focus_chain`, `roku_get_node_tree`, `roku_find_nodes_at_location`, `roku_read_component_m`, `roku_responsiveness` |
| BrightScript profiler | `roku_bsprof_capture`, `analyze_bsprof`, `compare_bsprof`, `bsprof_info` |
| Performance (ECP, Resource Monitor) | `roku_perf_query`, `roku_rrm_capture` |
| Perfetto tracing (Roku OS 15.1+) | `roku_perfetto_enable`, `roku_perfetto_start`, `roku_perfetto_stop`, `analyze_perfetto`, `compare_perfetto`, `query_perfetto` |
| Stream diagnosis | `roku_diagnose_stream` |
| Roku Cloud Emulator (billed) | `roku_rce_list_devices`, `roku_rce_start`, `roku_rce_stop`, `roku_rce_status` |
| Code mode only | `roku_run`, `roku_sdk_docs` (plus `roku_screenshot`) |

## Stream diagnosis (`roku_diagnose_stream`)

Diagnose why an HLS/DASH stream fails **on Roku specifically** by correlating evidence the developer already has — no device needed for the default path. Pass any combination of:

- `errorInfo` — the Video-node error the device reported (`errorCode` -1..-6 and `errorInfo` `category`/`errcode`/`dbgmsg`/`drmerrcode`), as JSON or pasted log text.
- `url` and/or `content` — the manifest to analyze (fetch a URL, or paste raw m3u8/mpd for token-gated streams). Prefer `url` so the tool fetches one child media playlist to confirm the fMP4-vs-TS container.
- `charlesSessionPath` — a Charles `.chlsj` (JSON Session File) or `.har` capture on disk. Binary `.chls` is not supported; instruct the user to export `.chlsj`/`.har`.
- `drm` — the DRM config used (`keySystem`, `licenseServerUrl`, `licenseHeaders`).

The tool cross-references them into ranked findings (`cause`, `evidence[]`, `confidence`, `severity`, `fix`, `docUrl`). Correlated diagnoses are highest confidence — e.g. `errorCode -6` (DRM) plus a license `POST` returning 403 in the Charles session yields "license server rejected the Roku request". It detects Roku-specific gotchas like muxed audio+video in fMP4/CMAF HLS (plays video but silent), video codecs/levels beyond the hardware decoder (4K H.264, 8K HEVC), token/403-gated CDNs, and DRM license rejections. Spec hints come from a dated, cited `roku-specs.json` and are explicitly heuristic.

Optional fallback: when no `errorInfo` is provided and a device is available, set `captureLive: true` with a fetchable `url` (`host` and `password` fall back to the environment and SSDP; not supported on Roku Cloud Emulator) to deploy the bundled StreamProbe harness, play the stream, and capture the real device error before correlating.

## Connection resolution

Device-facing tools accept `host` and `rceDevice` (a Roku Cloud Emulator Cloud Device id or exact name). `roku_deploy`, `roku_delete_dev_channel`, `roku_screenshot` and `roku_diagnose_stream` (for `captureLive`) also accept `password`. The target is chosen in this order:

1. The `host` tool parameter (use it whenever the user gave you a specific LAN device).
2. The `rceDevice` tool parameter.
3. The `ROKU_RCE_DEVICE` environment variable.
4. The `ROKU_DEVICE_HOST` environment variable, or its aliases `ROKU_IP`, `ROKU_HOST` and `ROKU_DEV_TARGET` (also read from a project-local `.env`).
5. SSDP auto-discovery on the LAN, which resolves the host only.

The password comes from the `password` parameter first. For a Cloud Device it then falls back to `ROKU_RCE_PASSWORD` and then to `ROKU_DEVICE_PASSWORD`; for a LAN device it falls back to `ROKU_DEVICE_PASSWORD` (or its aliases `ROKU_DEV_PASSWORD` and `ROKU_PASSWORD`) only when the device is the one set in `ROKU_DEVICE_HOST` (or its aliases), and never reads `ROKU_RCE_PASSWORD`. Any other `host`, and a host found by SSDP, needs the `password` parameter: the configured password is never sent to it.

If a tool returns "Could not resolve the Roku device hostname", "No Roku device found" or "developer password is required", surface the missing piece to the user; do not invent an IP address, a Cloud Device or a password.

## Roku Cloud Emulator (RCE)

Roku Cloud Emulator runs Roku devices in the cloud. RCE calls them Cloud Devices, and each boot of a Cloud Device is a Run. Using RCE requires `ROKU_RCE_TOKEN` in the server's environment.

**A Run costs $0.20 per hour, billed per minute from the start request, and RCE never stops an idle Run.** Start a Run only when the user asked for a Cloud Device, keep `maxRuntimeMinutes` as low as the task allows, and always call `roku_rce_stop` when the work is done, even after a failure.

Workflow:

1. `roku_rce_list_devices` to find the Cloud Device and check that it has no Run.
2. `roku_rce_status` to see its Snapshots, the Run state and the cost so far.
3. `roku_rce_start rceDevice=<id> [snapshotId=<id>] [firmwareVersionId=<id>] [maxRuntimeMinutes=<n>]`. It waits until the device takes input and refuses a device that already has a Run. `roku_rce_status` lists the firmware versions RCE offers (for example a next-release build to test an OS update early).
4. The usual tools with `rceDevice=<id>` (or with `ROKU_RCE_DEVICE` set): `roku_deploy`, `roku_console_capture_start`, `roku_console_wait`, `roku_keypress`, `roku_screenshot`, and so on.
5. `roku_rce_stop rceDevice=<id>`, then confirm `shutdown` with `roku_rce_status`.

What to expect on a Cloud Device:

- Device info, the active app, key presses, deploy, delete, screenshots and the console (through an RCE bridge to port 8085) work.
- In the default "Limited" ECP mode, `roku_query_app_ui`, `roku_query_sg_nodes`, `roku_find_node`, `roku_get_focused_node`, `roku_query_media_player`, `roku_perf_query`, `roku_app_state`, `roku_cert_check` with `launch=true` and `roku_deep_link` with `verifyPlaybackMs` fail with a 403. Tell the user the fix from the error: Settings > System > Advanced system settings > Control by mobile apps > Network access > Permissive, then save a new Snapshot and start from it.
- The runtime UI editing tools and `roku_registry` do not work on a Cloud Device: RCE does not bridge port 9000 (RTA's port), even with RTA running, and ECP registry reads answer "Device not keyed". Use a LAN device for them.
- `roku_perfetto_enable`, `roku_perfetto_start`, `roku_discover`, `roku_rrm_capture` and `roku_diagnose_stream` with `captureLive` are not supported and say so.
- Never create or delete Cloud Devices; no tool does that.

## Code mode (`ROKU_MCP_MODE=code`)

When your tool list has `roku_run`, `roku_sdk_docs` and `roku_screenshot` instead of the full set, the server is in code mode. Write each multi-step flow as one `roku_run` snippet: the body of an async function with `roku` and `console` in scope that `return`s a JSON value.

```js
await roku.input.keys({ keys: ['Home', 'Down', 'Select'], delayMs: 300 });
await roku.device.sleep({ durationMs: 1500 });
return { focused: await roku.ui.focused(), found: (await roku.ui.find({ attr: 'text', value: 'Play' })).length };
```

- Calls are `roku.<group>.<call>(options)`, with the same options as the matching tool. Look them up with `roku_sdk_docs` (no query: the list; with a query: option schemas). Groups: `device`, `input`, `ui`, `app`, `console`, `rta`, `profile`, `perfetto`, `stream`, `rce`, plus `roku.fs.read`, `roku.fs.write` and `roku.fs.list`.
- Pass `host` or `rceDevice` to `roku_run` to target every call; the usual environment and discovery apply otherwise.
- A failed call throws an Error with `code` and `message`: catch it to recover, or let it end the run (`ok: false`). Stop Cloud Device Runs and console captures in `finally`.
- `roku.rce.start` starts a billed Run ($0.20 per hour, never stopped when idle). Stop it in `finally`. If `roku_run` kills the script (timeout, memory, crash), the server stops the Runs that script started; a script that returns normally keeps its Run up.
- Paths stay inside the server's working directory; secret files (`.env`, `mcp.json`, `bsconfig.json`, keys) are refused. Writes create data files only, under `roku-run/`. Writes create no Markdown or code. Deploy a build folder (no `files`, no `stagingDir`). `roku.perfetto.query` is not available (trace_processor runs SQL with the server's rights): use `roku.perfetto.analyze`, or `query_perfetto` in full mode. `roku.profile.rrm` is not available either (a Resource Monitor capture runs for minutes and cannot be stopped early): use `roku_rrm_capture` in full mode.
- Console patterns in a script: no backreferences or lookarounds (they run in linear time).
- Limits: 30 s by default (`timeoutMs` up to 300000), 100 KiB return value, 64 KiB logs. Return a summary, or write big results with `roku.fs.write` and return the path.
- Take images with `roku_screenshot`; a script cannot return an image.
- Without MCP, `rokuctl <group>.<command>` runs one call from a shell (one JSON object on stdout; exit 0/1/2/3). See `rokuctl help`, and `rokuctl <command> --help` for one command's options. `rokuctl code.run <file.js>` runs a whole script (same API as `roku_run`) in one process: use it for loops and polls instead of one `rokuctl` per call.

## The canonical loop

For any UI-driven flow (test generation, repro, navigation, runtime mutation), follow **observe → act → wait → verify**:

```
roku_screenshot                       # observe what's on screen
roku_get_focused_node                 # observe what's focusable
roku_keypress (or roku_edit_node, …)  # act
roku_sleep durationMs=500..2000       # let render / animations / network settle
roku_find_node | roku_query_app_ui    # verify the act landed
roku_screenshot                       # optional pixel-level verify
```

- Always pause between key presses with `roku_sleep` (500–2000 ms). Without it, the UI may not be settled when you `roku_find_node`.
- For text fields: first focus with `roku_keypress` (or RTA `roku_focus_node`), then `roku_type_text`.
- For video tests: `roku_query_media_player` is the source of truth (state ∈ {play, pause, buffer, stop, none}, plus `position`, `duration`, `error`).
- `roku_console_connect` opens a connection for **one** `roku_console_read` or `roku_console_send` call, which then closes it; there is no persistent debugger session. To stream the console or wait for a log line, use the console capture tools below.

## Audio Guide speech (`roku_listen`)

To check what the Roku's Audio Guide (screen reader) says, call `roku_listen keys=[...]`. It records the HDMI audio through a USB capture card on this Mac while pressing the keys, and returns `transcript` plus `presses[]` (each key with the text spoken after it). Before blaming the channel:

- The tool needs macOS 26+, the Xcode command line tools and a capture card. Its error names whatever is missing: tell the user, do not guess a device. `audioDevice` accepts only a capture card; a microphone records the room, so only the user can set one, with `ROKU_AUDIO_DEVICE`.
- A `hint` saying the recording is silent means no audio reached the card, or Audio Guide is off (Settings > Accessibility, or `*` (Info) pressed four times). It can also mean the app running roku-mcp lacks Microphone permission, which macOS requires for capture cards too. Ask the user before turning Audio Guide on: it is a device setting.
- Speech is credited to the key pressed before it; words still being spoken at the next press land under that key. Use a larger `gapMs` (4000+) when the split matters.
- An empty or near-miss transcript usually means the clip was short: retry with a larger `gapMs`/`tailMs`, and pass `file` so a person can listen.
- One call runs at a time, with at most 50 keys and 300 s of recording: split longer flows. Not supported on Roku Cloud Emulator.

## Console capture (record to file, wait for a line)

Use when you need the console in a file or must wait for a specific log line (e.g. an HTTP request the app makes on startup):

```
roku_console_capture_start file=<project>/logs/<ts>-rokuDevice.log   # optional; defaults to ./logs/
roku_deploy rootDir=<project>/dist        # guaranteed cold start
#   or roku_launch appId=dev restart=true  # resumes instead if the channel uses sdk_instant_resume
roku_console_wait pattern="<regex>" [predicate=jwtValid] [timeoutMs=120000]
roku_console_capture_stop
```

- Port 8085 accepts **one client**. Detach the VS Code BrightScript debugger first. While a capture is active, `roku_console_connect` is refused, and `roku_console_read` and `roku_console_send` point you to `roku_console_wait` and the capture file.
- `roku_console_wait` returns `{matched, lineNumber, timestamp, preview}` with tokens redacted. Read the full line from the capture file, never paste raw console output into chat.
- `reason: "waiting_for_debugger"` means the channel was sideloaded by the VS Code debugger and is blocked on port 8081: redeploy with `roku_deploy`.
- `reason: "timeout"` after `roku_launch restart=true`: the channel probably instant-resumed (no startup code ran). Use `roku_deploy` for a cold start.

## Runtime UI editing — required reading

The `roku_edit_node` family talks to the RTA **On-Device Component** on TCP port 9000. It is **not** the BrightScript debug console.

### Hard requirements

1. A sideloaded dev channel is running. Check with `roku_query_active_app` (`ui-location` should be `dev`).
2. RTA is present in the channel. Detect with any of:
   - `roku_query_sg_nodes type=roots` shows `<RTA_OnDeviceComponent …>`, OR
   - Every node in `roku_query_app_ui` has a `uiElementId="RTA_<digits>"` attribute, OR
   - Device log shows `[RTA][INFO] OnDeviceComponent init` at channel launch.

   If RTA is missing, every edit-UI tool returns connection-refused. The quickest fix is `roku_deploy rta=true` (it injects the On-Device Component into the zipped package only; add `rtaComponents` with the component XMLs whose `m` you need for `roku_read_component_m`). Or tell the user to enable RTA via either:
   - `"injectRdbOnDeviceComponent": true` in `launch.json` **plus** the marker comment `' vscode_rdb_on_device_component_entry` immediately after `screen.show()` in `main()`, or
   - Bundling the RTA `OnDeviceComponent` into the channel manually.

### The single most important rule

> **Never address a node by its `name`. Use its `uiElementId` (`RTA_<digits>`) when the tree shows one, else its BrightScript `id` or a `#id` key path.**

The `name` attribute you see in `roku_query_app_ui` is **not** an addressable id. A BrightScript `id` works (roku-mcp sends it as the scene key path `#id`), and so does a key path such as `#details.#list`. A `uiElementId` exists only after something assigned them (the SceneGraph Inspector does; `roku_deploy rta=true` alone does not): then prefer it.

Workflow when the user says "change the title to X":

1. `roku_query_app_ui` and grep for the visible string (`text="America's Newsroom"`).
2. Copy the `uiElementId="RTA_<digits>"` on that exact element.
3. `roku_get_value nodeId="RTA_<digits>" field="<field>"` — record current value.
4. `roku_edit_node nodeId="RTA_<digits>" fields={…}`.
5. `roku_get_value` **again** — if the readback doesn't match what you wrote, the path didn't resolve. Re-check the id; the OK status alone is not proof.

### Common "OK but no change" causes

- Used `name` (most common) — switch to the node's `id` or its `uiElementId`.
- Parent is a `LayoutGroup` / `RowList` / `MarkupGrid` — writes to `translation`, `width`, `height` get overwritten by the parent's next layout pass. Mutate parent properties or detach the child.
- The channel has an observer that rewrites the field every tick — mutate the model node it's bound to (often a `ContentNode` or AA on `m`).
- The node was just rebuilt (e.g. row recycled) — re-pull `roku_query_app_ui` and use the fresh id.
- Wrong field name on that subtype — `roku_get_value` returns `{"found": false}`.

## Deploy

`roku_deploy` requires `rootDir` pointing at a folder containing a `manifest` file. It packages and uploads via the existing `roku-deploy` library. If a dev channel is already running, it is replaced.

When asked to deploy a workspace:
1. Verify the manifest exists at `<rootDir>/manifest` before calling the tool.
2. Pass `files` only when the user needs a non-default glob; otherwise let it default to `**/*`.
3. After deploy, `roku_sleep` 3000–5000 ms before any UI interaction so the channel can finish launching.

## Profiler & tracing

- `.bsprof` (BrightScript Profiler): deploy with `roku_deploy profile=true`, which adds `bsprof_enable=1` and `bsprof_data_dest=network` (plus `bsprof_enable_mem=1` and `bsprof_enable_lines=1`) to the zipped manifest; the manifest on disk is not changed. Then `roku_bsprof_capture seconds=<n>` streams the profile from port 8090 (`/bsprof/channel.bsprof-status`) on a LAN device or a Cloud Device, presses Home after that time so the device ends the stream, and returns the capture plus a summary. `seconds` is required (at most 600). The channel exits, so run `roku_launch appId=dev` before testing further. The device buffers the profile from channel start, so the file covers what ran before the capture began. A stream cut before the channel exits (`exitChannel=false`) has duration 0. `analyze_bsprof` supports modes `memory|cpu|full|summary`; pair with `compare_bsprof` for regression detection.
- Perfetto needs Roku OS 15.1+ on a LAN device (it is not supported on Roku Cloud Emulator). Order is strict: `roku_perfetto_enable` → relaunch channel → `roku_perfetto_start` → interact with the app → `roku_perfetto_stop` → `analyze_perfetto` (modes `summary|frame-drops|key-events|observers|rendezvous|set-fields|threads`). `.trace` files also open in [ui.perfetto.dev](https://ui.perfetto.dev).
- Use `query_perfetto` for custom PerfettoSQL when the canned modes don't answer the question.

## Certification preflight, deep links and registry

- `roku_cert_check rootDir=<app folder>` checks the manifest and source against Roku Static Analysis rules: required attributes and their image files, `rsg_version=1.3` and `roAppMemoryMonitor` (both blocking since 2026-10-01), `roHttpAgent.InitClientCertificates()` (blocking from 2027-04-01), Instant Resume, `supports_input_launch` and the `AppLaunchComplete` beacon. It runs Roku's `sca-cmd` too when it is installed (`ROKU_SCA_CMD`, or on PATH). Roku's own report is authoritative; quote findings with their requirement number and date.
- `launch=true` exits and relaunches the app on the device and times the launch from ECP lifecycle beacons. It interrupts whatever the app is doing: ask first if someone may be using the device. `stateAfterExit: "background"` means Instant Resume made it a resume; redeploy with `roku_deploy` for a cold start.
- `roku_deep_link contentId=<id> mediaType=<type> [via=input] [verifyPlaybackMs=8000]` sends the deep link the way certification does and reports whether playback reached `play`. For a series or season link, check the screen with `roku_screenshot` instead: it should land on a details page, not play.
- `roku_app_state` tells active, background (suspended) or inactive: use it after `roku_launch restart=true` to know whether the next launch is a resume.
- `roku_registry` read returns key sizes only. With `showValues=true`, tokens and secret-named keys still come back redacted; never try to recover them, and never paste registry values into chat. `write` and `clear` change the dev channel's stored data through RTA (`roku_deploy rta=true`): ask before clearing, since it can sign the app out.
- `roku_perf_query kind=chanperf|texture-memory|frame-rate|object-counts|rendezvous|beacons` reads ECP developer queries; `rendezvous` and `beacons` need `action=start`, then `read` (repeat), then `stop`. `roku_rrm_capture seconds=<n>` records a Roku Resource Monitor session (needs Resource Monitor installed; the call lasts up to `seconds` + 150 s).

## Test generation

When the user asks for an end-to-end test:

1. Match the target project's existing test framework and style — read sibling test files first.
2. Every step is `navigate → wait → assert`. Never assert without a preceding `roku_sleep`.
3. Capture `uiElementId` values (when RTA is present) for stable selectors instead of brittle text matches.

## What NOT to do

- Don't repeatedly screenshot inside a single tight loop — one screenshot per significant UI change is enough.
- Don't open multiple debug-console sessions: port 8085 takes one client, and each `roku_console_connect` serves exactly one `roku_console_read` or `roku_console_send`.
- Don't pass `nodeId: "<some name attribute>"` to edit-UI tools and call it done without a `roku_get_value` readback.
- Don't kill an RTA client mid-request: the device's port 9000 then stays dead until a cold redeploy. roku-mcp drains late replies itself; give other clients time to finish.
- Don't mutate fields on RowList row children expecting them to stick — change the underlying `ContentNode` instead.
- Don't assume Perfetto works on Roku OS <15.1 — fall back to `.bsprof` instead.
- Don't invent IP addresses or passwords. If neither tool param, env, nor SSDP discovery yields a host, ask the user.
