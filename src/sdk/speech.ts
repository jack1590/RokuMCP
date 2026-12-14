/**
 * Hear what the Roku's Audio Guide (screen reader) says: record the device's HDMI audio through a
 * capture card while pressing keys, then transcribe it on the Mac with SpeechAnalyzer (macOS 26+).
 * Idea from markwpearce/roku-speech-capture (MIT); keys go through our own ECP, so rokubot is not needed.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { rceUnsupported, resolveTarget, type TargetParams } from '../roku-config.js';
import { RokuError } from './errors.js';

const run = promisify(execFile);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Longest recording one call may plan (pre-roll + keys x gap + tail). */
export const MAX_LISTEN_MS = 300_000;

export interface ListenOptions extends TargetParams {
  /** ECP key names pressed in order; "wait" presses nothing for one gap. */
  keys?: string[];
  gapMs?: number;
  tailMs?: number;
  /** A capture card's name or index. Any other input (a microphone) only through ROKU_AUDIO_DEVICE. */
  audioDevice?: string;
  locale?: string;
  /** Keep the normalized recording (.wav) here. */
  file?: string;
  signal?: AbortSignal;
  /** Called at each step: progress of total, and what is happening. */
  onProgress?: (progress: number, total: number, message: string) => void;
}

export interface Word {
  text: string;
  start: number;
  end: number;
}

export interface Press {
  key: string;
  atMs: number;
  text: string;
}

/**
 * Speech grouped by the key press it followed; words before the first press are returned apart.
 * A word goes by its midpoint: SpeechAnalyzer stretches the start of the first word after a pause
 * back into the silence (on a Roku, "For" started 1.2 s before it was said, before the key press).
 */
export function assignWords(words: Word[], presses: Array<{ key: string; atMs: number }>): { before: string; presses: Press[] } {
  const out = presses.map((p) => ({ ...p, text: '' }));
  let before = '';
  for (const w of words) {
    const at = ((w.start + w.end) / 2) * 1000;
    let i = -1;
    while (i + 1 < out.length && out[i + 1].atMs <= at) i++;
    if (i < 0) before += w.text;
    else out[i].text += w.text;
  }
  for (const p of out) p.text = p.text.trim();
  return { before: before.trim(), presses: out };
}

/** Capture cards by the names they report; never a microphone unless the user configures one. */
const CAPTURE_CARD = /hdmi|capture|digital audio|cam link|elgato/i;

export interface AudioInput {
  name: string;
  id: string;
}

async function audioInputs(): Promise<AudioInput[]> {
  const bin = await helper();
  try {
    const { stdout } = await run(bin, ['list'], { timeout: 15_000 });
    return (JSON.parse(stdout) as { inputs: AudioInput[] }).inputs;
  } catch (e) {
    throw helperError('audio_inputs_failed', 'Could not list the audio inputs', e);
  }
}

/**
 * The input to record, by name or index in the list.
 * requested (a tool or script argument) must be a capture card or the configured input: a microphone
 * records the room, so only the user picks one, with ROKU_AUDIO_DEVICE (configured).
 */
export function pickDevice(inputs: AudioInput[], requested?: string, configured?: string): AudioInput {
  const devices = inputs.map((d) => d.name);
  const list = devices.map((d, i) => `[${i}] ${d}`).join(', ') || 'none';
  const find = (named: string) => {
    const index = /^\d+$/.test(named) ? Number(named) : devices.findIndex((d) => d.toLowerCase() === named.toLowerCase());
    if (index < 0 || index >= devices.length) throw new RokuError('audio_device_not_found', `No audio input "${named}". Audio inputs: ${list}.`);
    return inputs[index];
  };
  if (requested) {
    const picked = find(requested);
    if (!CAPTURE_CARD.test(picked.name) && !(configured && find(configured).id === picked.id)) {
      throw new RokuError(
        'audio_device_not_allowed',
        `"${picked.name}" does not look like a capture card. A microphone also records the room, so only the user can choose one, with ROKU_AUDIO_DEVICE.`
      );
    }
    return picked;
  }
  if (configured) return find(configured);
  const card = inputs.find((d) => CAPTURE_CARD.test(d.name));
  if (card) return card;
  throw new RokuError(
    'no_audio_device',
    `No HDMI capture card found among the audio inputs (${list}). Connect one between the Roku and the TV, or set ROKU_AUDIO_DEVICE to the input to record (a microphone works, less accurately, and also hears the room).`
  );
}

function assetDir(): string {
  // here = .../dist/sdk ; assets ship to .../dist/assets/speech
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'speech');
}

let override: string | undefined;
let built: string | undefined;
let building: Promise<string> | undefined;

/** Tests only: use this helper instead of compiling one (undefined restores the default). */
export function setSpeechHelper(bin: string | undefined): void {
  override = bin;
}

/** Compiles the Swift helper (record, transcribe) once per source version into the user cache, and returns its path. */
function helper(): Promise<string> {
  if (override) return Promise.resolve(override);
  // A cache cleaner may have removed it since.
  if (built && !fs.existsSync(built)) built = building = undefined;
  building ??= buildHelper().then(
    (bin) => (built = bin),
    (e) => {
      building = undefined;
      throw e;
    }
  );
  return building;
}

async function buildHelper(): Promise<string> {
  const src = path.join(assetDir(), 'roku-speech.swift');
  const plist = path.join(assetDir(), 'Info.plist');
  const hash = createHash('sha256').update(fs.readFileSync(src)).update(fs.readFileSync(plist)).digest('hex').slice(0, 12);
  const dir = path.join(os.homedir(), 'Library', 'Caches', 'roku-mcp');
  const bin = path.join(dir, `roku-speech-${hash}`);
  if (fs.existsSync(bin)) return bin;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${bin}.${process.pid}.${Date.now()}.tmp`;
  try {
    await run('swiftc', ['-O', '-parse-as-library', src, '-o', tmp, '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist', '-Xlinker', plist], { timeout: 300_000 });
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    const stderr = String((e as { stderr?: string }).stderr ?? '');
    // /usr/bin/swiftc always exists: without the command line tools it is xcrun failing.
    const noTools = (e as NodeJS.ErrnoException).code === 'ENOENT' || /xcrun: error|active developer path|xcode-select/i.test(stderr);
    throw new RokuError(
      'speech_helper_build_failed',
      noTools
        ? 'The Xcode command line tools are missing: install them (xcode-select --install).'
        : `Could not build the speech helper (needs macOS 26+ and its SDK in the command line tools): ${(stderr || String(e)).trim().slice(0, 500)}`
    );
  }
  fs.renameSync(tmp, bin);
  for (const old of fs.readdirSync(dir)) {
    if (/^(transcribe|roku-speech)-[0-9a-f]{12}$/.test(old) && old !== path.basename(bin)) fs.rmSync(path.join(dir, old), { force: true });
  }
  return bin;
}

function helperError(code: string, prefix: string, e: unknown, signal?: AbortSignal): RokuError {
  if ((e as { code?: unknown }).code === 3) return MIC_DENIED();
  if (signal?.aborted) return new RokuError('cancelled', 'Cancelled');
  return new RokuError(code, `${prefix}: ${String((e as { stderr?: string }).stderr || e).trim().slice(0, 500)}`);
}

/**
 * Checks before any key is pressed that the transcriber runs on this Mac and supports the locale,
 * and downloads Apple's speech model for it if needed (the first time per locale).
 */
async function preflight(locale: string, signal?: AbortSignal): Promise<void> {
  const bin = await helper();
  try {
    await run(bin, ['check', locale], { timeout: 600_000, signal });
  } catch (e) {
    throw helperError('transcriber_unavailable', 'On-device transcription is not ready', e, signal);
  }
}

export async function transcribe(file: string, locale: string, signal?: AbortSignal): Promise<{ words: Word[]; warning?: string }> {
  const bin = await helper();
  try {
    const { stdout } = await run(bin, ['transcribe', file, locale], { timeout: 600_000, maxBuffer: 16 * 1024 * 1024, signal });
    return JSON.parse(stdout) as { words: Word[]; warning?: string };
  } catch (e) {
    throw helperError('transcribe_failed', 'Transcription failed', e, signal);
  }
}

/** Recorders still running and their temp folders: cleaned up if the server exits mid-call. */
const recorders = new Set<ChildProcess>();
const tmpDirs = new Set<string>();
let exitHook = false;

/** A wait that a cancelled call cuts short. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new RokuError('cancelled', 'Cancelled'));
    const onAbort = () => (clearTimeout(timer), reject(new RokuError('cancelled', 'Cancelled')));
    const timer = setTimeout(() => (signal?.removeEventListener('abort', onAbort), resolve()), ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const MIC_DENIED = () =>
  new RokuError(
    'microphone_denied',
    'macOS denied audio input access: allow the app running roku-mcp (terminal, editor or MCP client) in System Settings > Privacy & Security > Microphone. macOS asks it for capture cards too.'
  );

/**
 * Starts the helper recording the input and resolves once audio arrives, with the time the
 * recording started. maxSeconds caps the recording in the helper itself, as a backstop if stop()
 * is never reached. stop() resolves with the peak level (dBFS) before normalization.
 */
async function record(device: AudioInput, file: string, maxSeconds: number) {
  if (!exitHook) {
    exitHook = true;
    process.on('exit', () => {
      recorders.forEach((p) => p.kill('SIGKILL'));
      tmpDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
    });
  }
  const proc = spawn(await helper(), ['record', device.id, file, String(maxSeconds)], { stdio: ['ignore', 'pipe', 'pipe'] });
  recorders.add(proc);
  let stderr = '';
  let stdout = '';
  proc.stderr.on('data', (d) => (stderr += d));
  let exitCode: number | null = null;
  let exited = false;
  let stopping = false;
  const exit = new Promise<void>((resolve) => proc.on('close', (code) => ((exitCode = code), (exited = true), recorders.delete(proc), resolve())));
  const failure = (what: string) =>
    exitCode === 3 ? MIC_DENIED() : new RokuError('record_failed', `${what} "${device.name}"${stderr ? `: ${stderr.trim().slice(0, 300)}` : ''}.`);
  const started = new Promise<number>((resolve, reject) => {
    proc.stdout.on('data', (d) => {
      stdout += d;
      const first = /\{"started":([\d.e-]+)\}/.exec(stdout);
      if (first) resolve(Number(first[1]));
    });
    proc.on('error', reject);
    void exit.then(() => reject(failure('Could not record from')));
  });
  // Rejects after the race below is settled too (the recorder exits when stopped): not unhandled.
  started.catch(() => undefined);
  const stop = async (): Promise<number | null> => {
    stopping = true;
    if (!exited) {
      proc.kill('SIGINT');
      // The helper normalizes the file before exiting.
      await Promise.race([exit, wait(30_000)]);
      if (!exited) proc.kill('SIGKILL');
    }
    const peak = /\{"peakDb":(-?[\d.]+|null)\}/.exec(stdout)?.[1];
    if (peak === undefined) throw failure('The recording failed on');
    return peak === 'null' ? null : Number(peak);
  };
  /** Throws if the recording ended on its own (input unplugged, device error, time cap). */
  const check = () => {
    if (exited && !stopping) throw failure('The recording stopped early on');
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    const buffered = await Promise.race([
      started,
      new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new RokuError('record_failed', `No audio from "${device.name}" within 5 s.`)), 5000))),
    ]);
    // Date the start back by the audio already in the first buffer.
    return { start: Date.now() - buffered * 1000, stop, check };
  } catch (e) {
    await stop().catch(() => undefined);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

let busy = false;

/**
 * Presses keys while recording the device's audio, then returns what was said after each key.
 * macOS 26+ only (the Xcode command line tools installed), LAN devices only. One call at a time.
 */
export async function listen(options: ListenOptions) {
  if (process.platform !== 'darwin' || Number(os.release().split('.')[0]) < 25) {
    throw new RokuError('unsupported_platform', 'roku_listen needs macOS 26+ (on-device SpeechAnalyzer).');
  }
  const unsupported = rceUnsupported(options, 'roku_listen', 'It records the HDMI audio of a device next to this Mac.');
  if (unsupported) throw new RokuError('unsupported_target', unsupported);
  const keys = options.keys ?? [];
  const plannedMs = 500 + keys.length * (options.gapMs ?? 3000) + (options.tailMs ?? 4000);
  if (plannedMs > MAX_LISTEN_MS) {
    throw new RokuError('bad_args', `That would record ${Math.round(plannedMs / 1000)} s; the limit is ${MAX_LISTEN_MS / 1000} s. Use fewer keys or a shorter gapMs/tailMs, or split the sequence.`);
  }
  if (busy) throw new RokuError('busy', 'Another roku_listen call is recording; wait for it to finish.');
  busy = true;
  try {
    return await listenOnce(options, keys, plannedMs);
  } finally {
    busy = false;
  }
}

async function listenOnce(options: ListenOptions, keys: string[], plannedMs: number) {
  const { signal } = options;
  const gapMs = options.gapMs ?? 3000;
  const tailMs = options.tailMs ?? 4000;
  const locale = options.locale ?? 'en-US';
  const isWait = (k: string) => k.toLowerCase() === 'wait';
  const total = keys.length + 2;
  const progress = (n: number, message: string) => options.onProgress?.(n, total, message);

  progress(0, 'Checking the audio input and the transcriber');
  const target = keys.some((k) => !isWait(k)) ? await resolveTarget(options) : undefined;
  const [inputs] = await Promise.all([audioInputs(), preflight(locale, signal)]);
  const device = pickDevice(inputs, options.audioDevice, process.env.ROKU_AUDIO_DEVICE);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roku-listen-'));
  tmpDirs.add(tmp);
  try {
    const wav = path.join(tmp, 'listen.wav');
    // Record at the card's native format: downmixing to 16 kHz mono while capturing lost the speech.
    const rec = await record(device, wav, Math.ceil(plannedMs / 1000) + 30);
    const presses: Array<{ key: string; atMs: number }> = [];
    let maxVolumeDb: number | null = null;
    let finished = false;
    try {
      await pause(500, signal);
      for (const [i, key] of keys.entries()) {
        rec.check();
        progress(i, `Key ${i + 1} of ${keys.length}: ${key}`);
        if (!isWait(key)) {
          presses.push({ key, atMs: Date.now() - rec.start });
          await target!.keypress(key);
        }
        await pause(gapMs, signal);
      }
      progress(keys.length, 'Recording the tail');
      await pause(tailMs, signal);
      rec.check();
      finished = true;
    } finally {
      const stopped = rec.stop();
      // A cancelled or failed sequence keeps its own error; the stop only has to finish.
      if (finished) maxVolumeDb = await stopped;
      else await stopped.catch(() => undefined);
    }
    const durationMs = Date.now() - rec.start;
    progress(keys.length + 1, 'Transcribing');
    // Kept before transcribing, so a failed transcription still leaves the audio to check.
    if (options.file) {
      fs.mkdirSync(path.dirname(path.resolve(options.file)), { recursive: true });
      fs.copyFileSync(wav, options.file);
    }
    const { words, warning } = await transcribe(wav, locale, signal);
    const { before, presses: spoken } = assignWords(words, presses);
    const transcript = words.map((w) => w.text).join('').trim();
    let hint: string | undefined;
    if (maxVolumeDb === null || maxVolumeDb < -60) {
      const card = CAPTURE_CARD.test(device.name) ? ' that the capture card sits between the Roku and the TV,' : '';
      hint = `The recording from "${device.name}" is silent. Check that Audio Guide is on (Settings > Accessibility, or press * (Info) four times),${card} and that the app running roku-mcp (terminal, editor or MCP client) has Microphone permission in System Settings > Privacy & Security > Microphone (macOS asks it for capture cards too).`;
    } else if (!transcript) {
      hint = 'Sound but no speech recognized: raise gapMs/tailMs, keep the recording with file, or check the locale.';
    }
    progress(total, 'Done');
    return {
      audioDevice: device.name,
      durationMs: Math.round(durationMs),
      maxVolumeDb,
      transcript,
      presses: spoken.map((p) => ({ ...p, atMs: Math.round(p.atMs) })),
      ...(before && { beforeFirstKey: before }),
      ...(options.file && { file: path.resolve(options.file) }),
      ...(hint && { hint }),
      ...(warning && { warning }),
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    tmpDirs.delete(tmp);
  }
}
