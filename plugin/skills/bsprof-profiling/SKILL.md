---
name: bsprof-profiling
description: Find a memory leak or a CPU hot path in a Roku channel from a BrightScript Profiler (.bsprof) file, or compare two builds for regressions. Use when the user asks to profile the app, hunt a leak, find slow BrightScript, or diff two profiles. Works on LAN devices, Cloud Devices and Roku OS below 15.1.
---

# Profile a memory leak or CPU hot path

## Steps

1. Deploy with profiling: `roku_deploy rootDir=<build> profile=true`. It adds `bsprof_enable=1` and `bsprof_data_dest=network` (plus `bsprof_enable_mem=1` and `bsprof_enable_lines=1`) to the zipped manifest only; the manifest on disk is not changed. The deploy launches the channel; after a later Home, use `roku_launch appId=dev`.
2. Reproduce the scenario on the device. The device buffers the profile from channel start, so you can capture after reproducing.
3. Capture: `roku_bsprof_capture seconds=<n> file=<project>/profiles/after.bsprof` (`seconds` is required, at most 600). It streams port 8090 (`/bsprof/channel.bsprof-status`) on a LAN or Cloud Device, presses Home after `seconds` so the device ends the stream, and returns the capture plus a summary. The channel exits: run `roku_launch appId=dev` before testing further.
4. Check the file: `bsprof_info filePath=<path>` (header only, instant even at 600+ MB; duration reads 0 here).
5. Start broad: `analyze_bsprof mode=summary`.
6. Drill in only where the summary points: `mode=memory` (retained bytes, leaks) or `mode=cpu` (self time). Narrow with `top`, `filterModule`, `excludeModule` (e.g. `roku_ads_lib`), `threshold`.
7. Regressions: `compare_bsprof beforePath=... afterPath=...`.

### In code mode (`roku_run`)

```js
const summary = await roku.profile.analyze({ filePath: 'profiles/after.bsprof', mode: 'summary', top: 10 });
const diff = await roku.profile.compare({ beforePath: 'profiles/before.bsprof', afterPath: 'profiles/after.bsprof', top: 10 });
return { leaks: summary.report.topMemoryLeaks, diff: diff.diff };
```

Capture in a script: `roku_run timeoutMs=60000` with `await roku.profile.capture({ seconds: 45 })`. It writes to `roku-run/`. `seconds` is required and capped one second below the run's `timeoutMs` (30 s by default), and the capture stops when the run ends. Read paths must be inside the server's working directory.

### From a shell (`rokuctl`)

```sh
rokuctl profile.capture --seconds 30 --file after.bsprof
rokuctl profile.analyze after.bsprof summary --top 10
rokuctl profile.compare before.bsprof after.bsprof --out diff.json
```

## When it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| The first analysis takes minutes | Large file (tens of millions of entries) | Expected once; the parse is cached for the next call on the same file |
| `stream_http` from `roku_bsprof_capture` | The running channel was not deployed with the profiler | `roku_deploy profile=true`, reproduce, capture again |
| Duration 0 (`endedBy` `cut` or `forced`) | The stream ended before the channel exited | Keep `exitChannel=true`; if `forced`, raise `seconds` or check that Home reached the device |
| Empty or tiny report | Profiling was not enabled for that run | Redeploy with `profile=true`, reproduce again |
| `rokuctl` exit 2 `output_too_large` | A full report is over 64 KiB | Add `--out <file>` |
| ENOENT | Wrong path | Check the path. Tools and `rokuctl` take any path |
| `path_denied` in `roku_run` | The file is outside the working directory | Save the downloaded `.bsprof` inside the project folder, then pass that path |
