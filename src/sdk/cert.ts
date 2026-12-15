/**
 * Certification preflight: the manifest and source rules Roku's Static Analysis enforces (with the
 * dates its "Upcoming enforcement" table gives), Roku's own sca-cmd when installed, and an optional
 * on-device launch measured with ECP lifecycle beacons.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { resolveTarget, type TargetParams } from '../roku-config.js';
import { exitApp } from './device.js';
import { RokuError } from './errors.js';
import { appState, perfQuery } from './perf.js';

export type CertStatus = 'pass' | 'fail' | 'warn' | 'info';

export interface CertFinding {
  id: string;
  status: CertStatus;
  detail: string;
  /** Roku certification requirement number, when Roku names one. */
  requirement?: string;
  /** Date Static Analysis starts blocking publishing on this check. */
  enforcedFrom?: string;
  where?: string[];
}

export interface CertCheckOptions extends TargetParams {
  /** App folder with the manifest (the folder you deploy). */
  rootDir: string;
  /** Run Roku's sca-cmd (ROKU_SCA_CMD, else sca-cmd on PATH) when found. Default true. */
  staticAnalysis?: boolean;
  /** sca-cmd --severity. Default warning. */
  severity?: 'info' | 'warning' | 'error';
  /** Also restart the app on the device and time its launch with ECP lifecycle beacons. Default false. */
  launch?: boolean;
  /** App to launch (default "dev"). */
  appId?: string;
  /** How long to wait for the launch beacons (default 30000 ms). */
  launchTimeoutMs?: number;
  /** Tests only: the date the enforcement dates are compared with. */
  now?: Date;
  /** Aborting it stops sca-cmd and the launch wait (roku_run sets it). */
  signal?: AbortSignal;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** manifest key=value lines (comments and blank lines skipped). */
export function parseManifest(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq > 0) out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
  }
  return out;
}

const SOURCE_EXT = /\.(brs|bs|xml)$/i;
const SKIP_DIR = new Set(['node_modules', '.git', 'out', 'dist', '.roku-deploy-staging']);
const MAX_FILES = 5000;

/** BrightScript, BrighterScript and component XML files under rootDir (at most MAX_FILES). */
function sourceFiles(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (out.length >= MAX_FILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIR.has(entry.name)) walk(full);
      } else if (entry.isFile() && SOURCE_EXT.test(entry.name)) out.push(full);
    }
  };
  walk(rootDir);
  return out;
}

/** A BrightScript line without its comment: ' (outside a string literal) or a leading rem. */
export function stripBrsComment(line: string): string {
  if (/^\s*rem\b/i.test(line)) return '';
  let inString = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') inString = !inString; // "" inside a string toggles twice
    else if (line[i] === "'" && !inString) return line.slice(0, i);
  }
  return line;
}

/** "file:line" for each code line matching re, at most `limit`; comments do not count. */
function grep(files: string[], rootDir: string, re: RegExp, limit = 10): string[] {
  const hits: string[] = [];
  for (const file of files) {
    let text = readFileSync(file, 'utf8');
    // XML comments, blanked to keep line numbers.
    if (file.toLowerCase().endsWith('.xml')) text = text.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, ' '));
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length && hits.length < limit; i++) {
      if (re.test(stripBrsComment(lines[i]))) hits.push(`${path.relative(rootDir, file)}:${i + 1}`);
    }
    if (hits.length >= limit) break;
  }
  return hits;
}

const ICON_KEYS = ['mm_icon_focus_hd', 'mm_icon_focus_sd', 'mm_icon_focus_fhd', 'splash_screen_hd', 'splash_screen_sd', 'splash_screen_fhd', 'splash_screen_uhd'];

/** The manifest and source checks; pure apart from reading files. */
export function staticChecks(dir: string, now = new Date()): CertFinding[] {
  const rootDir = path.resolve(dir);
  const manifestPath = path.join(rootDir, 'manifest');
  if (!existsSync(manifestPath)) throw new RokuError('no_manifest', `No manifest in ${rootDir}. Pass the app folder you deploy.`);
  const m = parseManifest(readFileSync(manifestPath, 'utf8'));
  const files = sourceFiles(rootDir);
  const findings: CertFinding[] = [];
  const dated = (from: string): CertStatus => (now >= new Date(from + 'T00:00:00Z') ? 'fail' : 'warn');

  const screensaver = m.screensaver_title !== undefined;
  for (const key of [screensaver ? 'screensaver_title' : 'title', 'major_version', 'minor_version', 'build_version', 'mm_icon_focus_hd']) {
    if (!m[key]) findings.push({ id: `manifest.${key}`, status: 'fail', requirement: '6.4', detail: `The manifest is missing "${key}" or it is empty.` });
  }
  if (!m.splash_screen_hd && !m.splash_screen_fhd) findings.push({ id: 'manifest.splash_screen_hd', status: 'warn', requirement: '6.4', detail: 'The manifest has no splash_screen_hd.' });
  if (['major_version', 'minor_version', 'build_version'].every((k) => m[k] !== undefined && Number(m[k]) === 0)) {
    findings.push({ id: 'manifest.version', status: 'fail', requirement: '6.1', detail: 'The version is 0.0.0.' });
  }
  for (const key of ICON_KEYS) {
    const value = m[key];
    const file = value?.startsWith('pkg:/') ? path.resolve(rootDir, value.slice(5)) : undefined;
    // Only files inside the app folder count: pkg:/../ cannot point outside the package.
    if (file && (!file.startsWith(rootDir + path.sep) || !existsSync(file))) {
      findings.push({ id: `manifest.${key}.file`, status: 'fail', requirement: '6.4', detail: `"${value}" (${key}) is not in the app folder.` });
    }
  }

  findings.push(
    m.rsg_version === '1.3'
      ? { id: 'manifest.rsg_version', status: 'pass', detail: 'rsg_version=1.3.' }
      : {
          id: 'manifest.rsg_version',
          status: dated('2026-10-01'),
          enforcedFrom: '2026-10-01',
          detail: `rsg_version is ${m.rsg_version ?? 'not set (defaults to 1.2)'}; Static Analysis requires rsg_version=1.3 and a minimum firmware of 15.1.0 or later.`,
        }
  );

  const memory = grep(files, rootDir, /roAppMemoryMonitor/i, 3);
  findings.push(
    memory.length
      ? { id: 'source.memory_monitor', status: 'pass', detail: 'The app creates roAppMemoryMonitor.', where: memory }
      : {
          id: 'source.memory_monitor',
          status: dated('2026-10-01'),
          enforcedFrom: '2026-10-01',
          detail: 'No roAppMemoryMonitor in the source: apps must register for the Memory Monitor APIs (roAppMemoryNotificationEvent).',
        }
  );

  const certs = grep(files, rootDir, /InitClientCertificates\s*\(/i);
  if (certs.length) {
    findings.push({ id: 'source.init_client_certificates', status: dated('2027-04-01'), enforcedFrom: '2027-04-01', detail: 'roHttpAgent.InitClientCertificates() is deprecated.', where: certs });
  }

  findings.push(
    m.sdk_instant_resume === '1'
      ? { id: 'manifest.instant_resume', status: 'pass', requirement: '4.14', detail: 'sdk_instant_resume=1.' }
      : {
          id: 'manifest.instant_resume',
          status: 'info',
          requirement: '4.14',
          enforcedFrom: '2026-10-01',
          detail: 'No sdk_instant_resume=1. Instant Resume is required from 2026-10-01 for U.S. apps averaging over 5 million streaming hours a month.',
        }
  );

  findings.push(
    m.supports_input_launch === '1'
      ? { id: 'manifest.supports_input_launch', status: 'pass', detail: 'supports_input_launch=1.' }
      : { id: 'manifest.supports_input_launch', status: 'warn', detail: 'No supports_input_launch=1: deep links sent with ECP input to the running app are not delivered.' }
  );

  const beacon = grep(files, rootDir, /signalBeacon\s*\(\s*"AppLaunchComplete"/i, 1);
  findings.push(
    beacon.length
      ? { id: 'source.app_launch_complete', status: 'pass', requirement: '3.2', detail: 'The app signals AppLaunchComplete.', where: beacon }
      : { id: 'source.app_launch_complete', status: 'warn', requirement: '3.2', detail: 'No signalBeacon("AppLaunchComplete") in the source: launch time is measured from that beacon.' }
  );
  return findings;
}

/** sca-cmd from ROKU_SCA_CMD, else the first sca-cmd on PATH. */
function findScaCmd(env = process.env): string | undefined {
  if (env.ROKU_SCA_CMD) return env.ROKU_SCA_CMD;
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(dir, process.platform === 'win32' ? 'sca-cmd.bat' : 'sca-cmd');
    if (dir && existsSync(candidate)) return candidate;
  }
  return undefined;
}

const MAX_SCA_OUTPUT = 20_000;

const SCA_TIMEOUT_MS = 180_000;

export interface ScaResult {
  ran: boolean;
  command?: string;
  exitCode?: number;
  timedOut?: boolean;
  output: string;
}

async function runScaCmd(rootDir: string, severity: string, signal?: AbortSignal): Promise<ScaResult> {
  const cmd = findScaCmd();
  if (!cmd) {
    return { ran: false, output: "Roku's Static Analysis CLI (sca-cmd) was not found. Download sca-cmd.zip from the Roku developer site, then put its bin folder on PATH or set ROKU_SCA_CMD to bin/sca-cmd." };
  }
  // Node runs a .bat/.cmd only through cmd.exe; quote both paths (a path cannot contain ").
  const win = process.platform === 'win32' && /\.(bat|cmd)$/i.test(cmd);
  if (win && /["%]/.test(cmd + rootDir)) return { ran: false, output: 'sca-cmd was not run: its path or rootDir contains " or %.' };
  const [file, args] = win ? ['cmd.exe', ['/d', '/s', '/c', `""${cmd}" "${rootDir}" --severity ${severity}"`]] : [cmd, [rootDir, '--severity', severity]];
  return new Promise((resolve) => {
    const done = (error: (Error & { code?: unknown; killed?: boolean; signal?: string | null }) | null, stdout = '', stderr = '') => {
      const text = `${stdout}${stderr ? '\n' + stderr : ''}`.trim();
      const output = text.length > MAX_SCA_OUTPUT ? '…' + text.slice(-MAX_SCA_OUTPUT) : text;
      const cancelled = error?.code === 'ABORT_ERR' || Boolean(signal?.aborted);
      const overflow = error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      const timedOut = Boolean(error?.killed) && !cancelled && !overflow;
      if (error && typeof error.code !== 'number' && !timedOut && !cancelled && !overflow) {
        resolve({ ran: false, command: path.basename(cmd), output: `sca-cmd could not run: ${error.message}` });
        return;
      }
      const why = cancelled
        ? 'sca-cmd was stopped because the run was cancelled. '
        : overflow
          ? 'sca-cmd printed more than 10 MB and was stopped; the end of its output is below. '
          : timedOut
            ? `sca-cmd was stopped after ${SCA_TIMEOUT_MS / 1000} s. `
            : '';
      resolve({
        ran: true,
        command: path.basename(cmd),
        exitCode: error ? (typeof error.code === 'number' ? error.code : undefined) : 0,
        ...(timedOut ? { timedOut } : {}),
        output: why + (output || (error ? error.message : '')),
      });
    };
    try {
      execFile(file, args, { timeout: SCA_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024, signal, windowsVerbatimArguments: win }, (error, stdout, stderr) => done(error, stdout, stderr));
    } catch (error) {
      done(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export interface LaunchCheck {
  appId: string;
  /** App state right after the exit: "background" means the launch below was an Instant Resume, not a cold start. */
  stateAfterExit: string;
  /** Undefined when the app state could not be read (Roku OS before 13). */
  coldStart?: boolean;
  timeline: Array<{ event: string; timestamp: number; sinceFirstMs: number }>;
  /** Ms from the first beacon to a launch-complete beacon, when the device reported one. */
  launchMs?: number;
  note?: string;
}

/** Exits the app, tracks ECP lifecycle beacons, launches it and collects the beacons until launch completes. */
async function measureLaunch(options: CertCheckOptions): Promise<LaunchCheck> {
  const appId = options.appId ?? 'dev';
  const target = await resolveTarget(options);
  const timeoutMs = options.launchTimeoutMs ?? 30_000;
  await exitApp(target, appId);
  const stateAfterExit = (await appState({ ...options, appId }).catch(() => ({ state: 'unknown' }))).state;
  await perfQuery({ ...options, kind: 'beacons', action: 'start', appId }).catch((error: unknown) => {
    const why = error instanceof Error ? error.message : String(error);
    throw new RokuError('ecp_failed', `The app ${appId} was exited, but beacon tracking could not start, so it was not relaunched: ${why}`);
  });
  const timeline: LaunchCheck['timeline'] = [];
  try {
    await perfQuery({ ...options, kind: 'beacons', action: 'read' }); // drop anything queued before the launch
    await target.ecp(`launch/${encodeURIComponent(appId)}`, { method: 'POST' });
    const since = Date.now();
    while (Date.now() - since < timeoutMs && !options.signal?.aborted) {
      await wait(1000);
      const read = (await perfQuery({ ...options, kind: 'beacons', action: 'read' })) as { timeline: LaunchCheck['timeline'] };
      timeline.push(...read.timeline);
      if (timeline.some((e) => /launch-complete/i.test(e.event))) break;
    }
  } finally {
    await perfQuery({ ...options, kind: 'beacons', action: 'stop' }).catch(() => undefined);
  }
  timeline.sort((a, b) => a.timestamp - b.timestamp);
  const first = timeline[0]?.timestamp ?? 0;
  for (const e of timeline) e.sinceFirstMs = e.timestamp - first;
  const done = timeline.find((e) => /launch-complete/i.test(e.event));
  const coldStart = stateAfterExit === 'unknown' ? undefined : stateAfterExit !== 'background';
  return {
    appId,
    stateAfterExit,
    coldStart,
    timeline,
    launchMs: done ? done.sinceFirstMs : undefined,
    note: [
      coldStart === false ? 'The app was suspended (Instant Resume), so this measured a resume. Redeploy it (roku_deploy) for a cold start.' : undefined,
      coldStart === undefined ? 'The app state could not be read (query/app-state needs Roku OS 13+), so whether this was a cold start is unknown.' : undefined,
      done ? undefined : `No launch-complete beacon within ${timeoutMs} ms. Check the console for "[beacon.signal] |AppLaunchComplete" (roku_console_wait).`,
    ]
      .filter(Boolean)
      .join(' ') || undefined,
  };
}

/** Certification preflight for an app folder; with `launch`, also times a launch on the device. */
export async function certCheck(options: CertCheckOptions) {
  const rootDir = path.resolve(options.rootDir);
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) throw new RokuError('bad_args', `rootDir ${rootDir} is not a folder.`);
  const findings = staticChecks(rootDir, options.now);
  const staticAnalysis = options.staticAnalysis === false ? undefined : await runScaCmd(rootDir, options.severity ?? 'warning', options.signal);
  const launch = options.launch ? await measureLaunch(options) : undefined;
  const count = (s: CertStatus) => findings.filter((f) => f.status === s).length;
  return {
    rootDir,
    summary: { fail: count('fail'), warn: count('warn'), pass: count('pass'), info: count('info') },
    findings,
    staticAnalysis,
    launch,
    note: "These checks mirror Roku Static Analysis rules and dates; Roku's own report (sca-cmd, or the Developer Dashboard) is authoritative.",
  };
}
