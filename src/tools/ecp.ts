import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { READ_ONLY, WRITES, targetParams } from '../roku-config.js';
import * as sdk from '../sdk/index.js';
import { fail, jsonify, ok } from './result.js';

export function registerEcpTools(server: McpServer): void {
  server.registerTool(
    'roku_discover',
    {
      title: 'Discover LAN devices',
      annotations: READ_ONLY,
      description: 'Scan the local network for Roku devices using SSDP discovery. Returns a list of all found devices with their IP addresses. LAN only: for Roku Cloud Emulator devices use roku_rce_list_devices.',
      inputSchema: {
        timeoutMs: z.number().optional().default(3000).describe('How long to scan in milliseconds (default 3000)'),
      },
    },
    async (params) => {
      try {
        const devices = await sdk.discover({ timeoutMs: params.timeoutMs });
        if (devices.length === 0) {
          return ok('No Roku devices found on the network. SSDP discovery covers the LAN only; for Roku Cloud Emulator devices use roku_rce_list_devices.');
        }
        const list = devices.map((d, i) => `${i + 1}. ${d.host} (${d.location})`).join('\n');
        return ok(`Found ${devices.length} Roku device(s):\n${list}`);
      } catch (error) {
        return fail('Discovery failed', error);
      }
    }
  );

  server.registerTool(
    'roku_keypress',
    {
      title: 'Press key',
      annotations: WRITES,
      description: 'Send a single key press to the Roku device (via ECP on a LAN device, via the Instance API on a Roku Cloud Emulator device). Common keys: Home, Rev, Fwd, Play, Select, Left, Right, Down, Up, Back, InstantReplay, Info, Backspace, Search, Enter, Lit_<character>',
      inputSchema: {
        ...targetParams,
        key: z.string().describe('The key to press (e.g. Home, Select, Up, Down, Left, Right, Back, Lit_a)'),
      },
    },
    async (params) => {
      try {
        await sdk.keypress(params);
        return ok(`Key press sent: ${params.key}`);
      } catch (error) {
        return fail('Key press failed', error);
      }
    }
  );

  server.registerTool(
    'roku_keypress_sequence',
    {
      title: 'Press key sequence',
      annotations: WRITES,
      description: 'Send a sequence of key presses to the Roku device with an optional delay between each press.',
      inputSchema: {
        ...targetParams,
        keys: z.array(z.string()).describe('Array of keys to press in order'),
        delayMs: z
          .number()
          .optional()
          .default(100)
          .describe('Delay in milliseconds between each key press (default 100)'),
      },
    },
    async (params) => {
      try {
        await sdk.keySequence(params);
        return ok(`Key sequence sent: ${params.keys.join(', ')}`);
      } catch (error) {
        return fail('Key sequence failed', error);
      }
    }
  );

  server.registerTool(
    'roku_listen',
    {
      title: 'Hear Audio Guide speech',
      annotations: WRITES,
      description:
        "Hear what the Roku's Audio Guide (screen reader) says: records the device's HDMI audio through a USB capture card on this Mac while pressing keys, then transcribes it on-device (no audio leaves the Mac). Returns the transcript and the text spoken after each key press (words still being spoken at the next press land under that key: raise gapMs for a clean split). Needs macOS 26+ and the Xcode command line tools (a Swift helper is compiled on first use; the first call per locale downloads Apple's speech model), Audio Guide turned on (Settings > Accessibility, or press * (Info) four times) and a LAN device. Takes about 0.5 s + gapMs per key + tailMs (at most 300 s), plus 2-4 s to open the input and transcribe; sends progress notifications. One call at a time. A short clip can come back empty or a word off: raise gapMs/tailMs and keep the recording with file.",
      inputSchema: {
        ...targetParams,
        keys: z.array(z.string()).max(50).optional().default([]).describe('Keys to press in order (as in roku_keypress); "wait" presses nothing for one gap. Empty: just listen for tailMs.'),
        gapMs: z.number().int().min(0).max(30000).optional().default(3000).describe('Milliseconds after each key before the next (default 3000)'),
        tailMs: z.number().int().min(0).max(60000).optional().default(4000).describe('Milliseconds to keep recording after the last key (default 4000)'),
        audioDevice: z.string().optional().describe('Capture card to record, by name or index (an unknown name fails with the list of inputs). Defaults to ROKU_AUDIO_DEVICE, then the first capture card found by name. A microphone also records the room, so only the user can choose one, by setting ROKU_AUDIO_DEVICE.'),
        locale: z.string().optional().default('en-US').describe('Speech locale (default en-US), e.g. es-MX'),
        file: z.string().optional().describe('Keep the normalized recording (.wav) at this path'),
      },
    },
    async (params, extra) => {
      try {
        const token = extra._meta?.progressToken;
        const onProgress =
          token === undefined
            ? undefined
            : (progress: number, total: number, message: string) =>
                void extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress, total, message } }).catch(() => {});
        return ok(jsonify(await sdk.listen({ ...params, signal: extra.signal, onProgress })));
      } catch (error) {
        return fail('Listen failed', error);
      }
    }
  );

  server.registerTool(
    'roku_launch',
    {
      title: 'Launch channel',
      annotations: WRITES,
      description: 'Launch or deep-link into a channel on the Roku device. Use appId "dev" for the sideloaded developer channel.',
      inputSchema: {
        ...targetParams,
        appId: z.string().describe('Application ID to launch (use "dev" for the sideloaded channel)'),
        params: z
          .record(z.string(), z.string())
          .optional()
          .describe('Optional launch parameters for deep linking (key-value pairs)'),
        restart: z
          .boolean()
          .optional()
          .default(false)
          .describe('Exit the app first (ECP exit-app, falling back to Home) and wait ~1.5s. Channels with sdk_instant_resume only suspend on exit and will resume, not cold-start; use roku_deploy for a guaranteed cold start'),
      },
    },
    async (params) => {
      try {
        const { appId, label } = await sdk.launch(params);
        return ok(`Launched app ${appId} on ${label}`);
      } catch (error) {
        return fail('Launch failed', error);
      }
    }
  );

  server.registerTool(
    'roku_deep_link',
    {
      title: 'Deep link (launch or input)',
      annotations: WRITES,
      description:
        'Deep-link contentId + mediaType into a channel the way Roku certification tests it: via "launch" (ECP launch: starts the app, or resumes it with Instant Resume) or via "input" (ECP input: the running app gets an roInputEvent; needs supports_input_launch=1). ' +
        'With verifyPlaybackMs it then polls query/media-player until playback reaches "play" (or reports an error) and returns how long that took, e.g. 8000 to check that a movie or episode link starts playing without key presses. Check the screen too: a link to a series should land on its details page, not play.',
      inputSchema: {
        ...targetParams,
        appId: z.string().optional().default('dev').describe('Channel id (default "dev"; ignored for via "input", which goes to the foreground app)'),
        contentId: z.string().describe('Content id the channel looks up'),
        mediaType: z.string().describe('Roku deep-link mediaType, e.g. movie, episode, series, season, shortFormVideo, tvSpecial, live'),
        params: z.record(z.string(), z.string()).optional().describe('Extra parameters sent with contentId and mediaType'),
        via: z.enum(['launch', 'input']).optional().default('launch').describe('"launch" (default) or "input" (into the running app)'),
        restart: z.boolean().optional().default(false).describe('launch only: exit the app first (as roku_launch restart). An Instant Resume app then resumes instead of cold-starting; redeploy for a cold start'),
        verifyPlaybackMs: z.number().int().min(0).max(120000).optional().default(0).describe('Poll the media player for up to this many ms until it plays (0: do not check)'),
      },
    },
    async (params) => {
      try {
        return ok(jsonify(await sdk.deepLink(params)));
      } catch (error) {
        return fail('Deep link failed', error);
      }
    }
  );

  server.registerTool(
    'roku_query_device_info',
    {
      title: 'Query device info',
      annotations: READ_ONLY,
      description: 'Query the Roku device for its info: model, firmware version, serial number, network info, etc.',
      inputSchema: {
        ...targetParams,
      },
    },
    async (params) => {
      try {
        return ok(JSON.stringify(await sdk.deviceInfo(params), null, 2));
      } catch (error) {
        return fail('Query device info failed', error);
      }
    }
  );

  server.registerTool(
    'roku_query_active_app',
    {
      title: 'Query active app',
      annotations: READ_ONLY,
      description: 'Query the currently active (foreground) app on the Roku device.',
      inputSchema: {
        ...targetParams,
      },
    },
    async (params) => {
      try {
        return ok(JSON.stringify(await sdk.activeApp(params), null, 2));
      } catch (error) {
        return fail('Query active app failed', error);
      }
    }
  );

  server.registerTool(
    'roku_query_app_ui',
    {
      title: 'Query app UI tree',
      annotations: READ_ONLY,
      description: 'Get the current app UI tree as XML. Only works when a sideloaded dev channel is running. On a Roku Cloud Emulator device in the default "Limited" ECP mode this query is refused (403); the error explains how to switch the device to Permissive.',
      inputSchema: {
        ...targetParams,
      },
    },
    async (params) => {
      try {
        return ok(await sdk.appUi(params));
      } catch (error) {
        return fail('Query app UI failed', error);
      }
    }
  );

  server.registerTool(
    'roku_query_sg_nodes',
    {
      title: 'Query SceneGraph nodes',
      annotations: READ_ONLY,
      description: 'Query SceneGraph nodes on the Roku device. Use type "all" for all nodes, "roots" for root nodes, or "node" with a nodeId to inspect a specific node. On a Roku Cloud Emulator device in the default "Limited" ECP mode this query is refused (403); the error explains how to switch the device to Permissive.',
      inputSchema: {
        ...targetParams,
        type: z.enum(['all', 'roots', 'node']).describe('Type of query: "all", "roots", or "node"'),
        nodeId: z.string().optional().describe('Node ID to inspect (required when type is "node")'),
      },
    },
    async (params) => {
      try {
        return ok(await sdk.sgNodes(params));
      } catch (error) {
        return fail('Query SG nodes failed', error);
      }
    }
  );

  server.registerTool(
    'roku_type_text',
    {
      title: 'Type text',
      annotations: WRITES,
      description: 'Type a text string into the currently focused text field on the Roku device. Each character is sent as an individual Lit_ keypress. Use this for search fields, email inputs, password fields, etc. The result reports only the number of characters typed, never the text.',
      inputSchema: {
        ...targetParams,
        text: z.string().describe('The text string to type'),
        delayMs: z
          .number()
          .optional()
          .default(50)
          .describe('Delay in milliseconds between each character (default 50)'),
      },
    },
    async (params) => {
      try {
        return ok(`Typed ${await sdk.typeText(params)} characters`);
      } catch (error) {
        return fail('Type text failed', error);
      }
    }
  );

  server.registerTool(
    'roku_query_media_player',
    {
      title: 'Query media player',
      annotations: READ_ONLY,
      description: 'Query the media player state on the Roku device. Returns playback state (play, pause, buffer, stop, none), position, duration, and error info. Use this to verify video playback in tests. On a Roku Cloud Emulator device in the default "Limited" ECP mode this query is refused (403); the error explains how to switch the device to Permissive.',
      inputSchema: {
        ...targetParams,
      },
    },
    async (params) => {
      try {
        return ok(JSON.stringify(await sdk.mediaPlayer(params), null, 2));
      } catch (error) {
        return fail('Query media player failed', error);
      }
    }
  );

  server.registerTool(
    'roku_find_node',
    {
      title: 'Find UI node',
      annotations: READ_ONLY,
      description: 'Search the app UI tree for a node. nodeId matches a node whose id or name attribute equals the value; alternatively pass attr and value to match any attribute. Returns the matching node with all its properties (text, visible, focused, subtype, bounds, etc.). Only works when a sideloaded dev channel is running. On a Roku Cloud Emulator device in the default "Limited" ECP mode this query is refused (403); the error explains how to switch the device to Permissive.',
      inputSchema: {
        ...targetParams,
        nodeId: z.string().optional().describe('Matches the node id or name attribute (e.g. "emailBox", "settingsTabs")'),
        attr: z.string().optional().describe('Attribute name to search by (e.g. "subtype", "text", "name")'),
        value: z.string().optional().describe('Attribute value to match (e.g. "AccountSettingsScreen")'),
      },
    },
    async (params) => {
      try {
        const results = await sdk.findNode(params);
        if (results.length === 0) {
          const searchDesc = params.nodeId ? `id or name "${params.nodeId}"` : `${params.attr}="${params.value}"`;
          return ok(`No node found with ${searchDesc} in the current UI tree.`);
        }
        return ok(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
      } catch (error) {
        return fail('Find node failed', error);
      }
    }
  );

  server.registerTool(
    'roku_get_focused_node',
    {
      title: 'Get focused node',
      annotations: READ_ONLY,
      description: 'Get the currently focused node in the app UI tree. Returns the node with all its properties (id, subtype, text, bounds, etc.). Only works when a sideloaded dev channel is running. On a Roku Cloud Emulator device in the default "Limited" ECP mode this query is refused (403); the error explains how to switch the device to Permissive.',
      inputSchema: {
        ...targetParams,
      },
    },
    async (params) => {
      try {
        const focused = await sdk.focusedNode(params);
        return ok(focused ? JSON.stringify(focused, null, 2) : 'No focused node found in the current UI tree.');
      } catch (error) {
        return fail('Get focused node failed', error);
      }
    }
  );

  server.registerTool(
    'roku_sleep',
    {
      title: 'Sleep',
      annotations: READ_ONLY,
      description: 'Wait for a specified duration. Use this between navigation steps to allow the UI to render, animations to complete, or content to load. The duration is clamped to 0..30000 ms.',
      inputSchema: {
        durationMs: z.number().describe('Duration to wait in milliseconds (e.g. 1000 for 1 second, 5000 for 5 seconds)'),
      },
    },
    async (params) => ok(`Waited ${await sdk.sleep(params)}ms`)
  );
}
