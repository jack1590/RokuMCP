import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assignWords, listen, pickDevice, setSpeechHelper, transcribe } from '../src/sdk/speech.js';
import { FakeWorld, startLanFakes } from './helpers/fakes.js';
import { isolateRokuEnv } from './helpers/env.js';

isolateRokuEnv();

test('assignWords: each word goes to the last key pressed before its midpoint', () => {
  const words = [
    { text: 'Home', start: 0.2, end: 0.5 },
    { text: ' Settings', start: 1.2, end: 1.6 },
    { text: ' button,', start: 1.6, end: 2 },
    { text: ' Movies', start: 4.1, end: 4.5 },
  ];
  const got = assignWords(words, [
    { key: 'Down', atMs: 1000 },
    { key: 'Right', atMs: 4000 },
    { key: 'Up', atMs: 7000 },
  ]);
  assert.equal(got.before, 'Home');
  assert.deepEqual(got.presses.map((p) => p.text), ['Settings button,', 'Movies', '']);
  // Measured on a Roku: "For" (10.74-12.0 s) was said after the Up at 11.2 s; its start lies in silence.
  const boundary = assignWords([{ text: 'button.', start: 9.96, end: 10.62 }, { text: ' For', start: 10.74, end: 12 }], [{ key: 'Down', atMs: 7634 }, { key: 'Up', atMs: 11198 }]);
  assert.deepEqual(boundary.presses.map((p) => p.text), ['button.', 'For']);
});

const INPUTS = [
  { name: 'MacBook Pro Microphone', id: 'mic' },
  { name: 'USB Digital Audio', id: 'card' },
];

test('pickDevice: a capture card by default or by name; a microphone only when the user configured it', () => {
  const code = (code: string) => (e: { code: string }) => e.code === code;
  assert.equal(pickDevice(INPUTS).id, 'card');
  assert.equal(pickDevice(INPUTS, 'usb digital audio').id, 'card');
  assert.equal(pickDevice(INPUTS, '1').id, 'card');
  assert.throws(() => pickDevice(INPUTS, 'MacBook Pro Microphone'), code('audio_device_not_allowed'));
  assert.throws(() => pickDevice(INPUTS, '0'), code('audio_device_not_allowed'));
  assert.equal(pickDevice(INPUTS, '0', 'MacBook Pro Microphone').id, 'mic');
  assert.equal(pickDevice(INPUTS, undefined, 'MacBook Pro Microphone').id, 'mic');
  assert.throws(() => pickDevice(INPUTS, 'Capture screen 0'), code('audio_device_not_found'));
  assert.throws(() => pickDevice(INPUTS, '7'), code('audio_device_not_found'));
  assert.throws(() => pickDevice([INPUTS[0]]), code('no_audio_device'));
});

const supported = process.platform === 'darwin' && Number(os.release().split('.')[0]) >= 25;

test('listen refuses a Cloud Device and an over-long recording before recording', async () => {
  const want = supported ? 'unsupported_target' : 'unsupported_platform';
  await assert.rejects(listen({ rceDevice: '400', keys: ['Down'] }), (e: { code: string }) => e.code === want);
  if (supported) {
    await assert.rejects(listen({ keys: Array(50).fill('Down'), gapMs: 30000 }), (e: { code: string }) => e.code === 'bad_args');
  }
});

/** A fake speech helper: lists inputs, records until SIGINT, checks and transcribes. */
function fakeHelper(dir: string) {
  const bin = path.join(dir, 'roku-speech');
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('fs');
const [mode, ...args] = process.argv.slice(2);
const say = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
if (mode === 'list') say({ inputs: [{ name: 'MacBook Pro Microphone', id: 'mic' }, { name: 'USB Digital Audio', id: 'card' }] });
if (mode === 'check') say({ ok: true });
if (mode === 'transcribe') say({ words: [
  { text: 'Home', start: 0.2, end: 0.4 },
  { text: ' Settings,', start: 0.75, end: 1.0 },
  { text: ' button', start: 1.4, end: 1.6 },
] });
if (mode === 'record') {
  if (process.env.FAKE_DENIED) { process.stderr.write('microphone access is denied'); process.exit(3); }
  fs.writeFileSync(${JSON.stringify(path.join(dir, 'recorder.json'))}, JSON.stringify({ pid: process.pid, args }));
  fs.writeFileSync(args[1], 'RIFF');
  say({ started: 0.01 });
  const end = () => { say({ peakDb: process.env.FAKE_PEAK === 'null' ? null : Number(process.env.FAKE_PEAK || -12) }); process.exit(0); };
  process.on('SIGINT', end);
  setTimeout(end, Number(args[2]) * 1000);
  if (process.env.FAKE_DIE) setTimeout(() => { process.stderr.write('recording stopped (AVCaptureDeviceWasDisconnectedNotification)'); process.exit(1); }, 400);
}
`
  );
  fs.chmodSync(bin, 0o755);
  return { bin, recorder: () => JSON.parse(fs.readFileSync(path.join(dir, 'recorder.json'), 'utf8')) as { pid: number; args: string[] } };
}

test('listen with a fake helper and ECP: keys, timing, file, progress, busy, cancel, early stop, silence, permission', { skip: !supported && 'macOS 26+ only' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listen-fakes-'));
  const tools = fakeHelper(dir);
  const world = new FakeWorld();
  const lan = await startLanFakes(world);
  setSpeechHelper(tools.bin);
  const leftovers = () => fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('roku-listen-'));
  const before = leftovers();
  const base = { host: '127.0.0.1', gapMs: 400, tailMs: 300 };
  try {
    await t.test('presses the keys, splits the speech by key and keeps the file', async () => {
      const progress: string[] = [];
      const file = path.join(dir, 'kept.wav');
      const got = await listen({ ...base, keys: ['Down', 'WAIT', 'Right'], file, onProgress: (n, total, m) => progress.push(`${n}/${total} ${m}`) });
      assert.equal(got.audioDevice, 'USB Digital Audio');
      assert.equal(tools.recorder().args[0], 'card', 'records the card by id');
      assert.deepEqual(got.presses.map((p) => [p.key, p.text]), [['Down', 'Settings,'], ['Right', 'button']]);
      assert.equal(got.beforeFirstKey, 'Home');
      assert.equal(got.transcript, 'Home Settings, button');
      assert.equal(got.maxVolumeDb, -12);
      assert.equal(got.hint, undefined);
      assert.ok(fs.existsSync(file));
      assert.ok(world.calls.some((e) => e.includes('keypress/Down')) && world.calls.some((e) => e.includes('keypress/Right')));
      assert.ok(got.presses.every((p) => Number.isInteger(p.atMs)));
      assert.equal(progress.at(-1), '5/5 Done');
    });

    await t.test('one call at a time', async () => {
      const first = listen({ ...base, tailMs: 600 });
      await assert.rejects(listen(base), (e: { code: string }) => e.code === 'busy');
      await first;
    });

    await t.test('cancelling stops the recorder', async () => {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 700);
      await assert.rejects(listen({ ...base, keys: ['Down'], gapMs: 5000, signal: ac.signal }), (e: { code: string }) => e.code === 'cancelled');
      assert.throws(() => process.kill(tools.recorder().pid, 0), 'the recorder is gone');
    });

    await t.test('a recorder that dies mid-sequence fails the call', async () => {
      process.env.FAKE_DIE = '1';
      try {
        await assert.rejects(listen({ ...base, keys: ['Down', 'Down'] }), (e: { code: string; message: string }) => e.code === 'record_failed' && /stopped early on "USB Digital Audio": recording stopped/.test(e.message));
      } finally {
        delete process.env.FAKE_DIE;
      }
    });

    await t.test('a silent recording gets the hint, permission included', async () => {
      process.env.FAKE_PEAK = 'null';
      try {
        const got = await listen(base);
        assert.match(got.hint ?? '', /silent.*Audio Guide.*capture card.*Microphone permission/s);
      } finally {
        delete process.env.FAKE_PEAK;
      }
    });

    await t.test('no microphone permission is reported as such', async () => {
      process.env.FAKE_DENIED = '1';
      try {
        await assert.rejects(listen(base), (e: { code: string }) => e.code === 'microphone_denied');
      } finally {
        delete process.env.FAKE_DENIED;
      }
    });

    assert.deepEqual(leftovers(), before, 'temp folders removed');
  } finally {
    setSpeechHelper(undefined);
    await lan.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const hasSwift = supported && (() => {
  try {
    execFileSync('swiftc', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

test('transcribe: a spoken phrase comes back as timed words', { skip: !hasSwift && 'needs macOS 26+ and the Xcode command line tools', timeout: 600_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-test-'));
  try {
    const wav = path.join(dir, 'phrase.wav');
    execFileSync('say', ['-o', wav, '--data-format=LEI16@22050', 'Settings menu, button, three of eight'], { timeout: 30_000 });
    let words;
    try {
      ({ words } = await transcribe(wav, 'en-US'));
    } catch (error) {
      // CI Macs (and Macs without the speech model) have no on-device transcription.
      if (/not available on this Mac/.test(String((error as Error).message))) return t.skip((error as Error).message);
      throw error;
    }
    const text = words.map((w) => w.text).join('').toLowerCase();
    for (const w of ['settings', 'menu', 'button']) assert.match(text, new RegExp(`\\b${w}\\b`));
    assert.ok(words.every((w, i) => w.end >= w.start && (i === 0 || w.start >= words[i - 1].start)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
