# Changelog

## [1.15.0] - 2026-12-15

### Added
- `roku_cert_check` (`rokuctl app.cert-check <rootDir>`, `roku.app.certCheck`): certification preflight for an app folder. Checks the manifest and source against Roku Static Analysis rules and reports each as pass, fail, warn or info with the requirement number and enforcement date: required attributes and the image files they name, `rsg_version=1.3` and `roAppMemoryMonitor` (blocking since 2026-10-01), `roHttpAgent.InitClientCertificates()` (blocking from 2027-04-01), Instant Resume, `supports_input_launch` and the `AppLaunchComplete` beacon. Runs Roku's `sca-cmd` when installed (`ROKU_SCA_CMD`, or on PATH). `launch: true` also exits and relaunches the app and times the launch from ECP lifecycle beacons, and says whether Instant Resume made it a resume.
- `roku_deep_link` (`rokuctl device.deep-link`, `roku.device.deepLink`): deep-link `contentId` + `mediaType` via ECP launch or ECP input (into the running app), optionally polling the media player until the new content plays (`verifyPlaybackMs`); a video already playing before the link does not count.
- `roku_app_state` (`rokuctl device.app-state`, `roku.device.appState`): ECP query/app-state (active, background, inactive), to check Instant Resume.
- `roku_registry` (`rokuctl device.registry`, `roku.device.registry`): read the app registry through ECP query/registry (key sizes by default; with `showValues`, secret-named keys and sections redacted, and inside other values JWTs, Bearer tokens, secret-named JSON fields and query parameters; long numeric values kept as text), falling back to RTA when ECP refuses. `write` and `clear` change the dev channel's registry through RTA, flush it and read it back.
- `roku_perf_query` (`rokuctl profile.query`, `roku.profile.query`): ECP developer queries parsed to JSON: `chanperf`, `texture-memory` (r2d2-bitmaps, largest bitmaps first), `frame-rate`, `object-counts`, and the `rendezvous` and `beacons` trackers (start, read, stop). Handles the Roku OS 16 response shapes (one `rographics` per graphics instance, nested object lists).
- `roku_rrm_capture` (`rokuctl profile.rrm`): record a Roku Resource Monitor 4.2+ session in headless Data Collection Mode and return the path and size of the session JSON it saved (`ROKU_RRM_EXE` overrides the install path). Not available in `roku_run`: Resource Monitor records for minutes and cannot be stopped early. Not supported on Roku Cloud Emulator: Resource Monitor 4.2.18 headless takes only `--device-ip` (with a Cloud Device it exits "Invalid IP address: undefined").
- `roku_rce_start` takes `firmwareVersionId`, and `roku_rce_status` lists the firmware versions RCE offers for the device type (and each Snapshot's firmware), so a next-release build can be tested early.
- `roku_rrm_capture` and `roku_cert_check` send progress notifications while they run; cancelling `roku_cert_check` (or ending its `roku_run` script) stops `sca-cmd` and the launch timing.
- CI (`.github/workflows/ci.yml`): tests on Linux and macOS (Node 22 and 24), the certification and perf tests on Windows (including `sca-cmd.bat` through `cmd.exe`), and a version-field check on every push. `scripts/version.mjs set|check` updates and checks the version in all 9 files that carry it.
- Release workflow (`.github/workflows/release.yml`): pushing a `vX.Y.Z` tag builds, tests and stages the version on npm with provenance (npm trusted publishing, no token; staged publishing, so a maintainer approves it with 2FA), then creates the GitHub release from the changelog and publishes `server.json` to the MCP Registry once the version is live. `server.json` is now committed.

### Changed
- Roku Cloud Emulator: the runtime UI editing tools now say RCE does not bridge port 9000. Tested with RTA running in the channel: RCE still answered 502. `roku_registry` read reports the RTA fallback's error along with the ECP one. On a Cloud Device, ECP registry reads answer "Device not keyed", so `roku_registry` works on LAN devices only.

### Fixed
- The bundled RTA component answered a registry delete with no sections twice (an error, then OK); it now stops after the error.

### Security
- `ROKU_DEVICE_PASSWORD` (and its aliases) is now sent only to the device set in `ROKU_DEVICE_HOST` (or its aliases). Before, a `host` parameter that named another address made `roku_deploy`, `roku_delete_dev_channel`, `roku_screenshot` and `roku_diagnose_stream` (`captureLive`), in code mode too, authenticate to that address with the configured password; `roku_deploy` also uploaded the app package there. A call to another host, or to a device found by SSDP, now needs its own `password`, or `ROKU_DEVICE_HOST` set to that device. Advisory [GHSA-62m6-7p56-8h68](https://github.com/jack1590/RokuMCP/security/advisories/GHSA-62m6-7p56-8h68). Reported by Dmitry Sergeev (https://github.com/SergeevDmitry), found with mcp-scanner (https://github.com/devlab-group/mcp-scanner).

## [1.14.0] - 2026-12-14

### Added
- `roku_listen` (`rokuctl input.listen <key>...`, `roku.input.listen`): hear what Audio Guide says. Records the device's HDMI audio through a USB capture card while pressing keys, transcribes it on the Mac with SpeechAnalyzer (macOS 26+), and returns the transcript plus the text spoken after each key, using word timestamps. Idea from [roku-speech-capture](https://github.com/markwpearce/roku-speech-capture) (MIT, notice kept in the bundled transcriber); keys go through ECP, so `rokubot` is not needed.
  - Records with AVFoundation in a bundled Swift helper, not ffmpeg: ffmpeg 7.1 dropped about 70% of a MacroSilicon capture card's samples, so the speech played fast and came back garbled. No ffmpeg needed. The recording is peak-normalized to -1 dBFS before transcription.
  - The locale, the Mac and the speech model are checked (and the model downloaded) before any key is pressed; `locale` takes any SpeechAnalyzer locale, e.g. `es-MX`.
  - Records a capture card picked by name, or the input in `ROKU_AUDIO_DEVICE`. `audioDevice` may name only a capture card (or that configured input): a microphone also records the room, so only the user can choose one.
  - Reports `maxVolumeDb`, a `hint` when the recording is silent or holds no speech, and a `warning` when the speech locale cannot be reserved. A recording that stops early (input unplugged) fails the call. A denied Microphone permission is reported as `microphone_denied`, not as silence. `file` keeps the recording even when transcription fails.
  - One call at a time, at most 50 keys and 300 s of recording. Sends progress notifications; cancelling the call, or a `roku_run` script ending, stops the key presses and the recording. When the server exits, the recorder is killed and its temp folder removed; the recorder's own time cap bounds one left by a hard kill.
- Plugin setting and `server.json` variable `ROKU_AUDIO_DEVICE`.
- Code mode can write `.wav` files (the `file` option of `roku.input.listen`).

## [1.13.0] - 2026-12-07

### Added
- `roku_get_node_tree` (`rta.tree`): the whole scene graph as RTA's flat tree, each node with its ref and parent ref. `boundingRects` adds scene rects and the design resolution; `arrayGridChildren` adds the item components inside RowList and MarkupGrid.
- `roku_find_nodes_at_location` (`rta.nodes-at <x> <y>`): the rendered nodes under a point, topmost first, each with its path from the scene. Hidden and fully transparent branches are left out. RTA 2.x has no device-side `findNodesAtLocation`, so this follows RTA's client: `storeNodeReferences` with bounding rects, filtered here.
- `rokuctl code.run <file.js>`: runs a script with the code mode API in one process and returns its result, logs and call count, so a poll with several calls pays one start-up.
- `rokuctl <command> --help`: the command's usage line and each option's type, item type, allowed values and description, plus how to pass arrays (`--rta-components '["components/X.xml"]'`).

### Changed
- `roku_get_focus_chain` shares the store-and-free code of the two new tools; its answer is unchanged.

## [1.12.0] - 2026-12-04

### Added
- `roku_count_nodes`: node counts in the running scene graph, total and per subtype (RTA `getAllCount`), to spot leaks before and after a flow.
- `roku_get_focus_chain`: the focused node and all its ancestors, e.g. `MainScene > DetailsScreen#details > Group#list > Button#playButton` (RTA `storeNodeReferences` + `getFocusedNode`; the references are freed afterwards).
- `roku_read_component_m`: read a value from a component's private `m`, such as `readyForInteraction` (RTA `getComponentGlobalAAKeyPath`).
- `roku_responsiveness`: render-thread responsiveness testing, `start`, `read` and `stop` (RTA marks it deprecated for its 3.0).
- `roku_deploy rta=true`, with optional `rtaComponents`: injects the roku-test-automation 2.2.2 On-Device Component (bundled, MIT) into the zipped package, adds it to the scene, and adds `RTA_componentOperation` to the scene and the listed components. The files on disk are not changed. Debug builds only.
- The same operations in `rokuctl` and code mode: `rta.counts`, `rta.focus-chain`, `rta.m`, `rta.responsiveness`.

### Fixed
- A request that timed out on our side closed its RTA connection before the reply arrived. The RTA device task never gives up sending to a closed socket, so port 9000 then stayed dead until a cold redeploy. The connection now stays open until the late reply arrives (up to 5 minutes), and `rokuctl` waits up to 10 s for such replies before exiting. Verified on a Roku Premiere (OS 16.1).
- Edit-UI tools given a BrightScript scene id (not an `RTA_<digits>` id) never reached the node: they sent `title.text` as the key path, which RTA does not resolve, so writes returned OK and changed nothing. They now send `#title` with the field separately, which works for reads, writes, focus, remove, create and observe.
- `roku_observe_field` used `onFieldChangeOnce`, which the RTA 2.x On-Device Component does not handle. It now uses `onFieldChange` and cancels the observer when it fires or times out, and falls back to `onFieldChangeOnce` on an older component. No change within `timeoutMs` is now a `timeout` error (`rokuctl` exit 3).

## [1.11.0] - 2026-12-02

### Added
- `roku_bsprof_capture` (`profile.capture` in `rokuctl` and `roku_run`): streams a BrightScript Profiler capture from the running dev channel on port 8090 (`/bsprof/channel.bsprof-status`) through the [roku-perf](https://www.npmjs.com/package/roku-perf) library, on LAN devices and Cloud Devices. Inputs: `seconds`, `file` and `exitChannel`. With `exitChannel` (the default) it presses Home after `seconds`, so the device ends the stream and the profile keeps its duration. It returns the capture result (`path`, `bytes`, `endedBy`, `homeStatus`) and the `analyze_bsprof` summary of the file. roku-perf errors keep their code (`stream_http`, `connect`, `write`, ...); `stream_http` says to deploy with `profile=true`.
- `roku_bsprof_capture` requires `seconds` (at most 600; in `roku_run`, capped one second below the run timeout). A client cancel, or the end of a `roku_run` run, stops the stream. The device buffers the profile from channel start. The capture presses Home, so relaunch with `roku_launch appId=dev` to keep testing. In `roku_run` a capture stops at 256 MiB, and a file over 16 MiB is not summarized right away (parsing blocks the server).
- `roku_deploy profile=true` (`app.deploy` with `profile: true`): adds `bsprof_enable=1`, `bsprof_data_dest=network`, `bsprof_enable_mem=1` and `bsprof_enable_lines=1` to the manifest in the zipped package. The manifest on disk is not changed.

### Changed
- Requires Node.js 22 or later (`engines`), because roku-perf does.

### Fixed
- The profiler docs (AGENTS.md, README, rules, the `bsprof-profiling` skill) named a manifest key `bs_prof_enabled` and port 8080 that do not exist. The keys are `bsprof_enable=1` and `bsprof_data_dest=network`, and the stream is port 8090 at `/bsprof/channel.bsprof-status`.

## [1.10.0] - 2026-11-27

### Added
- Code mode, for Node.js 22.13 or later: set `ROKU_MCP_MODE=code` (or the plugin's "Server mode" setting) and the server offers `roku_run`, `roku_sdk_docs` and `roku_screenshot` instead of the 46 tools. `roku_run` runs a short script against the SDK (`roku.<group>.<call>(options)`, the same options as the matching tool), so a multi-step flow is one tool call. `roku_sdk_docs` lists the calls and their options. Full mode stays the default and is unchanged.
- `rokuctl`, the same operations from a shell or CI: `npx -p roku-mcp rokuctl help`. It prints one JSON object, exits 0/1/2/3, writes large or binary output only with `--out`, and takes passwords only from the environment. `console.capture` captures the console, waits for a line and stops in one command. An interrupted `rokuctl rce.start` stops the Run it started.
- Task-level skills with numbered steps, code-mode and `rokuctl` forms and a recovery table, and a new `e2e-check` skill.
- `npm run bench`: tool-list size and calls per flow, full mode against code mode, on fake devices.

### Security
- `roku_run` scripts run in a separate Node.js process: no file system, no child processes, no environment, no signals to other processes, no `node:sqlite`. Tokens and passwords stay in the server.
- Paths stay inside the server's working directory, and secret files are refused (`.env*`, `*.env`, `mcp.json`, `opencode.json`, `bsconfig*.json`, `rokudeploy*.json`, keys, `.git`, `.vscode`, `.cursor`, `.claude`, ...). Writes create data files only, under `roku-run/`. A deploy from a script refuses `files`, `stagingDir` and a `rootDir` holding secrets or symlinks. Writes create no code, Markdown or tool config files, and `roku-run/` is git-ignored. Console patterns from a script, and token redaction, run in linear time (no ReDoS); a script cannot set `filterFile`. `roku.perfetto.query` is not available in a script (trace_processor runs SQL with the server's rights).
- When `roku_run` kills a script (timeout, memory limit, crash), the server stops the Cloud Device Run each of its starts created, by its Run id, including one still starting (once the start returns). A script that returns normally keeps its Run. Not covered: a start request that failed on the network while RCE created the Run anyway; check `roku_rce_status` after a failed start.
- Limits per run: 30 s by default (300 s at most), 128 MB of heap, a 100 KiB result, 64 KiB of logs, 5,000 calls.
- Known limits: a script can open network connections and send what it can read, and its `ArrayBuffer` memory is not capped until the timeout. Code mode is not tested on Windows yet.

### Fixed
- ECP requests to a LAN device end after their timeout (10 s, or 30 s for UI tree queries) even when the device keeps sending bytes slowly, and refuse replies over 32 MiB. The error text is unchanged.
- The RTA client closes the connection on a reply frame over 16 MiB instead of buffering it, a console capture matches a line that never ends in 64 KiB pieces (the file still keeps every byte), and the single-shot console keeps the newest 1 MiB.

### Changed
- The tools now share one SDK (`src/sdk/`) with `rokuctl` and `roku_run`. Tool names, inputs and outputs are unchanged; a test compares 214 recorded calls and the tool list with 1.9.0.

## [1.9.0] - 2026-11-25

### Changed
- Plugin layout: the Claude Code plugin now lives in `plugin/` (`plugin/.claude-plugin/plugin.json`, `plugin/.mcp.json`, `plugin/skills/`, its own README and LICENSE), with no `package.json` or lockfile in the plugin folder. The marketplace entry points to `./plugin`. Cursor reads skills from `plugin/skills/`.
- Plugin launch: Claude Code and Cursor start the server with `npx -y roku-mcp@1.9.0` (exact version). `bootstrap.mjs` is removed, so the plugin no longer runs `npm ci` and a build on first start.
- README: new Privacy section. Added a `LICENSE` file (MIT).

### Added
- Roku Cloud Emulator (RCE) support through the `roku-rce` library. Every device-facing tool accepts an optional `rceDevice` parameter (a Cloud Device id or exact name), and the new `ROKU_RCE_DEVICE` variable sets a default. The target precedence is: `host` parameter, then `rceDevice` parameter, then `ROKU_RCE_DEVICE`, then the host environment variables, then SSDP discovery.
- New environment variables: `ROKU_RCE_TOKEN` (required for any RCE use), `ROKU_RCE_DEVICE` and `ROKU_RCE_PASSWORD` (the Cloud Device developer password). They are also offered as optional plugin settings in `.claude-plugin/plugin.json`.
- New tools: `roku_rce_list_devices`, `roku_rce_start` (waits until the Run takes input and refuses a device that already has a Run), `roku_rce_stop` (waits for shutdown) and `roku_rce_status` (Run state, cost so far, auto-stop time, whether this server started the Run, and Snapshots). A Run costs $0.20 per hour, billed per minute from the start request, and RCE never stops an idle Run.
- On RCE, ECP goes through the Instance API port proxy, key presses and `roku_type_text` go through the Instance API keypress endpoint, `roku_deploy` builds the zip with roku-deploy and installs it through RCE, `roku_delete_dev_channel` and `roku_screenshot` use the RCE installer, and the console tools use an RCE WebSocket bridge to port 8085. The edit-UI tools try a bridge to port 9000 and explain a closed port clearly; that path is unverified.
- On shutdown (stdin close, SIGINT, SIGTERM, SIGHUP) the stdio server stops, on a best-effort basis, every RCE Run it started, including one whose start is still in flight. This cleanup covers the stdio entry only: a host that embeds `createServer()` with another transport must stop Runs itself (`roku_rce_stop`), or they bill until their max runtime.
- Environment variable aliases: `ROKU_IP`, `ROKU_HOST` and `ROKU_DEV_TARGET` for `ROKU_DEVICE_HOST`; `ROKU_DEV_PASSWORD` and `ROKU_PASSWORD` for `ROKU_DEVICE_PASSWORD`. The canonical name wins when several are set. Empty `ROKU_*` values (for example unset plugin settings) and unexpanded `${...}` placeholders no longer hide a project `.env`.
- `ROKU_MCP_ENV_FILE`: an absolute path to an extra `.env` file, for MCP clients that cannot set the server's working directory.
- Every tool now has a `title` and explicit `readOnlyHint` and `destructiveHint` annotations. `roku_deploy`, `roku_delete_dev_channel`, `roku_remove_node`, `roku_diagnose_stream` (with `captureLive` it replaces the dev channel), `roku_rce_start` (it spends money) and `roku_rce_stop` (it can end another person's Run) are marked destructive; `roku_screenshot` is not read-only, since it writes a local file.

### Changed
- `roku_perfetto_enable`, `roku_perfetto_start` and `roku_diagnose_stream` with `captureLive` return a one-line error naming the alternative when the target is a Cloud Device. `roku_discover` remains LAN only and points to `roku_rce_list_devices`.
- `roku_query_app_ui`, `roku_query_sg_nodes`, `roku_find_node`, `roku_get_focused_node` and `roku_query_media_player` report the RCE "Limited" ECP mode with the steps to switch the Cloud Device to Permissive.
- `src/index.ts` builds the server in one factory and reads its version from `package.json`.

### Fixed
- Console tool descriptions no longer claim a persistent connection: `roku_console_connect` opens a connection for one `roku_console_read` or `roku_console_send` call. While a capture is active, `roku_console_read` and `roku_console_send` now point to `roku_console_wait` and the capture file.
- `roku_deploy` also refuses a `stagingDir` inside `rootDir` or containing it (compared case-insensitively), not only the same folder.
- `roku_type_text` reports only the number of characters typed, so a typed password no longer appears in the result.
- ECP requests now time out (10 seconds; 30 seconds for `query/app-ui` and `query/sgnodes/*`) instead of hanging, on LAN devices and on Cloud Devices.
- Error messages: a 404 from `roku_query_app_ui`, `roku_find_node` or `roku_get_focused_node` says that no dev channel is running, and a refused connection names the address, port and service.
- Tool descriptions corrected for `roku_deploy`, `roku_perfetto_enable`, `roku_perfetto_start`, `roku_find_node`, `roku_sleep`, `roku_diagnose_stream` and the edit-UI tools.
- Docs: removed the `baseUrl` parameter of `roku_diagnose_stream`, which never existed in the schema; added the console capture tools and section to the `rules/*` variants; corrected the claim that every tool accepts `host`.

## [1.8.5] - 2026-10-15

### Added
- Console capture: `roku_console_capture_start`, `roku_console_wait`, `roku_console_capture_stop`, `roku_console_capture_status`. Keeps port 8085 open, records to a file (VS Code extension naming), skips the replay of the previous session, and waits for a regex line (optional `jwtValid` predicate) without returning raw console text.
- `roku_launch`: `restart` exits the app first (ECP `exit-app`, Home fallback).
- `roku_deploy`: optional `stagingDir`.

### Fixed
- `roku_deploy` emptied and deleted `rootDir` when the cwd had a `bsconfig.json`/`rokudeploy.json` whose `stagingDir` equals it (e.g. `dist`). Staging now defaults to a unique temp folder.

## [1.8.4] - 2026-10-11

### Fixed
- Windows: stdio server starts when `process.argv[1]` uses back-slashes (PR #1, thanks @ignaciorevuelta). Affects `bootstrap.mjs` as well.

## [1.8.3] - 2026-10-10

### Changed
- Cursor entry is `node ${CURSOR_PLUGIN_ROOT}/bootstrap.mjs` (was a bash wrapper). `scripts/launch.sh` removed.

## [1.8.2] - 2026-10-10

### Changed
- Plugin icon for the directory listing: `.claude-plugin/icon.png` (remote-control artwork, no Roku logo or wordmark).

## [1.8.1] - 2026-10-10

### Changed
- Claude Code plugin prompts for `ROKU_DEVICE_HOST` and `ROKU_DEVICE_PASSWORD` (password is `sensitive`) via `userConfig`.
- Claude Code entry point is `node ${CLAUDE_PLUGIN_ROOT}/bootstrap.mjs` instead of a bash wrapper.
- README: unofficial/unaffiliated notice.

## [1.8.0] - 2026-10-10

### Added
- Plugin mode for Claude Code (`.claude-plugin/`, `.mcp.json`) and Cursor (`.cursor-plugin/`, `mcp.json`), sharing `skills/` (install, deploy-debug, ecp-control, runtime-ui-editing, stream-diagnosis, bsprof-profiling, perfetto-tracing) and `rules/cursor/`.
- `scripts/launch.sh`: plugin launcher. Runs `npm ci` and build on first start; logs go to stderr so stdout stays clean for MCP.

### Security
- Pin `fast-xml-parser` to `^5.7.0` via `overrides` (fixes GHSA-gh4j-gqv2-49f6 in the nested copy under `roku-perfetto`, which pins `^4.5.0`).
- `npm audit fix` applied: clears the critical `proxy-addr` and most highs in `express`, `axios`, `ws`, `hono`, `qs`, `path-to-regexp`, and `@modelcontextprotocol/sdk`.
- Known unfixed: `braces` `<=3.0.3` (stack-exhaustion DoS via deeply nested patterns) reached through `roku-deploy` → `fast-glob`/`micromatch`. No patched release on npm. Prod audit: 4 high, all `braces`.

## [1.7.0] - 2026-06-05

### Added
- `roku_diagnose_stream` — Diagnose why an HLS/DASH stream fails on Roku specifically. It is a correlation engine: combine the Video-node `errorInfo` the device reported, the manifest (a fetchable `url` or pasted `content`), and an optional Charles/HAR capture, and the tool cross-references them into ranked, plain-English root causes (cause, evidence, confidence, severity, fix, doc link). No device is required for the default path; optionally set `captureLive=true` to deploy the bundled StreamProbe harness and capture the device error first.
- Roku stream specs are externalized in a dated, doc-sourced `roku-specs.json` (supported codecs/containers/DRM, decoder limits, error codes) so the heuristics are easy to audit and update.
- Bundled `StreamProbe` harness (`src/assets/streamprobe`) for the optional live capture path.

### Improved
- Diagnoser tuned against real on-device behavior (Roku Ultra, OS 15.2): muxed audio+video in fMP4/CMAF HLS is detected as silent playback (`audio="none"`) even with supported AAC; over-limit video decoders are recognized when the device reports `errorCode -3` / `category "mediaplayer"` (not only `-5`); findings now carry a `severity` so a won't-play issue ranks above a plays-but-silent one. When a `url` is provided, one child media playlist is fetched to confirm the fMP4-vs-TS container.

### Testing
- Added an automated regression suite (`npm test`, Node's built-in test runner) covering the diagnoser against device-verified fixtures in `test-streams/`, plus a control stream that must produce zero findings. Releases are now gated on the tests (`prepublishOnly`).

## [1.6.0] - 2026-05-21

### Added
- `roku_edit_node` — Edit a SceneGraph node on the running dev channel at runtime by setting one or more fields. Uses the [roku-test-automation](https://github.com/triwav/roku-test-automation) (RTA) On-Device Component on TCP port 9000 — the same backend the SceneGraph Inspector in the [vscode-brightscript-language](https://github.com/rokucommunity/vscode-brightscript-language) extension uses.
- `roku_set_node_visible` — Show or hide a SceneGraph node by id at runtime.
- `roku_move_node` — Move a SceneGraph node to a new `[x, y]` translation.
- `roku_focus_node` — Set focus on a SceneGraph node by id via RTA `focusNode`.
- `roku_remove_node` — Detach a SceneGraph node from its parent at runtime via RTA `removeNode`.
- `roku_create_node` — Create a new SceneGraph node and append it to a parent via RTA `createChild`.
- `roku_get_value` — Read a field value (or full keyPath) from the running scene via RTA `getValue`. Recommended for verifying writes.
- `roku_observe_field` — Block until a SceneGraph field changes or matches a specific value via RTA `onFieldChangeOnce`. Great for "wait until X" assertions in tests.
- New skill `roku-runtime-ui-editing` with a workflow and the common gotchas (`uiElementId` vs `name`, `LayoutGroup` re-layout overriding writes, etc.).

### Requirements
- The runtime UI editing tools require the RTA On-Device Component to be present in the running channel. To enable it, either set `"injectRdbOnDeviceComponent": true` in `launch.json` and add the marker comment `' vscode_rdb_on_device_component_entry` immediately after `screen.show()` in `main()`, or bundle the RTA component manually. A successful install logs `[RTA][INFO] OnDeviceComponent init` at channel launch. See the README "Runtime UI Editing" section for details.

## [1.5.2] - 2026-04-13

### Fixed
- Upgraded `roku-perfetto` to v1.0.2 — downloads the actual `trace_processor_shell` binary directly from Google Cloud Storage instead of the Python wrapper script from `get.perfetto.dev`. The Python wrapper required `python3` in PATH, which is unavailable in Cursor and other IDE-hosted MCP server processes, causing all Perfetto analysis to fail.

## [1.5.1] - 2026-04-13

### Fixed
- Upgraded `roku-perfetto` to v1.0.1 — fixes trace analysis returning empty results. The TraceProcessor now uses CLI-based queries instead of the broken HTTP RPC protobuf transport.

## [1.5.0] - 2026-04-13

### Added
- `roku_perfetto_enable` — Enable Perfetto tracing for a Roku channel via ECP. Requires Roku OS 15.1+.
- `roku_perfetto_start` — Start recording a Perfetto trace via WebSocket binary stream to a local file.
- `roku_perfetto_stop` — Stop recording and return file path, size, and duration.
- `analyze_perfetto` — Analyze a Perfetto trace file with AI-friendly suggestions. Modes: summary, frame-drops, key-events, observers, rendezvous, set-fields, threads.
- `compare_perfetto` — Compare two Perfetto traces to detect performance regressions and improvements.
- `query_perfetto` — Run raw PerfettoSQL queries against a Perfetto trace file for custom analysis.
- New dependency: `roku-perfetto` for Roku Perfetto tracing, recording, and analysis.

## [1.4.0] - 2026-04-10

### Added
- `analyze_bsprof` — Analyze .bsprof profiler files from Roku devices. Supports memory, cpu, full, and summary modes with filtering/sorting options. Returns structured JSON reports.
- `compare_bsprof` — Compare two .bsprof profiles to detect memory regressions, improvements, new leaks, resolved leaks, and CPU time deltas.
- `bsprof_info` — Get header metadata (target name, device, format version, features) from a .bsprof file without full parsing.
- New dependency: `bsprof-cli` for BrightScript profiler file parsing and analysis.

## [1.3.0] - 2026-03-25

### Added
- `roku_type_text` — Type a text string into the focused field (each character sent as a Lit_ keypress). Ideal for search, login, and form-filling flows.
- `roku_query_media_player` — Query media player state (play, pause, buffer, stop), position, duration, and error info. Essential for video playback testing.
- `roku_find_node` — Search the app UI tree for a node by ID or attribute (subtype, text, name, etc.) and return its properties.
- `roku_get_focused_node` — Get the currently focused node with all its properties (id, subtype, text, bounds).
- `roku_sleep` — Wait for a specified duration between test steps (capped at 30 seconds).

## [1.2.2] - 2026-03-25

### Improved
- Console tools (`roku_console_read`, `roku_console_send`) now auto-disconnect after returning output, preventing stale TCP connections.
- Deploy tool includes all project files by default (`**/*`) instead of only `source/` and `components/`, and validates the manifest before deploying.
- Deploy staging isolated to temp directory to prevent interference with source files.
- Multi-client setup docs: Cursor, VS Code, Claude Desktop, Windsurf, and generic MCP clients.

## [1.2.1] - 2026-03-25

### Improved
- User-friendly error messages across all tools. Authentication failures (401), connection refused, timeouts, and missing config now return clear, actionable guidance instead of raw error strings.
- Centralized error formatting via `friendlyError()` helper so the LLM can better assist users when something goes wrong.

## [1.2.0] - 2026-03-25

### Added
- SSDP-based auto-discovery of Roku devices on the local network. When no host is configured, the server automatically finds and uses the first available device.
- New `roku_discover` tool to scan the network and list all Roku devices with their IPs.

## [1.1.1] - 2026-03-25

### Improved
- README now documents how to map custom `.env` variable names (e.g. `ROKU_IP`, `ROKU_DEV_PASSWORD`) to the expected `ROKU_DEVICE_HOST` and `ROKU_DEVICE_PASSWORD`.

## [1.1.0] - 2026-03-25

### Added
- Automatic `.env` file loading via `dotenv`. The server now reads environment variables from the working directory's `.env` file, so Roku projects with existing `.env` files work out of the box.

## [1.0.0] - 2026-03-25

### Added
- Initial release.
- **Deploy tools**: `roku_deploy`, `roku_delete_dev_channel` (via `roku-deploy`).
- **ECP tools**: `roku_keypress`, `roku_keypress_sequence`, `roku_launch`, `roku_query_device_info`, `roku_query_active_app`, `roku_query_app_ui`, `roku_query_sg_nodes`.
- **Screenshot tool**: `roku_screenshot` (returns base64 image and file path).
- **Debug console tools**: `roku_console_connect`, `roku_console_read`, `roku_console_send`, `roku_console_disconnect` (TCP socket on port 8085).
- Environment variable configuration (`ROKU_DEVICE_HOST`, `ROKU_DEVICE_PASSWORD`).
- Per-tool parameter overrides for host and password.
- stdio transport for Cursor/IDE integration.
