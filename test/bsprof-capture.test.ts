/** roku_deploy profile=true and roku_bsprof_capture, against stubs and a local fake profiler stream. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import JSZip from 'jszip';
import { setRceClientFactory, type RceClientLike } from '../src/rce.js';
import type { RokuTarget } from '../src/roku-config.js';
import * as sdk from '../src/sdk/index.js';
import { perfTarget } from '../src/sdk/profiler.js';
import { buildBsprof } from './helpers/bsprof-fixture.js';

const VARS = ['ROKU_RCE_DEVICE', 'ROKU_RCE_PASSWORD', 'ROKU_RCE_TOKEN', 'ROKU_DEVICE_HOST', 'ROKU_DEVICE_PASSWORD'];

async function withEnv(vars: Record<string, string>, fn: () => Promise<void>): Promise<void> {
  const saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
  for (const k of VARS) delete process.env[k];
  Object.assign(process.env, vars);
  try {
    await fn();
  } finally {
    for (const k of VARS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

/** Deploys test/fixtures/app to a stub Cloud Device and returns the manifest inside the uploaded zip. */
async function deployedManifest(profile: boolean | undefined): Promise<string> {
  let zip: Buffer | undefined;
  const device = { id: 400, name: 'Stub', device_type: 'stb', status: 'running', running_device: null };
  setRceClientFactory(
    () =>
      ({
        findDevice: async () => device,
        instance: () => ({ install: async (z: Buffer) => ((zip = z), { outcome: 'installed', messages: [] }) }),
      }) as unknown as RceClientLike
  );
  const rootDir = path.resolve('test', 'fixtures', 'app');
  await withEnv({ ROKU_RCE_DEVICE: '400', ROKU_RCE_PASSWORD: 'pw' }, async () => {
    await sdk.deploy({ rootDir, ...(profile === undefined ? {} : { profile }) });
  });
  return (await (await JSZip.loadAsync(zip!)).file('manifest')!.async('string')).replace(/\r\n/g, '\n');
}

test('roku_deploy profile=true adds the bsprof keys to the zipped manifest only', async () => {
  const source = path.resolve('test', 'fixtures', 'app', 'manifest');
  const before = fs.readFileSync(source, 'utf8');
  const manifest = await deployedManifest(true);
  for (const line of ['bsprof_enable=1', 'bsprof_data_dest=network', 'bsprof_enable_mem=1', 'bsprof_enable_lines=1', 'title=Parity Fixture']) {
    assert.ok(manifest.split('\n').includes(line), `zipped manifest has ${line}`);
  }
  assert.equal(fs.readFileSync(source, 'utf8'), before, 'source manifest unchanged');
  assert.doesNotMatch(await deployedManifest(undefined), /bsprof_/);
});

/** A device-like profiler stream on 8090 and ECP keypress on 8060, on ephemeral ports. */
async function fakeDevice(status = 200) {
  const keys: string[] = [];
  let endStream: () => void = () => {};
  const bytes = buildBsprof();
  const profiler = http.createServer((req, res) => {
    if (req.url !== '/bsprof/channel.bsprof-status' || status !== 200) return res.writeHead(status || 404).end();
    res.writeHead(200, { 'content-type': 'application/octet-stream' }); // chunked: no content-length
    res.write(bytes.subarray(0, 10));
    endStream = () => res.end(bytes.subarray(10));
  });
  const ecp = http.createServer((req, res) => {
    keys.push(`${req.method} ${req.url}`);
    res.writeHead(200).end();
    if (req.url === '/keypress/Home') setTimeout(() => endStream(), 20); // the device ends the stream when the channel exits
  });
  const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
  const ports = { profilerPort: await listen(profiler), ecpPort: await listen(ecp) };
  return {
    keys,
    bytes,
    ports,
    close: () => Promise.all([profiler, ecp].map((s) => new Promise((r) => (s.closeAllConnections(), s.close(r))))),
  };
}

test('bsprof capture on a LAN target: presses Home, keeps every byte, returns the summary', async () => {
  const dev = await fakeDevice();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bsprof-')), 'out.bsprof');
  try {
    const result = await sdk.captureProfile({ host: '127.0.0.1', file, seconds: 0.1, ports: dev.ports });
    assert.deepEqual(result.capture, { path: file, bytes: dev.bytes.length, endedBy: 'device', homeStatus: 200 });
    assert.deepEqual(fs.readFileSync(file), dev.bytes);
    assert.deepEqual(dev.keys, ['POST /keypress/Home']);
    const summary = result.summary as { header: { targetName: string } };
    assert.equal(summary.header.targetName, 'TestApp (dev)');
  } finally {
    await dev.close();
  }
});

test('bsprof capture with exitChannel=false cuts the stream and presses no key', async () => {
  const dev = await fakeDevice();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bsprof-')), 'out.bsprof');
  try {
    const result = await sdk.captureProfile({ host: '127.0.0.1', file, seconds: 0.1, exitChannel: false, ports: dev.ports });
    assert.equal(result.capture.endedBy, 'cut');
    assert.deepEqual(dev.keys, []);
  } finally {
    await dev.close();
  }
});

test('bsprof capture: a non-200 stream says to deploy with profile=true', async () => {
  const dev = await fakeDevice(404);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bsprof-')), 'out.bsprof');
  try {
    await assert.rejects(
      sdk.captureProfile({ host: '127.0.0.1', file, seconds: 0.1, ports: dev.ports }),
      (e: unknown) => e instanceof sdk.RokuError && e.code === 'stream_http' && /roku_deploy with profile=true/.test(e.message)
    );
  } finally {
    await dev.close();
  }
});

test('perfTarget: LAN host, or the Cloud Device Instance API URL and the RCE token', async () => {
  assert.deepEqual(perfTarget({ kind: 'lan', host: '10.0.0.5' } as RokuTarget), { host: '10.0.0.5' });
  const rce = (url: string | null) =>
    ({ kind: 'rce', label: 'Cloud Device 400 (Stub)', rce: { device: { id: 400, running_device: url === null ? null : { instance_api_url: url } } } }) as unknown as RokuTarget;
  await withEnv({ ROKU_RCE_TOKEN: 'tok' }, async () => {
    assert.deepEqual(perfTarget(rce('https://i-1.rce.roku.com')), { instanceUrl: 'https://i-1.rce.roku.com', token: 'tok' });
    assert.throws(() => perfTarget(rce(null)), (e: unknown) => e instanceof sdk.RokuError && e.code === 'not_running');
  });
});
