import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { RRM_PANELS } from 'roku-perf';
import { DESTRUCTIVE, READ_ONLY, WRITES, targetParams } from '../roku-config.js';
import * as sdk from '../sdk/index.js';
import { PERF_KINDS } from '../sdk/perf.js';
import { fail, heartbeat, jsonify, ok } from './result.js';

const ECP_DEV =
  ' Needs developer mode; a Streaming Store app also needs a device keyed with its developer key. On a Roku Cloud Emulator device in "Limited" ECP mode these queries fail with a 403.';

export function registerPerfTools(server: McpServer): void {
  server.registerTool(
    'roku_perf_query',
    {
      title: 'ECP performance query',
      annotations: WRITES, // start/stop change the device's tracking state
      description:
        'Read a Roku ECP developer query, parsed to JSON. kind: chanperf (CPU % and memory of the foreground app; since Roku OS 15.2 also raw /proc stat), texture-memory (r2d2-bitmaps: texture memory used/available/max and the largest loaded bitmaps), frame-rate (rendered graphics fps, OS 12+), object-counts (BrightScript objects by type, largest first, OS 13+), ' +
        'rendezvous (SceneGraph thread rendezvous events: action start, then read for the events since the last read, then stop) and beacons (app and media lifecycle beacons such as compile, splash and exit, as a timeline: start, read, stop; OS 12+). Tracking keeps at most 1000 events between reads.' +
        ECP_DEV,
      inputSchema: {
        ...targetParams,
        kind: z.enum(PERF_KINDS).describe('Which query'),
        appId: z.string().optional().describe('App to query or track. chanperf and tracking default to the foreground app; object-counts to "dev"'),
        action: z.enum(['start', 'read', 'stop']).optional().default('read').describe('rendezvous and beacons: start tracking, read queued events, or stop (default read)'),
        durationSeconds: z.number().int().min(1).max(60).optional().describe('chanperf: CPU averaging window in seconds'),
        top: z.number().int().positive().max(500).optional().default(20).describe('texture-memory: how many of the largest bitmaps to list (default 20)'),
      },
    },
    async (params) => {
      try {
        return ok(jsonify(await sdk.perfQuery(params)));
      } catch (error) {
        return fail('Performance query failed', error);
      }
    }
  );

  server.registerTool(
    'roku_app_state',
    {
      title: 'App state',
      annotations: READ_ONLY,
      description:
        'Read an app\'s state with ECP query/app-state (Roku OS 13+): "active" (in the foreground), "background" (suspended by Instant Resume) or "inactive". Use it to check Instant Resume: after ECP exit-app a suspended app reports "background", and the next launch resumes it instead of cold-starting.' +
        ECP_DEV,
      inputSchema: {
        ...targetParams,
        appId: z.string().optional().default('dev').describe('App id (default "dev", the sideloaded channel)'),
      },
    },
    async (params) => {
      try {
        return ok(jsonify(await sdk.appState(params)));
      } catch (error) {
        return fail('App state failed', error);
      }
    }
  );

  server.registerTool(
    'roku_registry',
    {
      title: 'Read or change the app registry',
      annotations: DESTRUCTIVE, // write and clear change stored app data
      description:
        'Read, write or clear an app\'s registry (roRegistry: sign-in state, settings). read (default) uses ECP query/registry and returns each section, its keys and the bytes of registry space left; values are left out unless showValues is true, and even then keys or sections named like token, auth, session, password or secret come back redacted, as do JWTs, Bearer tokens, secret-named JSON fields and secret-named query parameters inside other values. ' +
        'When ECP refuses, read falls back to RTA for the dev channel (LAN devices only: on Roku Cloud Emulator, ECP registry reads answer "Device not keyed" and RCE does not bridge RTA\'s port 9000). write (values: section -> key -> string, or null to delete the key) and clear (sections, or all: true) change the running dev channel\'s registry through the RTA On-Device Component (deploy with roku_deploy rta=true), flush it, and read it back. Clearing sign-in sections signs the app out.' +
        ECP_DEV,
      inputSchema: {
        ...targetParams,
        action: z.enum(['read', 'write', 'clear']).optional().default('read').describe('read (default), write or clear'),
        appId: z.string().optional().describe('read: app id (default "dev"). write and clear work on the dev channel only'),
        showValues: z.boolean().optional().default(false).describe('read: return values (secrets redacted) instead of key sizes'),
        values: z
          .record(z.string(), z.record(z.string(), z.string().nullable()))
          .optional()
          .describe('write: { "<section>": { "<key>": "<value>" or null to delete } }'),
        sections: z.array(z.string()).optional().describe('clear: section names to delete'),
        all: z.boolean().optional().describe('clear: delete every section of the dev channel'),
      },
    },
    async (params) => {
      try {
        return ok(jsonify(await sdk.registry(params)));
      } catch (error) {
        return fail('Registry failed', error);
      }
    }
  );

  server.registerTool(
    'roku_rrm_capture',
    {
      title: 'Roku Resource Monitor capture',
      annotations: READ_ONLY,
      description:
        'Record memory, graphics memory, CPU, SceneGraph nodes, frame rate, registry use, rendezvous and object bytes with Roku Resource Monitor 4.2+ in headless Data Collection Mode, and return the path and size of the session JSON it saved (open it in Resource Monitor to see the graphs). Takes at least about 2 minutes. ' +
        'Needs Resource Monitor installed on this computer (macOS: /Applications/roku-resource-monitor.app, or set ROKU_RRM_EXE). Resource Monitor writes its file on a timer (first after about 2 minutes, then every 60 s), so the call lasts until the first save after `seconds` (up to about seconds + 150 s) and the file covers whole save blocks: data after the last save is lost. LAN devices only: Resource Monitor takes a device IP, so Roku Cloud Emulator devices are refused. Not available in code mode.',
      inputSchema: {
        ...targetParams,
        seconds: z.number().int().min(10).max(1800).describe('How long to sample, in seconds (10-1800)'),
        file: z.string().optional().describe('Session file to write (.json). Defaults to a timestamped file in the OS temp folder'),
        appId: z.string().optional().describe('App to monitor (default "dev")'),
        panels: z.array(z.enum(RRM_PANELS)).optional().describe('Panels to record (default all)'),
        pollingIntervalSec: z.number().int().min(1).max(10).optional().describe('Seconds between samples (1-10, default 1)'),
      },
    },
    async (params, extra) => {
      const stop = heartbeat(extra, 'Recording with Resource Monitor', params.seconds + 150);
      try {
        return ok(jsonify(await sdk.rrmCapture(params)));
      } catch (error) {
        return fail('Resource Monitor capture failed', error);
      } finally {
        stop();
      }
    }
  );
}
