/**
 * ECP developer queries (port 8060, developer mode): chanperf, texture memory, frame rate, object
 * counts, rendezvous and lifecycle beacon tracking, app state and the registry; plus a headless
 * Roku Resource Monitor capture through roku-perf.
 */
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { XMLParser } from 'fast-xml-parser';
import path from 'node:path';
import { captureResourceMonitor, findResourceMonitor, PerfError, type RrmCaptureResult, type RrmPanel } from 'roku-perf';
import { rceUnsupported, resolveTarget, type RokuTarget, type TargetParams } from '../roku-config.js';
import { xmlParser } from './device.js';
import { RokuError } from './errors.js';
import { linearRegExp } from './linear-regexp.js';
import { perfTarget } from './profiler.js';
import { registryClear, registryReadRta, registryWrite } from './rta.js';

export const PERF_KINDS = ['chanperf', 'texture-memory', 'frame-rate', 'object-counts', 'rendezvous', 'beacons'] as const;
export type PerfKind = (typeof PERF_KINDS)[number];

export interface PerfQueryOptions extends TargetParams {
  kind: PerfKind;
  /** App to query or track. chanperf and tracking default to the foreground app; object-counts to "dev". */
  appId?: string;
  /** rendezvous and beacons: start tracking, read the events queued since the last read, or stop. Default read. */
  action?: 'start' | 'read' | 'stop';
  /** chanperf: CPU averaging window in seconds. */
  durationSeconds?: number;
  /** texture-memory: only the N largest bitmaps (default 20). */
  top?: number;
}

const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const appPath = (appId?: string) => (appId ? '/' + encodeURIComponent(appId) : '');

/** GETs or POSTs an ECP path and returns the root element, throwing when the device reports a failure. */
async function ecpXml(target: RokuTarget, ecpPath: string, method: 'GET' | 'POST' = 'GET'): Promise<Record<string, any>> {
  const body = await target.ecp(ecpPath, { method });
  const parsed = xmlParser.parse(body) as Record<string, any>;
  const rootName = Object.keys(parsed).find((k) => k !== '?xml');
  const root = rootName ? parsed[rootName] : undefined;
  if (!root || typeof root !== 'object') throw new RokuError('ecp_unexpected', `ECP ${ecpPath} returned no XML document: ${String(body).slice(0, 200)}`);
  if (root.status !== undefined && root.status !== 'OK') {
    const why = root.error ?? root['error-message'] ?? root.status;
    throw new RokuError('ecp_failed', `ECP ${ecpPath} failed: ${typeof why === 'string' ? why : JSON.stringify(why)}. These queries need developer mode, and store apps need a device keyed with the app's developer key.`);
  }
  return root;
}

/** Lifecycle beacons (`<app-compile-initiate><timestamp>…`) as one timeline, in time order. */
export function beaconTimeline(root: Record<string, any>): Array<{ event: string; timestamp: number; sinceFirstMs: number }> {
  const events: Array<{ event: string; timestamp: number }> = [];
  for (const [event, value] of Object.entries(root)) {
    for (const item of asArray(value as any)) {
      const ts = Number(item?.timestamp);
      if (item && typeof item === 'object' && Number.isFinite(ts)) events.push({ event, timestamp: ts });
    }
  }
  events.sort((a, b) => a.timestamp - b.timestamp);
  const first = events[0]?.timestamp ?? 0;
  return events.map((e) => ({ ...e, sinceFirstMs: e.timestamp - first }));
}

/** One ECP developer query, parsed from XML; tracking kinds start, read or stop a queue on the device. */
export async function perfQuery(options: PerfQueryOptions): Promise<Record<string, unknown>> {
  const target = await resolveTarget(options);
  const action = options.action ?? 'read';
  switch (options.kind) {
    case 'chanperf': {
      const q = options.durationSeconds ? `?duration-seconds=${options.durationSeconds}` : '';
      return ecpXml(target, `query/chanperf${appPath(options.appId)}${q}`);
    }
    case 'texture-memory': {
      const root = await ecpXml(target, 'query/r2d2-bitmaps');
      // Roku OS 16 nests one <rographics> per graphics instance under <graphics-instances>.
      const instances = asArray<Record<string, any>>(root['graphics-instances']?.rographics ?? root.rographics);
      const sizeOf = (b: Record<string, unknown>) => Number(b.size) || 0;
      const all = instances.flatMap((g) => asArray<Record<string, unknown>>(g.bitmap));
      return {
        channelId: root['channel-id'],
        instances: instances.map((g) => {
          const bitmaps = asArray<Record<string, unknown>>(g.bitmap);
          return {
            textureMemory: g['texture-memory'],
            systemMemory: g['sytem-memory'] ?? g['system-memory'], // Roku's own spelling is "sytem"
            bitmapCount: bitmaps.length,
            bitmapBytes: bitmaps.reduce((n, b) => n + sizeOf(b), 0),
          };
        }),
        largest: all.sort((a, b) => sizeOf(b) - sizeOf(a)).slice(0, options.top ?? 20),
      };
    }
    case 'frame-rate':
      return ecpXml(target, 'query/graphics-frame-rate');
    case 'object-counts': {
      const root = await ecpXml(target, `query/app-object-counts/${encodeURIComponent(options.appId ?? 'dev')}`);
      // Roku OS 16 wraps the list in a second <objects> next to the totals.
      const outer = root.objects ?? {};
      const objects = asArray<Record<string, unknown>>((outer.objects ?? outer).object)
        .map((o) => ({ type: String(o.type ?? o.name), count: Number(o.count), bytesPhysical: o['num-bytes-physical'] === undefined ? undefined : Number(o['num-bytes-physical']) }))
        .sort((a, b) => b.count - a.count);
      const { objects: _o, status: _s, ...rest } = root;
      return { ...rest, totalObjects: outer['objects-count'], totalBytesPhysical: outer['objects-num-bytes-physical'], objects };
    }
    case 'rendezvous': {
      if (action === 'start') return ecpXml(target, `sgrendezvous/track${appPath(options.appId)}`, 'POST');
      if (action === 'stop') return ecpXml(target, 'sgrendezvous/untrack', 'POST');
      const root = await ecpXml(target, 'query/sgrendezvous');
      const data = root.data ?? {};
      const { item, ...meta } = data;
      return { ...meta, events: asArray(item), timestamp: root.timestamp };
    }
    case 'beacons': {
      if (action === 'start') return ecpXml(target, `fwbeacons/track${appPath(options.appId)}`, 'POST');
      if (action === 'stop') return ecpXml(target, 'fwbeacons/untrack', 'POST');
      const root = await ecpXml(target, 'query/fwbeacons');
      const { timestamp, status: _s, ...events } = root;
      return {
        trackingEnabled: root['tracking-enabled'],
        pluginId: root['plugin-id'],
        dropCount: root['drop-count'],
        count: root.count,
        timeline: beaconTimeline(events),
        timestamp,
      };
    }
  }
}

/** query/app-state (Roku OS 13+): "active", "background" (suspended by Instant Resume) or "inactive". */
export async function appState(options: TargetParams & { appId?: string } = {}): Promise<{ appId: string; state: string; raw: Record<string, unknown> }> {
  const appId = options.appId ?? 'dev';
  const root = await ecpXml(await resolveTarget(options), `query/app-state/${encodeURIComponent(appId)}`);
  return { appId, state: String(root.state ?? root['app-state'] ?? 'unknown'), raw: root };
}

/** Registry values stay strings: a long numeric id must not round through a JS number. */
const textParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false });
const SECRET_KEY = /token|secret|password|passwd|auth|session|cookie|credential|jwt|bearer|key$|apikey|refresh|entitlement|signature|hmac/i;
/** The same names as SECRET_KEY, for matching inside text: any name containing one of the words, or ending in "key". */
/** "key" as "[kK][eE][yY]": V8's linear engine has no i flag. */
const anyCase = (word: string) => [...word].map((c) => `[${c.toLowerCase()}${c.toUpperCase()}]`).join('');
const SECRET_WORDS = ['token', 'secret', 'password', 'passwd', 'auth', 'session', 'cookie', 'credential', 'jwt', 'bearer', 'refresh', 'entitlement', 'signature', 'hmac'];
const SECRET_WORD = `(?:[\\w.-]*(?:${SECRET_WORDS.map(anyCase).join('|')})[\\w.-]*|[\\w.-]*${anyCase('key')})`;
/** name=value in URLs and query strings, and "name": "value" in JSON that did not parse. Linear engine: values come from the device. */
const SECRET_PARAM = linearRegExp(`(^|[?&;,\\s])(${SECRET_WORD})=([^&\\s"';,]+)`, 'g');
const SECRET_JSON = linearRegExp(`("${SECRET_WORD}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, 'g');
/** Longer values are redacted whole: no registry value a person needs to read is this long. */
const MAX_REDACT_CHARS = 16_384;
const JWT = linearRegExp('eyJ[\\w-]+\\.[\\w-]+\\.[\\w-]*', 'g');

type RawSections = Record<string, Record<string, string>>;
export type RegistrySections = Record<string, Record<string, string | { bytes: number }>>;

const redacted = (value: string) => `<redacted ${Buffer.byteLength(value)} bytes>`;

function redactText(text: string): string {
  return text
    .replace(/(Bearer\s+)[\w.~+/=-]+/gi, '$1<redacted>')
    .replace(JWT, '<jwt>')
    .replace(SECRET_PARAM, (_m, lead: string, name: string) => `${lead}${name}=<redacted>`)
    .replace(SECRET_JSON, (_m, head: string) => `${head}"<redacted>"`);
}

/** JSON values redacted field by field: secret-named fields entirely, other strings as text. */
function redactJson(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, SECRET_KEY.test(k) ? redacted(typeof v === 'string' ? v : JSON.stringify(v) ?? '') : redactJson(v)])
    );
  }
  return value;
}

/** One registry value with tokens removed: JSON field by field, else as text. */
export function redactValue(value: string): string {
  if (value.length > MAX_REDACT_CHARS) return redacted(value);
  const t = value.trim();
  if (t.startsWith('{') || t.startsWith('[')) {
    try {
      return JSON.stringify(redactJson(JSON.parse(t)));
    } catch {
      // not JSON: fall through to the text patterns
    }
  }
  return redactText(value);
}

/**
 * Registries hold sign-in tokens. By default each key comes back as its size only; with
 * `values`, values come back redacted: secret-named keys and sections entirely, and inside other
 * values JWTs, Bearer tokens, secret-named JSON fields and secret-named query parameters.
 */
export function shapeRegistry(raw: RawSections, values = false): RegistrySections {
  const out: RegistrySections = {};
  for (const [section, items] of Object.entries(raw)) {
    out[section] = {};
    for (const [key, value] of Object.entries(items)) {
      const bytes = Buffer.byteLength(value);
      if (!values) out[section][key] = { bytes };
      else if (SECRET_KEY.test(key) || SECRET_KEY.test(section)) out[section][key] = redacted(value);
      else out[section][key] = redactValue(value);
    }
  }
  return out;
}

/** query/registry: the app's sections and keys (sizes, or redacted values) and the bytes of registry space left. */
export async function registryRead(options: TargetParams & { appId?: string; showValues?: boolean } = {}): Promise<{
  appId: string;
  spaceAvailable: number | null;
  sections: RegistrySections;
}> {
  const appId = options.appId ?? 'dev';
  const ecpPath = `query/registry/${encodeURIComponent(appId)}`;
  const target = await resolveTarget(options);
  const root = (textParser.parse(await target.ecp(ecpPath)) as Record<string, any>)['plugin-registry'];
  if (!root || root.status !== 'OK') throw new RokuError('ecp_failed', `ECP ${ecpPath} failed: ${JSON.stringify(root?.error ?? root?.status ?? 'no plugin-registry document')}. It needs developer mode; for a store app, a device keyed with its developer key.`);
  const reg = root.registry ?? {};
  const raw: RawSections = {};
  for (const sec of asArray<Record<string, any>>(reg.sections?.section)) {
    const items: Record<string, string> = {};
    for (const i of asArray<Record<string, unknown>>(sec.items?.item)) items[String(i.key)] = String(i.value ?? '');
    raw[String(sec.name)] = items;
  }
  const space = Number(reg['space-available']);
  return { appId, spaceAvailable: Number.isFinite(space) ? space : null, sections: shapeRegistry(raw, options.showValues) };
}

export interface RegistryOptions extends TargetParams {
  /** read (default), write or clear. Write and clear go through RTA in the running dev channel. */
  action?: 'read' | 'write' | 'clear';
  /** read: the app whose registry to list (default "dev"). */
  appId?: string;
  /** write: section -> key -> value; a null value deletes that key. */
  values?: Record<string, Record<string, string | null>>;
  /** clear: the sections to delete. */
  sections?: string[];
  /** clear: delete every section of the dev channel. */
  all?: boolean;
  /** read: return values (redacted) instead of key sizes. */
  showValues?: boolean;
}

/**
 * Reads the registry through ECP (falling back to RTA for the dev channel when ECP refuses, as in
 * the Cloud Emulator's Limited mode); writes and clears through RTA, then reads back.
 */
export async function registry(options: RegistryOptions) {
  const action = options.action ?? 'read';
  if (action === 'read') {
    try {
      return { action, source: 'ecp' as const, ...(await registryRead(options)) };
    } catch (ecpError) {
      if ((options.appId ?? 'dev') !== 'dev') throw ecpError;
      try {
        return { action, source: 'rta' as const, appId: 'dev', spaceAvailable: null, sections: shapeRegistry(await registryReadRta(options), options.showValues) };
      } catch (rtaError) {
        const ecp = ecpError instanceof Error ? ecpError.message : String(ecpError);
        const rta = rtaError instanceof Error ? rtaError.message : String(rtaError);
        throw new RokuError(ecpError instanceof RokuError ? ecpError.code : 'ecp_failed', `${ecp} The RTA fallback failed too: ${rta}`);
      }
    }
  }
  if (options.appId && options.appId !== 'dev') throw new RokuError('bad_args', 'Registry write and clear work on the sideloaded dev channel only (through RTA); leave appId out.');
  if (action === 'write') {
    if (!options.values || Object.keys(options.values).length === 0) throw new RokuError('bad_args', 'Pass values: { "<section>": { "<key>": "<value>" or null } }.');
    await registryWrite({ ...options, values: options.values });
  } else {
    if (!options.all && !options.sections?.length) throw new RokuError('bad_args', 'Pass sections (names to delete), or all: true to delete every section of the dev channel.');
    await registryClear(options);
  }
  // Readback: an OK from RTA alone is not proof the registry changed.
  const after = await registryRead({ ...options, appId: 'dev', showValues: false }).catch(() => undefined);
  return { action, done: true, after: after ?? 'ECP query/registry was refused; read it back with action "read" (RTA).' };
}

export interface RrmCaptureOptions extends TargetParams {
  /** How long to sample. The run ends at the Resource Monitor's next 60 s save after it. */
  seconds: number;
  /** Session JSON to write; defaults to a timestamped file in the OS temp folder. */
  file?: string;
  appId?: string;
  panels?: RrmPanel[];
  pollingIntervalSec?: number;
}

/** Resource Monitor 4.2 on macOS first saved about 115 s after start (then every 60 s), so wait longer than roku-perf's 75 s default. */
const RRM_FLUSH_TIMEOUT_MS = 150_000;

/** Runs Roku Resource Monitor headless (Data Collection Mode) and returns the session JSON it saved. */
export async function rrmCapture(options: RrmCaptureOptions): Promise<RrmCaptureResult & { note: string }> {
  // Resource Monitor 4.2.18 headless takes only --device-ip: with a Cloud Device it exits "Invalid IP address: undefined".
  const unsupported = rceUnsupported(options, 'roku_rrm_capture', 'Roku Resource Monitor (4.2.18) records only a LAN device IP. Use a LAN Roku device (pass host), or roku_perf_query on the Cloud Device.');
  if (unsupported) throw new RokuError('unsupported_target', unsupported);
  if (!findResourceMonitor()) {
    throw new RokuError(
      'rrm_not_found',
      'Roku Resource Monitor 4.2+ is not installed (macOS: /Applications/roku-resource-monitor.app). Install it from the Roku developer site, or set ROKU_RRM_EXE to its executable.'
    );
  }
  const outFile = path.resolve(options.file ?? path.join(os.tmpdir(), `roku-rrm-${Date.now()}.json`));
  // roku-perf deletes outFile before Resource Monitor starts: only ever a .json session file.
  if (!outFile.toLowerCase().endsWith('.json')) throw new RokuError('bad_args', `file must end in .json: ${outFile}`);
  if (existsSync(outFile)) {
    try {
      JSON.parse(readFileSync(outFile, 'utf8'));
    } catch {
      throw new RokuError('bad_args', `${outFile} exists and is not a JSON session file; pick another path (it would be deleted).`);
    }
  }
  const target = perfTarget(await resolveTarget(options));
  try {
    const result = await captureResourceMonitor({ target, outFile, seconds: options.seconds, channelId: options.appId, panels: options.panels, pollingIntervalSec: options.pollingIntervalSec, flushTimeoutMs: RRM_FLUSH_TIMEOUT_MS });
    return {
      ...result,
      note: result.flushed
        ? 'Open the file in Roku Resource Monitor (File > Open) to see the graphs.'
        : 'The Resource Monitor did not save again after the capture time; the file holds its previous save only.',
    };
  } catch (error) {
    if (error instanceof PerfError) throw new RokuError(error.code, error.message);
    throw error;
  }
}
