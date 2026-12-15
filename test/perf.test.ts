import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appState, perfQuery, redactValue, registry, rrmCapture } from '../src/sdk/perf.js';
import { deepLink } from '../src/sdk/device.js';
import { certCheck, staticChecks, stripBrsComment } from '../src/sdk/cert.js';
import { cloudStart, cloudStatus } from '../src/sdk/rce.js';
import { setRceClientFactory } from '../src/rce.js';
import { heartbeat } from '../src/tools/result.js';
import { FakeWorld, rtaFailures, startLanFakes, stubRce } from './helpers/fakes.js';
import { isolateRokuEnv } from './helpers/env.js';

isolateRokuEnv();
const host = '127.0.0.1';

// One set of fakes for the file: axios keeps ECP sockets alive, and a new server on the same
// port would get requests on the old server's dead sockets.
const world = new FakeWorld();
let lan: Awaited<ReturnType<typeof startLanFakes>>;
test.before(async () => {
  lan = await startLanFakes(world);
});
test.after(() => lan.close());

async function withLan(fn: (world: FakeWorld) => Promise<void>) {
  Object.assign(world, { calls: [], ecpBody: {}, ecpStatus: {} });
  await fn(world);
}

test('perfQuery reads Roku OS 16 shapes: nested texture memory instances and object lists', () =>
  withLan(async (world) => {
    world.ecpBody['query/r2d2-bitmaps'] = `<r2d2-bitmaps><channel-id>dev</channel-id><graphics-instances>
      <rographics><sytem-memory><used>0</used></sytem-memory><texture-memory><used>0</used><max>120</max></texture-memory></rographics>
      <rographics><texture-memory><used>90</used><max>120</max></texture-memory>
        <bitmap><size>10</size><name>a.png</name></bitmap><bitmap><size>80</size><name>b.png</name></bitmap></rographics>
      </graphics-instances><status>OK</status></r2d2-bitmaps>`;
    const tex = (await perfQuery({ host, kind: 'texture-memory', top: 1 })) as any;
    assert.equal(tex.instances.length, 2);
    assert.equal(tex.instances[1].bitmapBytes, 90);
    assert.deepEqual(tex.largest.map((b: any) => b.name), ['b.png']);

    world.ecpBody['query/app-object-counts/dev'] = `<app-object-counts><channel-id>dev</channel-id><objects><objects-count>7</objects-count>
      <objects><object><type>roArray</type><count>2</count><num-bytes-physical>40</num-bytes-physical></object><object><type>roString</type><count>5</count></object></objects>
      </objects><status>OK</status></app-object-counts>`;
    const counts = (await perfQuery({ host, kind: 'object-counts' })) as any;
    assert.equal(counts.totalObjects, 7);
    assert.deepEqual(counts.objects.map((o: any) => [o.type, o.count]), [['roString', 5], ['roArray', 2]]);

    // The pre-16 shape (one <rographics>, a flat <objects>) still parses.
    world.ecpBody['query/r2d2-bitmaps'] = '<r2d2-bitmaps><rographics><texture-memory><used>5</used></texture-memory><bitmap><size>5</size><name>c</name></bitmap></rographics><status>OK</status></r2d2-bitmaps>';
    assert.equal(((await perfQuery({ host, kind: 'texture-memory' })) as any).instances[0].bitmapCount, 1);
  }));

test('perfQuery tracking: beacons become a timeline; rendezvous uses the paths Roku OS 16 answers', () =>
  withLan(async (world) => {
    world.ecpBody['fwbeacons/track/dev'] = '<fwbeacons><tracking-enabled>true</tracking-enabled><status>OK</status></fwbeacons>';
    world.ecpBody['query/fwbeacons'] = `<fwbeacons><tracking-enabled>true</tracking-enabled><plugin-id>dev</plugin-id><count>2</count>
      <app-splash-complete><timestamp>1500</timestamp></app-splash-complete><app-compile-initiate><timestamp>1000</timestamp></app-compile-initiate>
      <timestamp>9999</timestamp><status>OK</status></fwbeacons>`;
    await perfQuery({ host, kind: 'beacons', action: 'start', appId: 'dev' });
    const read = (await perfQuery({ host, kind: 'beacons' })) as any;
    assert.deepEqual(read.timeline.map((e: any) => [e.event, e.sinceFirstMs]), [['app-compile-initiate', 0], ['app-splash-complete', 500]]);

    world.ecpBody['sgrendezvous/track'] = '<sgrendezvous><tracking-enabled>true</tracking-enabled><status>OK</status></sgrendezvous>';
    world.ecpBody['sgrendezvous/untrack'] = '<sgrendezvous><tracking-enabled>false</tracking-enabled><status>OK</status></sgrendezvous>';
    world.ecpBody['query/sgrendezvous'] = '<sgrendezvous><data><count>1</count><item><id>1</id><file>pkg:/a.brs</file></item></data><status>OK</status></sgrendezvous>';
    await perfQuery({ host, kind: 'rendezvous', action: 'start' });
    const rv = (await perfQuery({ host, kind: 'rendezvous' })) as any;
    assert.equal(rv.events.length, 1);
    assert.equal(rv.item, undefined);
    await perfQuery({ host, kind: 'rendezvous', action: 'stop' });
    assert.ok(world.calls.includes('ecp POST sgrendezvous/track'));
    assert.ok(world.calls.includes('ecp POST sgrendezvous/untrack'));
  }));

test('a device failure status becomes an ecp_failed error naming the reason', () =>
  withLan(async (world) => {
    world.ecpBody['query/app-state/nope'] = '<app-state><status>FAILED</status><error>Channel not found: nope</error></app-state>';
    await assert.rejects(appState({ host, appId: 'nope' }), (e: any) => e.code === 'ecp_failed' && /Channel not found: nope/.test(e.message));
    world.ecpBody['query/app-state/dev'] = '<app-state><app-id>dev</app-id><state>background</state><status>OK</status></app-state>';
    assert.equal((await appState({ host })).state, 'background');
  }));

const REGISTRY = `<plugin-registry><registry><space-available>9168</space-available><sections>
  <section><name>UserInfo</name><items><item><key>UserId</key><value>12345678901234567890</value></item>
    <item><key>accessToken</key><value>abc</value></item><item><key>note</key><value>Bearer xyz.123 and eyJa.eyJb.c</value></item></items></section>
  <section><name>FoxAuth</name><items><item><key>blob</key><value>secret</value></item></items></section>
</sections></registry><status>OK</status></plugin-registry>`;

test('registry read: sizes by default, redacted values on request, long ids kept as text', () =>
  withLan(async (world) => {
    world.ecpBody['query/registry/dev'] = REGISTRY;
    const sizes = await registry({ host });
    assert.equal(sizes.spaceAvailable, 9168);
    assert.deepEqual((sizes as any).sections.UserInfo.accessToken, { bytes: 3 });
    const shown = (await registry({ host, showValues: true })) as any;
    assert.equal(shown.sections.UserInfo.UserId, '12345678901234567890');
    assert.equal(shown.sections.UserInfo.accessToken, '<redacted 3 bytes>');
    assert.equal(shown.sections.UserInfo.note, 'Bearer <redacted> and <jwt>');
    assert.equal(shown.sections.FoxAuth.blob, '<redacted 6 bytes>');
  }));

test('registry read falls back to RTA when ECP refuses; write and clear go through RTA', () =>
  withLan(async (world) => {
    world.ecpStatus['query/registry/dev'] = 403;
    const viaRta = (await registry({ host, showValues: true })) as any;
    assert.equal(viaRta.source, 'rta');
    assert.equal(viaRta.sections.Auth.token, '<redacted 40 bytes>');
    assert.equal(viaRta.sections.Prefs.lang, 'es');
    rtaFailures.add('readRegistry');
    try {
      await assert.rejects(registry({ host }), (e: any) => /403/.test(e.message) && /RTA fallback failed too: .*readRegistry failed/.test(e.message));
    } finally {
      rtaFailures.delete('readRegistry');
    }

    const written = (await registry({ host, action: 'write', values: { Prefs: { lang: 'en', old: null } } })) as any;
    assert.equal(written.done, true);
    assert.match(written.after, /refused/);
    assert.ok(world.calls.some((c) => c === 'rta lan writeRegistry {"values":{"Prefs":{"lang":"en","old":null}}}'));

    await registry({ host, action: 'clear', sections: ['Prefs'] });
    assert.ok(world.calls.some((c) => c.startsWith('rta lan deleteRegistrySections {"sections":["Prefs"],"allowEntireRegistryDelete":false}')));
    await assert.rejects(registry({ host, action: 'clear' }), (e: any) => e.code === 'bad_args');
    await assert.rejects(registry({ host, action: 'write', appId: '12345', values: { a: { b: 'c' } } }), (e: any) => e.code === 'bad_args');
  }));

test('deepLink sends launch or input with encoded params and waits for playback', () =>
  withLan(async (world) => {
    world.ecpBody['query/media-player'] = '<player error="false" state="stop"/>';
    setTimeout(() => (world.ecpBody['query/media-player'] = '<player error="false" state="play"><position>1200 ms</position></player>'), 300);
    const r = await deepLink({ host, contentId: 'a b&c', mediaType: 'movie', verifyPlaybackMs: 3000 });
    assert.equal(r.sent, 'launch/dev?contentId=a+b%26c&mediaType=movie');
    assert.equal(r.playback?.reached, true);
    assert.equal(r.playback?.stateBefore, 'stop');
    assert.ok(r.playback!.afterMs! >= 200);
    assert.ok(world.calls.includes('ecp POST launch/dev?contentId=a+b%26c&mediaType=movie'));

    const i = await deepLink({ host, contentId: '42', mediaType: 'episode', via: 'input', params: { extra: '1' } });
    assert.equal(i.sent, 'input?extra=1&contentId=42&mediaType=episode');
    assert.equal(i.playback, undefined);

    world.ecpBody['query/media-player'] = '<player error="false" state="buffer"/>';
    setTimeout(() => (world.ecpBody['query/media-player'] = '<player error="true" state="stop"/>'), 300);
    const failed = await deepLink({ host, contentId: '1', mediaType: 'movie', verifyPlaybackMs: 3000 });
    assert.deepEqual([failed.playback?.reached, failed.playback?.error], [false, true]);

    // Already playing before the link and never changing: the earlier video does not count.
    world.ecpBody['query/media-player'] = '<player error="false" state="play"><position>90000 ms</position></player>';
    const stale = await deepLink({ host, contentId: '2', mediaType: 'movie', via: 'input', verifyPlaybackMs: 600 });
    assert.equal(stale.playback?.reached, false);
    assert.match(stale.playback!.note!, /earlier content/);
    // A new stream from the start (position went back) counts even without a non-play state.
    setTimeout(() => (world.ecpBody['query/media-player'] = '<player error="false" state="play"><position>500 ms</position></player>'), 300);
    const restarted = await deepLink({ host, contentId: '3', mediaType: 'movie', via: 'input', verifyPlaybackMs: 3000 });
    assert.equal(restarted.playback?.reached, true);
    // The player cannot be read after the link went out: report the send, not an error.
    world.ecpStatus['query/media-player'] = 500;
    const unread = await deepLink({ host, contentId: '4', mediaType: 'movie', via: 'input', verifyPlaybackMs: 600 });
    assert.equal(unread.sent, 'input?contentId=4&mediaType=movie');
    assert.equal(unread.playback?.reached, false);
    assert.match(unread.playback!.note!, /was sent, but the player could not be read/);
  }));

test('certCheck launch: a failed beacon start says the app was exited and does not relaunch it', () =>
  withLan(async (world) => {
    world.ecpStatus['fwbeacons/track/dev'] = 500;
    await assert.rejects(certCheck({ host, rootDir: appDir(GOOD_MANIFEST), staticAnalysis: false, launch: true }), (e: any) => e.code === 'ecp_failed' && /dev was exited/.test(e.message));
    assert.ok(world.calls.includes('ecp POST exit-app/dev'));
    assert.ok(!world.calls.some((c) => c.startsWith('ecp POST launch/')));
  }));

test('heartbeat sends progress only when the client asked for it, and stops', async () => {
  const sent: any[] = [];
  const extra = { _meta: { progressToken: 't1' }, sendNotification: async (n: any) => void sent.push(n) };
  const stop = heartbeat(extra, 'Working', 60, 20);
  await new Promise((r) => setTimeout(r, 70));
  stop();
  const count = sent.length;
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(count >= 2 && sent.length === count);
  assert.equal(sent[0].params.progressToken, 't1');
  assert.equal(sent[0].params.total, 60);
  heartbeat({ sendNotification: async () => assert.fail('no token, no progress') }, 'x', undefined, 5)();
});

test('redactValue: secret fields inside JSON and query strings are removed', () => {
  const json = redactValue('{"user":"ana","access_token":"a1b2c3","nested":{"refreshToken":"zz","url":"https://x/y?token=abc&lang=es"}}');
  assert.deepEqual(JSON.parse(json), { user: 'ana', access_token: '<redacted 6 bytes>', nested: { refreshToken: '<redacted 2 bytes>', url: 'https://x/y?token=<redacted>&lang=es' } });
  assert.equal(redactValue('https://cdn/x.m3u8?hdnts=1&auth_token=s3cr3t;session=q'), 'https://cdn/x.m3u8?hdnts=1&auth_token=<redacted>;session=<redacted>');
  assert.equal(redactValue('{"apiKey": "k\\"1", "id": 5'), '{"apiKey": "<redacted>", "id": 5');
  assert.deepEqual(JSON.parse(redactValue('{"x-fox-content-entitlement":"abc","x-api-key":"k"}')), { 'x-fox-content-entitlement': '<redacted 3 bytes>', 'x-api-key': '<redacted 1 bytes>' });
  assert.equal(redactValue('https://x/api?key=AIza123&x-api-key=k2&lang=es'), 'https://x/api?key=<redacted>&x-api-key=<redacted>&lang=es');
  assert.equal(redactValue('{"privateKey": "pk", "id": 1'), '{"privateKey": "<redacted>", "id": 1');
  assert.equal(redactValue('x'.repeat(20_000)), '<redacted 20000 bytes>');
  const t = Date.now();
  redactValue(' ' + 'token'.repeat(3000));
  assert.ok(Date.now() - t < 500, 'linear time on long device values');
  assert.equal(redactValue('plain value'), 'plain value');
});

function appDir(manifest: string, files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cert-'));
  fs.writeFileSync(path.join(dir, 'manifest'), manifest);
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

const GOOD_MANIFEST = 'title=App\nmajor_version=1\nminor_version=0\nbuild_version=1\nmm_icon_focus_hd=pkg:/images/icon.png\nsplash_screen_hd=pkg:/images/splash.png\nrsg_version=1.3\nsdk_instant_resume=1\nsupports_input_launch=1\n';

test('stripBrsComment keeps strings and drops trailing comments', () => {
  assert.equal(stripBrsComment('x = 1 \' roAppMemoryMonitor'), 'x = 1 ');
  assert.equal(stripBrsComment('s = "it\'s" + y \' note'), 's = "it\'s" + y ');
  assert.equal(stripBrsComment('  REM roAppMemoryMonitor'), '');
  assert.equal(stripBrsComment('m = CreateObject("roAppMemoryMonitor")'), 'm = CreateObject("roAppMemoryMonitor")');
});

test('staticChecks: a compliant app passes; dates decide warn versus fail', () => {
  const good = appDir(GOOD_MANIFEST, {
    'images/icon.png': 'x',
    'images/splash.png': 'x',
    'source/main.brs': 'sub main()\n  m.mm = CreateObject("roAppMemoryMonitor")\n  scene.signalBeacon("AppLaunchComplete")\nend sub\n',
  });
  const findings = staticChecks(good, new Date('2026-12-15'));
  assert.deepEqual(findings.filter((f) => f.status !== 'pass'), []);

  const bad = appDir('title=App\nmajor_version=0\nminor_version=0\nbuild_version=0\nmm_icon_focus_hd=pkg:/images/missing.png\nsplash_screen_hd=pkg:/../manifest\nrsg_version=1.2\n', {
    // A commented-out call does not count as using the Memory Monitor.
    'source/main.brs': "' CreateObject(\"roAppMemoryMonitor\")\nsub main()\n  a.InitClientCertificates()\n  x = 1 ' signalBeacon(\"AppLaunchComplete\")\nend sub\n",
    'components/Scene.xml': '<component name="S"><!-- roAppMemoryMonitor\n --></component>',
  });
  const byId = (now: string) => Object.fromEntries(staticChecks(bad, new Date(now)).map((f) => [f.id, f.status]));
  const before = byId('2026-09-30');
  assert.equal(before['manifest.rsg_version'], 'warn');
  assert.equal(before['source.memory_monitor'], 'warn');
  assert.equal(before['manifest.version'], 'fail');
  assert.equal(before['manifest.mm_icon_focus_hd.file'], 'fail');
  assert.equal(before['manifest.splash_screen_hd.file'], 'fail', 'pkg:/../ cannot reach outside the app folder');
  assert.equal(before['source.app_launch_complete'], 'warn');
  const after = byId('2026-12-15');
  assert.equal(after['manifest.rsg_version'], 'fail');
  assert.equal(after['source.memory_monitor'], 'fail');
  assert.equal(after['source.init_client_certificates'], 'warn');
  assert.equal(byId('2027-04-02')['source.init_client_certificates'], 'fail');
});

test('certCheck runs sca-cmd from ROKU_SCA_CMD and reports a missing one', async () => {
  const dir = appDir(GOOD_MANIFEST);
  const missing = await certCheck({ rootDir: dir });
  assert.equal(missing.staticAnalysis?.ran, false);
  assert.match(missing.staticAnalysis!.output, /ROKU_SCA_CMD/);

  // On Windows this is a .bat, which runs through cmd.exe (the Windows-only branch of runScaCmd).
  const win = process.platform === 'win32';
  const bin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sca-')), win ? 'sca-cmd.bat' : 'sca-cmd');
  fs.writeFileSync(
    bin,
    win ? '@echo ERROR manifest: checked %~1 at %3\r\n@exit /b 2\r\n' : '#!/bin/sh\necho "ERROR manifest: checked $1 at $3"\nexit 2\n',
    { mode: 0o755 }
  );
  process.env.ROKU_SCA_CMD = bin;
  try {
    const ran = await certCheck({ rootDir: dir, severity: 'error' });
    assert.equal(ran.staticAnalysis?.exitCode, 2);
    assert.equal(ran.staticAnalysis?.output, `ERROR manifest: checked ${path.resolve(dir)} at error`);
    assert.equal((await certCheck({ rootDir: dir, staticAnalysis: false })).staticAnalysis, undefined);
  } finally {
    delete process.env.ROKU_SCA_CMD;
  }
  await assert.rejects(certCheck({ rootDir: path.join(dir, 'nope') }), (e: any) => e.code === 'bad_args');
});

test('Cloud Device status lists firmware; start passes firmwareVersionId', async () => {
  const rceWorld = new FakeWorld();
  rceWorld.trackRuns = true;
  setRceClientFactory(() => stubRce(rceWorld));
  const status = await cloudStatus({ rceDevice: '401' });
  assert.deepEqual(status.firmwareVersions?.map((f) => f.id), ['fw-15-1', 'fw-15-2-beta']);
  assert.ok(rceWorld.calls.includes('rce firmware tv'));
  await cloudStart({ rceDevice: '401', firmwareVersionId: 'fw-15-2-beta', maxRuntimeMinutes: 5 });
  assert.ok(rceWorld.calls.some((c) => c.startsWith('rce start 401') && c.includes('"firmwareVersionId":"fw-15-2-beta"')));
});

test('rrmCapture refuses a Cloud Device before starting Resource Monitor', async () => {
  await assert.rejects(rrmCapture({ rceDevice: '455', seconds: 10 }), (e: any) => e.code === 'unsupported_target' && /LAN device IP/.test(e.message));
});
