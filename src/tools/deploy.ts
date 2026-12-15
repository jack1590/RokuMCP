import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DESTRUCTIVE, WRITES, passwordParam, targetParams } from '../roku-config.js';
import * as sdk from '../sdk/index.js';
import { fail, heartbeat, jsonify, ok } from './result.js';

export function registerDeployTools(server: McpServer): void {
  server.registerTool(
    'roku_deploy',
    {
      title: 'Deploy dev channel',
      annotations: DESTRUCTIVE,
      description: 'Sideload (deploy) a Roku application to the device. Packages the files in rootDir into a zip and uploads it, which replaces the installed dev channel and cold-starts it. Works on LAN devices and on Roku Cloud Emulator devices (rceDevice).',
      inputSchema: {
        ...targetParams,
        password: passwordParam,
        rootDir: z.string().describe('Absolute path to the project root directory containing the manifest file'),
        files: z
          .array(z.string())
          .optional()
          .describe('Glob patterns for files to include. Defaults to all files in rootDir (**/*).'),
        stagingDir: z
          .string()
          .optional()
          .describe('Scratch folder roku-deploy empties, fills and deletes. Defaults to a unique temp folder; must not be rootDir, inside it, or contain it.'),
        profile: z
          .boolean()
          .optional()
          .describe('Enable the BrightScript Profiler for roku_bsprof_capture: adds bsprof_enable=1, bsprof_data_dest=network, bsprof_enable_mem=1 and bsprof_enable_lines=1 to the zipped manifest. The manifest on disk is not changed.'),
        rta: z
          .boolean()
          .optional()
          .describe('Inject the roku-test-automation (RTA) On-Device Component into the zipped package, for the runtime UI tools (port 9000). Adds the component files, puts the component in the scene and lets the scene answer roku_read_component_m. Debug builds only; the files on disk are not changed.'),
        rtaComponents: z
          .array(z.string())
          .optional()
          .describe('With rta: component XML paths relative to rootDir (e.g. components/Screens/DetailsScreen.xml) whose m should be readable with roku_read_component_m'),
      },
    },
    async (params) => {
      try {
        const result = await sdk.deploy(params);
        const note =
          (result.identical ? ' (the device reported the package as identical to the installed one)' : '') +
          (params.profile ? ' with the BrightScript Profiler enabled (capture with roku_bsprof_capture)' : '') +
          (params.rta ? ' with the RTA On-Device Component injected (port 9000)' : '');
        return ok(`Successfully deployed app from ${result.rootDir} to ${result.label}${note}`);
      } catch (error) {
        return fail('Deploy failed', error);
      }
    }
  );

  server.registerTool(
    'roku_delete_dev_channel',
    {
      title: 'Delete dev channel',
      annotations: DESTRUCTIVE,
      description: 'Delete the currently sideloaded developer channel from the Roku device (LAN or Roku Cloud Emulator).',
      inputSchema: {
        ...targetParams,
        password: passwordParam,
      },
    },
    async (params) => {
      try {
        const { label } = await sdk.deleteDevChannel(params);
        return ok(`Successfully deleted dev channel from ${label}`);
      } catch (error) {
        return fail('Delete dev channel failed', error);
      }
    }
  );

  server.registerTool(
    'roku_cert_check',
    {
      title: 'Certification preflight',
      annotations: WRITES, // launch: true restarts the app on the device
      description:
        "Check an app folder against Roku certification and Static Analysis rules before submitting: required manifest attributes and the image files they name, rsg_version=1.3 (blocks publishing since 2026-10-01; Roku also requires a minimum firmware of 15.1.0), roAppMemoryMonitor use (blocking since 2026-10-01), roHttpAgent.InitClientCertificates() (blocking from 2027-04-01), Instant Resume (sdk_instant_resume, required for large U.S. apps), supports_input_launch and the AppLaunchComplete beacon. " +
        "Each finding is pass, fail, warn or info, with the requirement number and enforcement date. Also runs Roku's sca-cmd when found (ROKU_SCA_CMD, or sca-cmd on PATH; needs Java) and returns its output. With launch: true it also exits and relaunches the app on the device and times the launch from ECP lifecycle beacons, and says whether Instant Resume made it a resume. Roku's own report is authoritative.",
      inputSchema: {
        ...targetParams,
        rootDir: z.string().describe('Absolute path of the app folder that holds the manifest (the folder you deploy)'),
        staticAnalysis: z.boolean().optional().default(true).describe("Run Roku's sca-cmd when found (default true)"),
        severity: z.enum(['info', 'warning', 'error']).optional().default('warning').describe('sca-cmd --severity (default warning)'),
        launch: z.boolean().optional().default(false).describe('Also exit, relaunch and time the app on the device (needs a device; restarts the app)'),
        appId: z.string().optional().default('dev').describe('launch: app id (default "dev")'),
        launchTimeoutMs: z.number().int().min(5000).max(120000).optional().default(30000).describe('launch: how long to wait for the launch beacons (default 30000)'),
      },
    },
    async (params, extra) => {
      const stop = heartbeat(extra, 'Running certification checks');
      try {
        return ok(jsonify(await sdk.certCheck({ ...params, signal: extra.signal })));
      } catch (error) {
        return fail('Certification check failed', error);
      } finally {
        stop();
      }
    }
  );
}
