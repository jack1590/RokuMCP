import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { setRceClientFactory, type RceClientLike } from '../src/rce.js';
import { resolveTarget } from '../src/roku-config.js';
import * as sdk from '../src/sdk/index.js';
import { RtaClient, drainRta } from '../src/sdk/rta.js';
import { injectRta } from '../src/sdk/rta-inject.js';
import { FakeWorld, stubRce } from './helpers/fakes.js';
import { isolateRokuEnv } from './helpers/env.js';

isolateRokuEnv();
const world = new FakeWorld();
setRceClientFactory(() => stubRce(world));
const RCE = { rceDevice: '400' };
const fixture = path.resolve('test', 'fixtures', 'sg-app');

test('a timed-out request keeps its socket open until the late reply, then closes', async () => {
  world.calls = [];
  world.rtaDelayMs = 300;
  try {
    const client = await RtaClient.connect(await resolveTarget(RCE), 2000);
    const started = Date.now();
    await assert.rejects(client.send('getValue', { base: 'scene', keyPath: '#title', field: 'text' }, 20), /timed out after 20ms/);
    client.close();
    await drainRta(3000);
    const waited = Date.now() - started;
    assert.ok(waited >= 250 && waited < 2500, `closed after the reply arrived (${waited} ms)`);
  } finally {
    world.rtaDelayMs = 0;
  }
  // Nothing outstanding: closes at once.
  const quick = await RtaClient.connect(await resolveTarget(RCE));
  await quick.send('getValue', { base: 'scene', keyPath: '#title', field: 'text' });
  quick.close();
  const t = Date.now();
  await drainRta(3000);
  assert.ok(Date.now() - t < 100);
});

test('node counts, focus chain, component m and responsiveness', async () => {
  world.calls = [];
  assert.deepEqual(await sdk.nodeCounts({ ...RCE, top: 2 }), { totalNodes: 8, byType: { Group: 3, Label: 2 } });

  const chain = await sdk.focusChain(RCE);
  assert.equal(chain.text, 'MainScene > Group#menu > Button#play');
  assert.equal(chain.keyPath, '#menu.#play');
  assert.ok(world.calls.some((c) => c.includes('deleteNodeReferences')), 'references are freed');

  assert.deepEqual(await sdk.componentM({ ...RCE, path: 'readyForInteraction' }), { value: 'm.readyForInteraction@scene' });
  assert.deepEqual(await sdk.componentM({ ...RCE, nodeId: 'details', path: 'firstRun' }), { value: 'm.firstRun@#details' });
  await assert.rejects(sdk.componentM({ ...RCE, nodeId: 'nofunc', path: 'x' }), (e: unknown) => e instanceof sdk.RokuError && e.code === 'no_component_operation');
  await assert.rejects(sdk.componentM({ ...RCE, path: 'bad' }), (e: unknown) => e instanceof sdk.RokuError && /bad key path/.test(e.message));

  assert.ok('periods' in (await sdk.responsiveness({ ...RCE, action: 'read' })));
  world.calls = [];
  await sdk.responsiveness({ ...RCE, action: 'start', tickDuration: 16 });
  assert.ok(world.calls.some((c) => c.includes('startResponsivenessTesting {"tickDuration":16}')));
});

test('a scene id is addressed as #id; get and set send the node path and the field separately', async () => {
  world.calls = [];
  await sdk.getValue({ ...RCE, nodeId: 'title', field: 'text' });
  await sdk.editNode({ ...RCE, nodeId: 'title', fields: { text: 'x' } });
  assert.ok(world.calls.some((c) => c.includes('getValue {"base":"scene","keyPath":"#title","field":"text"}')), world.calls.join('\n'));
  assert.ok(world.calls.some((c) => c.includes('setValue {"base":"scene","keyPath":"#title","field":"text","value":"x"}')));
});

test('observe uses onFieldChange, cancels it, and reports a timeout as an error', async () => {
  world.calls = [];
  const fired = await sdk.observeField({ ...RCE, nodeId: 'title', field: 'text', match: 'Hi', timeoutMs: 1000 });
  assert.equal(fired.observerFired, true);
  assert.ok(world.calls.some((c) => c.includes('cancelRequest')));
  world.rtaSilent.add('onFieldChange');
  try {
    await assert.rejects(sdk.observeField({ ...RCE, keyPath: '#title.text', timeoutMs: 100 }), (e: unknown) => e instanceof sdk.RokuError && e.code === 'timeout');
  } finally {
    world.rtaSilent.clear();
  }
});

test('node tree and nodes at a location: topmost first, hidden branches left out, references freed', async () => {
  world.calls = [];
  const tree = await sdk.nodeTree(RCE);
  assert.equal(tree.nodeCount, 6);
  assert.equal(tree.nodes[0].id, undefined, 'an empty id is dropped');
  assert.equal(tree.nodes[0].sceneRect, undefined, 'no rects unless asked');
  assert.ok(world.calls.some((c) => c.includes('deleteNodeReferences')));

  const at = await sdk.nodesAt({ ...RCE, x: 160, y: 130 });
  assert.deepEqual(at.nodes.map((n) => n.path), ['MainScene > Label#title', 'MainScene > Group#menu > Button#play', 'MainScene > Group#menu', 'MainScene']);
  assert.deepEqual(at.designResolution, { width: 1920, height: 1080, resolution: 'FHD' });
  assert.ok(world.calls.some((c) => c.includes('"includeBoundingRectInfo":true')));
  // The right and bottom edges are outside the rect.
  assert.deepEqual((await sdk.nodesAt({ ...RCE, x: 500, y: 300 })).nodes.map((n) => n.path), ['MainScene']);
});

function copyFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rta-inject-'));
  fs.cpSync(fixture, dir, { recursive: true });
  return dir;
}

test('injectRta adds the ODC to the scene and RTA_componentOperation to listed components, once', () => {
  const dir = copyFixture();
  try {
    const r = injectRta(dir, ['components/DetailsScreen.xml']);
    assert.equal(r.scene, path.join('components', 'MainScene.xml'));
    assert.deepEqual(r.patched.sort(), [path.join('components', 'DetailsScreen.xml'), path.join('components', 'MainScene.xml')]);
    for (const f of ['RTA_OnDeviceComponent.xml', 'RTA_OnDeviceComponent.brs', 'RTA_OnDeviceComponentTask.xml', 'RTA_OnDeviceComponentTask.brs', 'RTA_helpers.brs']) {
      assert.ok(fs.existsSync(path.join(dir, 'components', f)), f);
    }
    const scene = fs.readFileSync(path.join(dir, 'components', 'MainScene.xml'), 'utf8');
    assert.match(scene, /<children>\s*<RTA_OnDeviceComponent id="rtaOdc" \/>/);
    assert.match(scene, /<interface>\s*<function name="RTA_componentOperation" \/>\s*<\/interface>\s*<script type="text\/brightscript" uri="pkg:\/components\/RTA_helpers.brs" \/>/);
    assert.match(fs.readFileSync(path.join(dir, 'components', 'DetailsScreen.xml'), 'utf8'), /RTA_componentOperation/);
    assert.deepEqual(injectRta(dir, ['components/DetailsScreen.xml']).patched, [], 'a second run changes nothing');
    assert.throws(() => injectRta(dir, ['../outside.xml']), (e: unknown) => e instanceof sdk.RokuError && e.code === 'bad_args');
    fs.rmSync(path.join(dir, 'source', 'main.brs'));
    fs.writeFileSync(path.join(dir, 'components', 'Other.xml'), '<component name="Other" extends="Scene"></component>');
    assert.throws(() => injectRta(dir), (e: unknown) => e instanceof sdk.RokuError && e.code === 'rta_scene_not_found');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('roku_deploy rta=true ships the ODC in the zip and leaves the source tree alone', async () => {
  let zip: Buffer | undefined;
  const device = { id: 400, name: 'Stub', device_type: 'stb', status: 'running', running_device: null };
  setRceClientFactory(
    () =>
      ({
        findDevice: async () => device,
        instance: () => ({ install: async (z: Buffer) => ((zip = z), { outcome: 'installed', messages: [] }) }),
      }) as unknown as RceClientLike
  );
  const before = fs.readFileSync(path.join(fixture, 'components', 'MainScene.xml'), 'utf8');
  try {
    await sdk.deploy({ ...RCE, rootDir: fixture, rta: true, rtaComponents: ['components/DetailsScreen.xml'] });
    const z = await JSZip.loadAsync(zip!);
    assert.ok(z.file('components/RTA_OnDeviceComponent.xml'));
    assert.match(await z.file('components/MainScene.xml')!.async('string'), /RTA_OnDeviceComponent id="rtaOdc"/);
    assert.match(await z.file('components/DetailsScreen.xml')!.async('string'), /RTA_componentOperation/);
    assert.equal(fs.readFileSync(path.join(fixture, 'components', 'MainScene.xml'), 'utf8'), before);
    assert.ok(!fs.existsSync(path.join(fixture, 'components', 'RTA_helpers.brs')));
  } finally {
    setRceClientFactory(() => stubRce(world));
  }
});

test('a channel that already bundles RTA elsewhere keeps its copy and its helpers path', () => {
  const dir = copyFixture();
  try {
    fs.mkdirSync(path.join(dir, 'components', 'rta'));
    fs.writeFileSync(path.join(dir, 'components', 'rta', 'RTA_OnDeviceComponent.xml'), '<component name="RTA_OnDeviceComponent" extends="Group"></component>');
    fs.writeFileSync(path.join(dir, 'components', 'rta', 'RTA_helpers.brs'), "' helpers");
    injectRta(dir, []);
    assert.ok(!fs.existsSync(path.join(dir, 'components', 'RTA_OnDeviceComponent.xml')), 'no second copy');
    assert.match(fs.readFileSync(path.join(dir, 'components', 'MainScene.xml'), 'utf8'), /uri="pkg:\/components\/rta\/RTA_helpers.brs"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('drainRta also waits for a request still in flight on an open client', async () => {
  world.rtaDelayMs = 300;
  try {
    const client = await RtaClient.connect(await resolveTarget(RCE), 2000);
    const reply = client.send('getValue', { base: 'scene', keyPath: '#title', field: 'text' }, 5000);
    const t = Date.now();
    await drainRta(3000);
    assert.ok(Date.now() - t >= 250, 'waited for the in-flight reply');
    await reply;
    client.close();
  } finally {
    world.rtaDelayMs = 0;
  }
});
