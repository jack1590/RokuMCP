---
name: runtime-ui-editing
description: Inspect and change a running Roku SceneGraph UI without redeploying (change a label, hide or move a node, focus it, add or remove one), read a field or a component's private m, see the full focus chain, count nodes for leaks, measure render-thread jank, or wait for a field to change, through the RTA On-Device Component. Use when the user asks to tweak the UI live, diagnose a freeze or a focus problem, check for leaked nodes, or wait until a field (such as video state) reaches a value.
---

# Inspect and change the UI live

RTA is an On-Device Component the channel must include. It listens on TCP 9000 and is not the debug console.

## Steps

1. Check that a dev channel runs: `roku_query_active_app` shows `ui-location` = `dev`.
2. Make sure RTA is in the channel. If the RTA tools say connection refused, redeploy with `roku_deploy rootDir=<build> rta=true`, adding `rtaComponents=[<component XML paths>]` for the components whose `m` you need. That injects RTA into the zipped package only; use it for debug builds.
3. Find the node: its BrightScript `id` (`title`, or a key path such as `#details.#list`), or a `uiElementId` (`RTA_<digits>`) when the tree shows one. Never use `name`: it is not addressable and the call returns OK with no change.
4. Read the current value: `roku_get_value nodeId=<id> field=<field>`.
5. Change it: `roku_edit_node nodeId=<id> fields={...}` (or `roku_set_node_visible`, `roku_move_node`, `roku_focus_node`, `roku_create_node`, `roku_remove_node`).
6. Read it again with `roku_get_value`. An OK reply alone is not proof.
7. To wait for a change (e.g. video starts): `roku_observe_field nodeId=<id> field=<field> match=<value> timeoutMs=<n>`. No change in time is a `timeout` error.
8. To diagnose a freeze or a focus problem:
   - `roku_get_focus_chain`: where focus really is, e.g. `MainScene > DetailsScreen#details > Group#list > Button#playButton`.
   - `roku_find_nodes_at_location x=<x> y=<y>`: what is drawn at a point, topmost first, for overlaps. Coordinates are in the scene's design resolution.
   - `roku_get_node_tree` (with `boundingRects=true` for rects): the whole tree with refs, when one question is not enough.
   - `roku_read_component_m path=readyForInteraction` (the scene), or with `nodeId=<id>` for a listed component.
   - `roku_count_nodes` before and after a flow, to spot leaked nodes.
   - `roku_responsiveness action=start`, interact, then `action=read` and `action=stop`, for render-thread jank.

### In code mode (`roku_run`)

```js
const before = await roku.rta.counts({ top: 5 });
await roku.input.keys({ keys: ['Down', 'Select'], delayMs: 400 });
await roku.device.sleep({ durationMs: 1500 });
return {
  focus: (await roku.rta.focusChain()).text,
  ready: (await roku.rta.m({ path: 'readyForInteraction' })).value,
  title: (await roku.rta.get({ nodeId: 'title', field: 'text' })).value,
  nodesBefore: before.totalNodes,
  nodesAfter: (await roku.rta.counts({ top: 5 })).totalNodes,
};
```

### From a shell (`rokuctl`)

```sh
rokuctl rta.focus-chain
rokuctl rta.m readyForInteraction
rokuctl rta.counts --top 10
rokuctl rta.responsiveness start
rokuctl rta.nodes-at 960 540
rokuctl rta.tree --bounding-rects --out tree.json
rokuctl code.run watch.js   # several calls, one start-up
```

## When it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| OK, but nothing changed | Used `name`, or a stale `uiElementId` | Use the node's `id` (or `#id` key path) and read it back |
| OK, then the value snaps back | Parent `LayoutGroup`, `RowList` or `MarkupGrid` relays out, or an observer rewrites the field | Change the parent, or the bound `ContentNode` |
| `found: false` | Wrong field name for that subtype, or a wrong id | Check the node in `roku_query_app_ui` |
| Connection refused, "RTA socket closed" | The channel has no RTA | `roku_deploy rta=true`, or bundle the RTA OnDeviceComponent, or set `"injectRdbOnDeviceComponent": true` in `launch.json` with `' vscode_rdb_on_device_component_entry` after `screen.show()` |
| Every RTA call times out after another tool or script was killed | A client closed its socket mid-request and the device's RTA task hung | Redeploy the channel (cold). roku-mcp itself never closes mid-request |
| "does not answer RTA_componentOperation" | The component was not listed | Redeploy with `rta=true` and that XML in `rtaComponents` |
| "Port 9000 did not answer through the Roku Cloud Emulator bridge" | Cloud Device: no RTA, or RCE does not bridge 9000 (unverified) | Use a LAN device for live editing |
| `roku_get_focus_chain`, `roku_get_node_tree` or `roku_find_nodes_at_location` is slow | They walk the whole tree on the render thread | Call them between steps, not in a tight loop |
| A `rokuctl` poll is slow | One process start per call, and `npx` resolves the package each time | Install roku-mcp and call `rokuctl` directly; put the calls of one poll in one `rokuctl code.run` script |
