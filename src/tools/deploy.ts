import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DESTRUCTIVE, passwordParam, targetParams } from '../roku-config.js';
import * as sdk from '../sdk/index.js';
import { fail, ok } from './result.js';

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
}
