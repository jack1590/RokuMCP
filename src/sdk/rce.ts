import { runCost, type RceDevice } from 'roku-rce';
import { friendlyError } from '../roku-config.js';
import { RCE_BILLING, rceCore } from '../rce.js';
import { RokuError } from './errors.js';

function deviceRef(param?: string): string {
  const ref = param || process.env.ROKU_RCE_DEVICE;
  if (!ref) throw new RokuError('no_cloud_device', 'No Cloud Device given. Pass rceDevice (an id or exact name from roku_rce_list_devices) or set ROKU_RCE_DEVICE.');
  return ref;
}

function runSummary(device: RceDevice) {
  const run = device.running_device;
  if (!run || device.status === 'shutdown') return null;
  return {
    runId: run.id,
    status: device.status,
    snapshotId: run.snapshot_id,
    snapshotName: run.snapshot_name ?? null,
    createdAt: run.created_at,
    startedByThisServer: rceCore().startedHere(device),
    ...runCost(run),
  };
}

function deviceSummary(device: RceDevice) {
  return {
    id: device.id,
    name: device.name,
    deviceType: device.device_type,
    status: device.status,
    firmware: device.firmware_version_display_name ?? device.firmware_version_id ?? null,
    lastSnapshot: device.last_snapshot_id ? { id: device.last_snapshot_id, name: device.last_snapshot_name ?? null } : null,
    run: runSummary(device),
  };
}

export type CloudDeviceSummary = ReturnType<typeof deviceSummary>;

/** Every Cloud Device of the account behind ROKU_RCE_TOKEN, with any current Run and its cost so far. Free. */
export async function listCloudDevices(): Promise<CloudDeviceSummary[]> {
  return (await rceCore().listDevices()).map(deviceSummary);
}

/** One Cloud Device: Run state, cost so far, auto-stop time, Snapshots and the firmware RCE offers for it. Free. */
export async function cloudStatus(options: { rceDevice?: string } = {}) {
  const core = rceCore();
  const device = await core.findDevice(deviceRef(options.rceDevice));
  const [snapshotList, firmwareList] = await Promise.all([
    core.listSnapshots(device.id),
    // The firmware list is a convenience: a failure must not hide the status.
    core.listFirmwareVersions(device.device_type).catch(() => undefined),
  ]);
  const snapshots = snapshotList.map((s) => ({ id: s.id, name: s.name, createdAt: s.created_at, ready: s.ready, live: s.live, base: s.base, firmwareVersionId: s.firmware_version_id ?? null }));
  const firmwareVersions = firmwareList?.map((f) => ({ id: f.firmware_version_id, name: f.display_name })) ?? null;
  return { ...deviceSummary(device), snapshots, firmwareVersions };
}

export interface CloudStartOptions {
  rceDevice?: string;
  snapshotId?: number;
  /** Firmware to boot (an id from cloudStatus firmwareVersions), e.g. the next-release build. Default: RCE's choice. */
  firmwareVersionId?: string;
  /** RCE ends the Run on its own after this many minutes (default 60); the only automatic stop. */
  maxRuntimeMinutes?: number;
}

/** Starts a billed Run and waits until it takes input. Refuses a device that already has a Run. */
export async function cloudStart(options: CloudStartOptions = {}) {
  const core = rceCore();
  const device = await core.findDevice(deviceRef(options.rceDevice));
  if (device.status !== 'shutdown') {
    throw new RokuError(
      'run_exists',
      `Cloud Device ${device.id} (${device.name}) already has a Run (status ${device.status}). Nothing was started. ` +
        'Inspect it with roku_rce_status, or end it with roku_rce_stop.',
      { bare: true }
    );
  }
  const minutes = options.maxRuntimeMinutes ?? 60;
  const shown = await core.start(device.id, { snapshotId: options.snapshotId, firmwareVersionId: options.firmwareVersionId, maxRuntime: minutes * 60 });
  const runId = shown.running_device?.id;
  try {
    const ready = await core.waitUntilReady(device.id, { timeoutMs: 240_000 });
    return { started: true, device: deviceSummary(ready), billing: RCE_BILLING };
  } catch (error) {
    // runId lets roku_run stop exactly this Run if it kills the script.
    throw Object.assign(
      new RokuError(
        'not_ready',
        `The Run on Cloud Device ${device.id} was started and is billing, but it did not become ready: ${friendlyError(error)}. ` +
          'Check it with roku_rce_status, and end it with roku_rce_stop if you do not need it.',
        { bare: true }
      ),
      { runId }
    );
  }
}

/**
 * Cleanup after a killed roku_run script: requests a stop (no wait for shutdown) of the Run with
 * this id, only while it is the device's current Run and this server started it.
 */
export async function stopScriptRun(rceDevice: string | undefined, runId: number): Promise<{ deviceId: number; stopped: boolean }> {
  const core = rceCore();
  const device = await core.findDevice(deviceRef(rceDevice));
  if (device.running_device?.id !== runId || !core.startedHere(device)) return { deviceId: device.id, stopped: false };
  await core.stop(device.id, { runId }); // refuses if that Run stopped being current meanwhile
  return { deviceId: device.id, stopped: true };
}

/** Stops the device's current Run (even one another client started) and waits for shutdown. */
export async function cloudStop(options: { rceDevice?: string } = {}) {
  const core = rceCore();
  const device = await core.findDevice(deviceRef(options.rceDevice));
  const run = runSummary(device);
  if (!run) return { stopped: false, message: `Cloud Device ${device.id} (${device.name}) has no Run.`, device: deviceSummary(device) };
  await core.stop(device.id, { runId: run.runId });
  const after = await core.waitUntilShutdown(device.id, { timeoutMs: 240_000 });
  return { stopped: true, runId: run.runId, startedByThisServer: run.startedByThisServer, billedMinutesAtStop: run.billedMinutes, costUsdAtStop: run.costUsd, device: deviceSummary(after) };
}
