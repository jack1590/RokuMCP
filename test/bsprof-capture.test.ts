/** roku_deploy profile=true and roku_bsprof_capture, against stubs and a local fake profiler stream. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import JSZip from 'jszip';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerBsprofTools } from '../src/tools/bsprof.js';
import { runSnippet, sandboxSupported } from '../src/sandbox/run.js';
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

/** A device-like profiler stream and ECP keypress, on ephemeral ports (fixed: the real 8090 and 8060). */
async function fakeDevice(status = 200, fixed = false, homeEnds = true) {
  const keys: string[] = [];
  /** Resolves when the client drops the profiler stream. */
  let streamClosed: (v: number) => void = () => {};
  const closed = new Promise<number>((r) => (streamClosed = r));
  let endStream: () => void = () => {};
  const bytes = buildBsprof();
  const profiler = http.createServer((req, res) => {
    if (req.url !== '/bsprof/channel.bsprof-status' || status !== 200) return res.writeHead(status || 404).end();
    res.writeHead(200, { 'content-type': 'application/octet-stream' }); // chunked: no content-length
    res.write(bytes.subarray(0, 10));
    endStream = () => res.end(bytes.subarray(10));
    res.on('close', () => streamClosed(Date.now()));
  });
  const ecp = http.createServer((req, res) => {
    keys.push(`${req.method} ${req.url}`);
    res.writeHead(200).end();
    if (req.url === '/keypress/Home' && homeEnds) setTimeout(() => endStream(), 20); // the device ends the stream when the channel exits
  });
  const listen = (s: http.Server, port: number) => new Promise<number>((r) => s.listen(fixed ? port : 0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
  const ports = { profilerPort: await listen(profiler, 8090), ecpPort: await listen(ecp, 8060) };
  return {
    keys,
    closed,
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

test('perfTarget: LAN host, or the normalized Cloud Device Instance API URL and the RCE token', async () => {
  assert.deepEqual(perfTarget({ kind: 'lan', host: '10.0.0.5' } as RokuTarget), { host: '10.0.0.5' });
  // instance_api_url may come without a scheme; roku-rce's instance.url is the normalized, checked one.
  const rce = { kind: 'rce', rce: { device: { running_device: { instance_api_url: 'i-1.rce.roku.com' } }, instance: { url: 'https://i-1.rce.roku.com' } } } as unknown as RokuTarget;
  await withEnv({ ROKU_RCE_TOKEN: 'tok' }, async () => {
    assert.deepEqual(perfTarget(rce), { instanceUrl: 'https://i-1.rce.roku.com', token: 'tok' });
  });
});

async function toolClient() {
  const server = new McpServer({ name: 't', version: '0' });
  registerBsprofTools(server);
  const client = new Client({ name: 't', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

test('roku_bsprof_capture requires seconds and caps it at 600', async () => {
  const client = await toolClient();
  for (const args of [{ host: '127.0.0.1' }, { host: '127.0.0.1', seconds: 601 }]) {
    const r = (await client.callTool({ name: 'roku_bsprof_capture', arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(r.content[0].text, /seconds/);
  }
  await client.close();
});

test('roku_bsprof_capture: a client cancel stops the stream without pressing Home', async () => {
  const dev = await fakeDevice(200, true);
  const client = await toolClient();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bsprof-')), 'out.bsprof');
  try {
    const ac = new AbortController();
    const call = client.callTool({ name: 'roku_bsprof_capture', arguments: { host: '127.0.0.1', seconds: 30, file } }, undefined, { signal: ac.signal });
    setTimeout(() => ac.abort(), 300);
    await assert.rejects(call);
    const at = Date.now();
    const closedAt = await Promise.race([dev.closed, new Promise<number>((r) => setTimeout(() => r(-1), 3000))]);
    assert.ok(closedAt > 0 && closedAt - at < 3000, 'the profiler stream was closed after the cancel');
    assert.deepEqual(dev.keys, []);
  } finally {
    await client.close();
    await dev.close();
  }
});

const noSandbox = !sandboxSupported() && 'needs Node 22.13+';

test('code mode: a run that times out cancels the capture stream', { skip: noSandbox }, async () => {
  // Home does not end this stream, so without the run's abort roku-perf would keep it open 15 s more.
  const dev = await fakeDevice(200, true, false);
  try {
    const r = await runSnippet({ code: 'await roku.profile.capture({ seconds: 20 }); return 1', host: '127.0.0.1', timeoutMs: 1500 });
    assert.equal(r.error?.code, 'timeout');
    const ended = Date.now();
    const closedAt = await Promise.race([dev.closed, new Promise<number>((res) => setTimeout(() => res(-1), 3000))]);
    assert.ok(closedAt > 0 && closedAt - ended < 1000, 'the profiler stream was closed when the run ended');
    await new Promise((res) => setTimeout(res, 200));
    assert.deepEqual(dev.keys, ['POST /keypress/Home'], 'only the Home at the capped seconds, none after the run ended');
  } finally {
    await dev.close();
  }
});

test('code mode: seconds is capped below the run timeout', { skip: noSandbox }, async () => {
  const dev = await fakeDevice(200, true);
  try {
    const r = await runSnippet({ code: 'const c = await roku.profile.capture({ seconds: 600 }); return c.capture.endedBy', host: '127.0.0.1', timeoutMs: 4000 });
    assert.deepEqual(r.result, 'device', JSON.stringify(r.error));
    assert.deepEqual(dev.keys, ['POST /keypress/Home']);
  } finally {
    await dev.close();
  }
});

test('bsprof capture with maxBytes stops an endless stream and skips the summary', async () => {
  const chunk = Buffer.alloc(64 * 1024, 7);
  const profiler = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    const t = setInterval(() => res.write(chunk), 5);
    res.on('close', () => clearInterval(t));
  });
  await new Promise<void>((r) => profiler.listen(0, '127.0.0.1', () => r()));
  const ports = { profilerPort: (profiler.address() as AddressInfo).port, ecpPort: 9 };
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bsprof-')), 'big.bsprof');
  const started = Date.now();
  try {
    const r = await sdk.captureProfile({ host: '127.0.0.1', file, seconds: 20, exitChannel: false, ports, maxBytes: 1_000_000, analyzeMaxBytes: 500_000 });
    assert.ok(Date.now() - started < 10_000, 'stopped long before seconds');
    assert.equal(r.capture.endedBy, 'aborted');
    assert.match(r.note ?? '', /passed 1000000 bytes/);
    assert.equal(r.summary, undefined);
    assert.ok(fs.statSync(file).size < 60_000_000);
  } finally {
    profiler.closeAllConnections();
    profiler.close();
  }
});
