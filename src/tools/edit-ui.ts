import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { RceError } from 'roku-rce';
import { DESTRUCTIVE, READ_ONLY, WRITES, targetParams } from '../roku-config.js';
import * as sdk from '../sdk/index.js';
import { isRtaError, type RtaResponse } from '../sdk/rta.js';
import { RokuError } from '../sdk/errors.js';
import { errorText, failure, type ToolResult } from './result.js';

const RTA_SETUP_HINT =
  '\n\nThis tool talks to the roku-test-automation (RTA) On-Device Component on TCP port 9000. ' +
  'If the connection is refused, the channel does not include RTA. To enable it, either bundle the RTA OnDeviceComponent in your channel ' +
  'OR (when sideloading via roku-debug) set `"injectRdbOnDeviceComponent": true` in launch.json and add the marker comment ' +
  '`\' vscode_rdb_on_device_component_entry` immediately after `screen.show()` inside `main()`. ' +
  'A successful install logs `[RTA][INFO] OnDeviceComponent init` at channel launch.';

const RCE_PORT_9000 =
  'Port 9000 did not answer through the Roku Cloud Emulator bridge (RCE answered with a closed-port status). ' +
  'RCE does not bridge port 9000: it answered 502 even while the channel logged "[RTA][INFO] OnDeviceComponent init" ' +
  '(RCE documents bridges for 8080, 8081, 8082, 8085, 8087, 9999 and 49152-65535). Use a LAN Roku device for runtime UI editing.';

/** One error text for every edit-UI tool; RCE closed-port errors get their own explanation. */
function rtaFailure(prefix: string, error: unknown): ToolResult {
  if (error instanceof RceError && error.code === 'port_closed') return failure(`${prefix}: ${RCE_PORT_9000}`);
  // The tool's own argument errors are shown as written; everything else (no device too) gets the RTA hint.
  if (error instanceof RokuError && error.bare) return failure(error.message);
  return failure(`${errorText(prefix, error)}${RTA_SETUP_HINT}`);
}

const EDIT_UI_RULE =
  ' Address nodes by their uiElementId (RTA_<digits>) when the tree shows one, else by their BrightScript id (sent as "#id") or a key path like "#details.#list"; a name attribute is not addressable and returns OK while changing nothing. ' +
  'Verify every change with roku_get_value: OK alone is not proof. On a Roku Cloud Emulator device these tools fail: RCE does not bridge port 9000.';

function summarizeResponse(json: RtaResponse): string {
  if (!json) return '(no response)';
  if (json.error) return `RTA error: ${typeof json.error === 'string' ? json.error : JSON.stringify(json.error)}`;
  const { id: _id, timeTaken: _t, ...rest } = json;
  void _id; void _t;
  const trimmed = JSON.stringify(rest);
  return trimmed === '{}' ? 'OK' : trimmed;
}

const rtaResult = (what: string, json: RtaResponse): ToolResult => ({
  content: [{ type: 'text', text: `${what} -> ${summarizeResponse(json)}` }],
  isError: isRtaError(json) || undefined,
});

export function registerEditUiTools(server: McpServer): void {
  server.registerTool(
    'roku_edit_node',
    {
      title: 'Edit node fields',
      annotations: WRITES,
      description:
        'Edit a SceneGraph node on the running dev channel at runtime by setting one or more fields. ' +
        'Uses the roku-test-automation (RTA) On-Device Component on TCP port 9000 — the same backend the SceneGraph Inspector in the vscode-brightscript-language extension uses. ' +
        'Requires RTA to be present in the running channel (see README "Runtime UI Editing"). ' +
        'nodeId can be either a `uiElementId` like "RTA_1773" (as shown by roku_query_sg_nodes) or a BrightScript scene-level `id`. ' +
        'Common fields: visible (boolean), translation ([x,y]), text (string), color (hex like "0xRRGGBBAA"), opacity (number 0..1).' + EDIT_UI_RULE,
      inputSchema: {
        ...targetParams,
        nodeId: z.string().describe('uiElementId (e.g. "RTA_1773") or BrightScript scene id of the node to edit'),
        fields: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.number())]))
          .describe('Map of field name -> new value. Each field becomes one setValue request.'),
      },
    },
    async (params) => {
      try {
        const results = await sdk.editNode(params);
        const lines = results.map((r) => `${r.field} = ${JSON.stringify(r.value)} -> ${summarizeResponse(r.response)}`);
        return {
          content: [{ type: 'text', text: `Updated node "${params.nodeId}":\n${lines.join('\n')}` }],
          isError: results.some((r) => isRtaError(r.response)) || undefined,
        };
      } catch (error) {
        return rtaFailure('Edit node failed', error);
      }
    }
  );

  server.registerTool(
    'roku_set_node_visible',
    {
      title: 'Set node visibility',
      annotations: WRITES,
      description: 'Show or hide a SceneGraph node by id via RTA setValue on the `visible` field.' + EDIT_UI_RULE,
      inputSchema: {
        ...targetParams,
        nodeId: z.string().describe('uiElementId (e.g. "RTA_1773") or BrightScript scene id of the node'),
        visible: z.boolean().describe('true to show, false to hide'),
      },
    },
    async (params) => {
      try {
        return rtaResult(`${params.visible ? 'Showed' : 'Hid'} "${params.nodeId}"`, await sdk.setNodeVisible(params));
      } catch (error) {
        return rtaFailure('Set visible failed', error);
      }
    }
  );

  server.registerTool(
    'roku_move_node',
    {
      title: 'Move node',
      annotations: WRITES,
      description: 'Move a SceneGraph node to a new position by setting its `translation` field to [x, y].' + EDIT_UI_RULE,
      inputSchema: {
        ...targetParams,
        nodeId: z.string().describe('uiElementId or scene id of the node to move'),
        x: z.number().describe('Target x coordinate in pixels'),
        y: z.number().describe('Target y coordinate in pixels'),
      },
    },
    async (params) => {
      try {
        return rtaResult(`Moved "${params.nodeId}" to [${params.x}, ${params.y}]`, await sdk.moveNode(params));
      } catch (error) {
        return rtaFailure('Move node failed', error);
      }
    }
  );

  server.registerTool(
    'roku_focus_node',
    {
      title: 'Focus node',
      annotations: WRITES,
      description: 'Set focus on a SceneGraph node by id via RTA focusNode.' + EDIT_UI_RULE,
      inputSchema: {
        ...targetParams,
        nodeId: z.string().describe('uiElementId or scene id of the node to focus'),
        on: z.boolean().optional().describe('true to set focus (default), false to remove'),
      },
    },
    async (params) => {
      try {
        return rtaResult(`Focus(${params.on ?? true}) "${params.nodeId}"`, await sdk.focusNode(params));
      } catch (error) {
        return rtaFailure('Focus node failed', error);
      }
    }
  );

  server.registerTool(
    'roku_remove_node',
    {
      title: 'Remove node',
      annotations: DESTRUCTIVE,
      description: 'Remove a SceneGraph node from its parent at runtime via RTA removeNode.' + EDIT_UI_RULE,
      inputSchema: {
        ...targetParams,
        nodeId: z.string().describe('uiElementId or scene id of the node to remove'),
      },
    },
    async (params) => {
      try {
        return rtaResult(`Removed "${params.nodeId}"`, await sdk.removeNode(params));
      } catch (error) {
        return rtaFailure('Remove node failed', error);
      }
    }
  );

  server.registerTool(
    'roku_create_node',
    {
      title: 'Create node',
      annotations: WRITES,
      description:
        'Create a new SceneGraph node at runtime and append it as a child of an existing node via RTA createChild. ' +
        'Subtype must be a SceneGraph node type registered for the running scene (e.g. Label, Rectangle, Poster, Group).' + EDIT_UI_RULE,
      inputSchema: {
        ...targetParams,
        parentId: z.string().describe('uiElementId or scene id of the parent node'),
        subtype: z.string().describe('SceneGraph subtype to create (Label, Rectangle, Poster, Group, ...)'),
        id: z.string().optional().describe('Optional id to set on the new node'),
        fields: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.number())]))
          .optional()
          .describe('Optional initial fields to set on the new node'),
      },
    },
    async (params) => {
      try {
        return rtaResult(`Created <${params.subtype}>${params.id ? ` id="${params.id}"` : ''} under "${params.parentId}"`, await sdk.createNode(params));
      } catch (error) {
        return rtaFailure('Create node failed', error);
      }
    }
  );

  server.registerTool(
    'roku_get_value',
    {
      title: 'Get node field value',
      annotations: READ_ONLY,
      description:
        'Read a field value from a SceneGraph node at runtime via RTA getValue. Returns the value as JSON. ' +
        'Pass either nodeId+field, or a full keyPath like "MainScene.rowList.0.title".' + EDIT_UI_RULE,
      inputSchema: {
        ...targetParams,
        nodeId: z.string().optional().describe('uiElementId or scene id of the node (combined with `field`)'),
        field: z.string().optional().describe('Field name on the node (used with nodeId)'),
        keyPath: z.string().optional().describe('Full RTA keyPath instead of nodeId+field (e.g. "MainScene.rowList.focusedRow.title.text")'),
        base: z.enum(['global', 'scene', 'elementId', 'focusedNode', 'nodeRef', 'appUI']).optional().describe('RTA base (default inferred from nodeId, or "scene" when using keyPath)'),
      },
    },
    async (params) => {
      try {
        const json = await sdk.getValue(params);
        return { content: [{ type: 'text', text: JSON.stringify(json, null, 2) }], isError: isRtaError(json) || undefined };
      } catch (error) {
        return rtaFailure('Get value failed', error);
      }
    }
  );

  server.registerTool(
    'roku_observe_field',
    {
      title: 'Observe node field',
      annotations: READ_ONLY,
      description:
        'Wait for a SceneGraph field to change (or match a specific value) via RTA onFieldChange (onFieldChangeOnce on an older On-Device Component). ' +
        'Returns when the observer fires; no change within timeoutMs is an error. Great for "wait until video starts playing" style assertions.' + EDIT_UI_RULE,
      inputSchema: {
        ...targetParams,
        nodeId: z.string().optional().describe('uiElementId or scene id of the node'),
        keyPath: z.string().optional().describe('Full RTA keyPath (alternative to nodeId+field)'),
        field: z.string().optional().describe('Field name to observe (used with nodeId)'),
        match: z
          .union([z.string(), z.number(), z.boolean()])
          .optional()
          .describe('Optional value to wait for. If omitted, fires on any change.'),
        timeoutMs: z.number().optional().default(10_000).describe('How long to wait before giving up (default 10000)'),
      },
    },
    async (params) => {
      try {
        const json = await sdk.observeField(params);
        return { content: [{ type: 'text', text: JSON.stringify(json, null, 2) }], isError: isRtaError(json) || undefined };
      } catch (error) {
        return rtaFailure('Observe field failed', error);
      }
    }
  );

  server.registerTool(
    'roku_count_nodes',
    {
      title: 'Count SceneGraph nodes',
      annotations: READ_ONLY,
      description:
        'Count the nodes in the running scene graph through RTA getAllCount: the total and the count per subtype, largest first. Compare a count before and after a flow to spot leaked nodes.' + EDIT_UI_RULE,
      inputSchema: {
        ...targetParams,
        top: z.number().int().positive().optional().describe('Only the N most frequent subtypes (default: all)'),
      },
    },
    async (params) => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await sdk.nodeCounts(params), null, 2) }] };
      } catch (error) {
        return rtaFailure('Count nodes failed', error);
      }
    }
  );

  server.registerTool(
    'roku_get_focus_chain',
    {
      title: 'Get focus chain',
      annotations: READ_ONLY,
      description:
        'The focused node and all its ancestors from the scene down, e.g. "MainScene > HomeScreen#home > RowList#rows", through RTA storeNodeReferences and getFocusedNode. ' +
        'It walks the whole tree on the render thread, so call it between steps, not in a tight loop.' + EDIT_UI_RULE,
      inputSchema: { ...targetParams },
    },
    async (params) => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await sdk.focusChain(params), null, 2) }] };
      } catch (error) {
        return rtaFailure('Get focus chain failed', error);
      }
    }
  );

  server.registerTool(
    'roku_get_node_tree',
    {
      title: 'Get node tree',
      annotations: READ_ONLY,
      description:
        'The whole running scene graph through RTA storeNodeReferences, as a flat list: each node has its ref, its parentRef (-1 for the scene), subtype, id, and for renderable nodes visible, opacity and translation. ' +
        'boundingRects=true adds each node\'s sceneRect in scene coordinates; arrayGridChildren=true adds the item components inside RowList and MarkupGrid. ' +
        'Refs are valid for this answer only. It walks the whole tree on the render thread, and a big scene gives a big answer: prefer roku_get_focus_chain or roku_find_nodes_at_location for one question.' +
        EDIT_UI_RULE,
      inputSchema: {
        ...targetParams,
        boundingRects: z.boolean().optional().describe("Add each rendered node's sceneRect {x, y, width, height} and the design resolution"),
        arrayGridChildren: z.boolean().optional().describe('Include the item components inside RowList, MarkupGrid and other ArrayGrids'),
      },
    },
    async (params) => {
      try {
        // Compact: a scene has thousands of nodes.
        return { content: [{ type: 'text', text: JSON.stringify(await sdk.nodeTree(params)) }] };
      } catch (error) {
        return rtaFailure('Get node tree failed', error);
      }
    }
  );

  server.registerTool(
    'roku_find_nodes_at_location',
    {
      title: 'Find nodes at a location',
      annotations: READ_ONLY,
      description:
        'The rendered nodes whose bounding rect contains the point (x, y), topmost first, each with its path from the scene, e.g. "MainScene > HomeScreen#home > Poster#hero". ' +
        'Use it for overlaps: what covers a button, or what is under a point on a screenshot. Hidden or fully transparent nodes, and nodes under a hidden ancestor, are left out. ' +
        'Coordinates are in the scene\'s design resolution (the answer gives it), the same space as translation; scale screenshot pixels to it first. ' +
        'Built on RTA storeNodeReferences with bounding rects, like RTA\'s own findNodesAtLocation. Topmost order follows tree order, so it is approximate for items inside a RowList or MarkupGrid.' +
        EDIT_UI_RULE,
      inputSchema: {
        ...targetParams,
        x: z.number().describe('X in scene coordinates'),
        y: z.number().describe('Y in scene coordinates'),
      },
    },
    async (params) => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await sdk.nodesAt(params), null, 2) }] };
      } catch (error) {
        return rtaFailure('Find nodes at location failed', error);
      }
    }
  );

  server.registerTool(
    'roku_read_component_m',
    {
      title: "Read a component's m",
      annotations: READ_ONLY,
      description:
        "Read a value from a component's `m` (its private state, e.g. m.readyForInteraction or m.videoPlayer.state) through RTA getComponentGlobalAAKeyPath. " +
        'The component must include RTA_componentOperation: deploy with roku_deploy rta=true and list its XML in rtaComponents (the scene always gets it).' + EDIT_UI_RULE,
      inputSchema: {
        ...targetParams,
        nodeId: z.string().optional().describe('uiElementId (RTA_<digits>) or scene key path of the component; omit for the scene'),
        path: z.string().describe('Key path inside m, e.g. "readyForInteraction" or "videoPlayer.state"'),
      },
    },
    async (params) => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await sdk.componentM(params), null, 2) }] };
      } catch (error) {
        return rtaFailure("Read component m failed", error);
      }
    }
  );

  server.registerTool(
    'roku_responsiveness',
    {
      title: 'Render-thread responsiveness',
      annotations: WRITES,
      description:
        'Measure render-thread responsiveness (jank) through RTA: action=start begins tracking on the device, read returns the data, stop ends it. ' +
        'The tracking lives on the device, so start, interact, then read. RTA marks this API deprecated for its 3.0.' + EDIT_UI_RULE,
      inputSchema: {
        ...targetParams,
        action: z.enum(['start', 'read', 'stop']).describe('start, read or stop'),
        periodTickCount: z.number().int().positive().optional().describe('start: ticks per period'),
        periodsTrackCount: z.number().int().positive().optional().describe('start: how many periods to keep'),
        tickDuration: z.number().int().positive().optional().describe('start: tick length in ms'),
      },
    },
    async (params) => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await sdk.responsiveness(params), null, 2) }] };
      } catch (error) {
        return rtaFailure('Responsiveness failed', error);
      }
    }
  );
}
