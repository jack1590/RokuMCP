import { XMLParser } from 'fast-xml-parser';
import { discoverRokuDevices, type DiscoveredDevice } from '../discovery.js';
import { resolveTarget, type RokuTarget, type TargetParams } from '../roku-config.js';

export const xmlParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** SSDP scan of the LAN (Cloud Devices are not found this way). */
export function discover(options: { timeoutMs?: number } = {}): Promise<DiscoveredDevice[]> {
  return discoverRokuDevices(options.timeoutMs ?? 3000);
}

/** query/device-info, parsed from XML. */
export async function deviceInfo(target: TargetParams = {}): Promise<Record<string, unknown>> {
  return xmlParser.parse(await (await resolveTarget(target)).ecp('query/device-info'));
}

/** query/active-app, parsed from XML. */
export async function activeApp(target: TargetParams = {}): Promise<Record<string, unknown>> {
  return xmlParser.parse(await (await resolveTarget(target)).ecp('query/active-app'));
}

/** query/media-player, parsed from XML: state, position, duration, error. */
export async function mediaPlayer(target: TargetParams = {}): Promise<Record<string, unknown>> {
  return xmlParser.parse(await (await resolveTarget(target)).ecp('query/media-player'));
}

export interface LaunchOptions extends TargetParams {
  appId: string;
  params?: Record<string, string>;
  /** Exit the app first (exit-app, falling back to Home) and wait about 1.5 s. */
  restart?: boolean;
}

/** Launches or deep-links a channel; resolves with the device label. */
export async function launch(options: LaunchOptions): Promise<{ appId: string; label: string }> {
  const target = await resolveTarget(options);
  if (options.restart) await exitApp(target, options.appId);
  const query = options.params ? '?' + new URLSearchParams(options.params).toString() : '';
  await target.ecp(`launch/${encodeURIComponent(options.appId)}${query}`, { method: 'POST' });
  return { appId: options.appId, label: target.label };
}

/** ECP exit-app (Home when refused), then about 1.5 s for the app to close or suspend. */
export async function exitApp(target: RokuTarget, appId: string): Promise<void> {
  await target.ecp(`exit-app/${encodeURIComponent(appId)}`, { method: 'POST' }).catch(() => target.keypress('Home'));
  await wait(1500);
}

export interface DeepLinkOptions extends TargetParams {
  /** Channel to deep-link (default "dev"). */
  appId?: string;
  contentId: string;
  mediaType: string;
  /** Extra parameters sent with contentId and mediaType. */
  params?: Record<string, string>;
  /** "launch" (ECP launch: the app starts, or resumes with Instant Resume) or "input" (ECP input: the running app gets an roInputEvent). */
  via?: 'launch' | 'input';
  /** launch only: exit the app first, as roku_launch restart does. */
  restart?: boolean;
  /** Poll query/media-player until it reports "play", for at most this many ms (0: do not check). */
  verifyPlaybackMs?: number;
}

export interface PlaybackCheck {
  reached: boolean;
  /** Player state before the deep link (a "play" there is not counted). */
  stateBefore?: string;
  /** Ms from the deep link to the first "play" state (when reached). */
  afterMs?: number;
  state: string;
  error?: boolean;
  position?: string;
  waitedMs: number;
  note?: string;
}

interface PlayerState {
  state: string;
  error: boolean;
  position?: string;
  positionMs: number;
}

async function readPlayer(target: RokuTarget): Promise<PlayerState> {
  const player = (xmlParser.parse(await target.ecp('query/media-player')) as { player?: Record<string, any> }).player ?? {};
  const position = player.position === undefined ? undefined : String(player.position);
  return { state: String(player['@_state'] ?? 'unknown'), error: player['@_error'] === 'true', position, positionMs: position ? parseInt(position, 10) || 0 : 0 };
}

/**
 * Polls the media player until the new content plays, reports an error, or timeoutMs passes.
 * What was already playing before the link does not count: "play" and "error" are trusted only
 * after the player leaves its earlier state (or its position goes back, for a new stream).
 */
async function waitForPlayback(target: RokuTarget, timeoutMs: number, since: number, before?: PlayerState): Promise<PlaybackCheck> {
  let fresh = !before || (before.state !== 'play' && !before.error);
  for (;;) {
    const now = await readPlayer(target);
    if (!fresh && before) fresh = now.state !== before.state || now.error !== before.error || now.positionMs < before.positionMs;
    const elapsed = Date.now() - since;
    const base = { stateBefore: before?.state, state: now.state, waitedMs: elapsed };
    if (fresh && now.state === 'play' && !now.error) return { ...base, reached: true, afterMs: elapsed, position: now.position };
    if (fresh && now.error) return { ...base, reached: false, error: true };
    if (elapsed >= timeoutMs) return { ...base, reached: false, ...(fresh ? {} : { note: 'The player never left the state it was in before the link (still the earlier content?).' }) };
    await wait(250);
  }
}

/** Deep-links contentId + mediaType through ECP launch or input, and optionally checks that playback starts. */
export async function deepLink(options: DeepLinkOptions): Promise<{ appId: string; via: 'launch' | 'input'; sent: string; label: string; playback?: PlaybackCheck }> {
  const target = await resolveTarget(options);
  const appId = options.appId ?? 'dev';
  const via = options.via ?? 'launch';
  const query = new URLSearchParams({ ...options.params, contentId: options.contentId, mediaType: options.mediaType }).toString();
  if (via === 'launch' && options.restart) await exitApp(target, appId);
  const sent = via === 'input' ? `input?${query}` : `launch/${encodeURIComponent(appId)}?${query}`;
  const before = options.verifyPlaybackMs ? await readPlayer(target).catch(() => undefined) : undefined;
  const since = Date.now();
  await target.ecp(sent, { method: 'POST' });
  // The link is already sent: a failed player read must not hide that.
  const playback = options.verifyPlaybackMs
    ? await waitForPlayback(target, options.verifyPlaybackMs, since, before).catch(
        (error: unknown): PlaybackCheck => ({ reached: false, state: 'unknown', waitedMs: Date.now() - since, note: `The deep link was sent, but the player could not be read: ${error instanceof Error ? error.message : String(error)}` }),
      )
    : undefined;
  return { appId, via, sent, label: target.label, playback };
}

/** Waits durationMs clamped to 0..30000 and resolves with the time actually waited. */
export async function sleep(options: { durationMs: number }): Promise<number> {
  const ms = Math.min(Math.max(options.durationMs, 0), 30_000);
  await wait(ms);
  return ms;
}
