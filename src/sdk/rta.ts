import type { Duplex } from 'stream';
import { resolveTarget as resolveDevice, type RokuTarget, type TargetParams } from '../roku-config.js';
import { RokuError } from './errors.js';

/**
 * Edit a running SceneGraph UI at runtime using the roku-test-automation (RTA)
 * On-Device Component, the same backend the SceneGraph Inspector in the
 * rokucommunity/vscode-brightscript-language extension uses.
 *
 * The RTA OnDeviceComponent listens on TCP port 9000 inside the channel and
 * speaks a simple length-prefixed JSON protocol. Each message looks like:
 *
 *   [ int32LE stringLength ][ int32LE binaryLength ][ utf-8 JSON payload ][ optional binary ]
 *
 * Requests are `{ id, type, args, isRecuring }`; responses come framed the same
 * way and we correlate by `id`. See the upstream source at
 * https://github.com/triwav/roku-test-automation/blob/master/client/src/OnDeviceComponent.ts
 *
 * Requirements on the device:
 *   - The channel must include the RTA OnDeviceComponent (either bundled by the
 *     channel, or injected at sideload time by roku-debug via
 *     `"injectRdbOnDeviceComponent": true` in launch.json plus the marker
 *     comment `' vscode_rdb_on_device_component_entry` after `screen.show()`).
 *   - A successful install logs `[RTA][INFO] OnDeviceComponent init` at launch.
 *
 * Node addressing:
 *   - `base: 'elementId'` + `keyPath: <uiElementId>` — most robust, uses the
 *     `uiElementId="RTA_*"` shown by `roku_query_sg_nodes`.
 *   - `base: 'scene'` + `keyPath: 'someId'` — works when the node has a real
 *     `id` field set in the BrightScript code.
 *   - `base: 'focusedNode'` — no keyPath, targets whatever is currently focused.
 *
 * The mutating tools below accept `nodeId` and try elementId first, then fall
 * back to scene-keyPath for convenience.
 */

const RTA_PORT = 9000;
const DEFAULT_TIMEOUT_MS = 5000;

export type Base = 'global' | 'scene' | 'elementId' | 'focusedNode' | 'nodeRef' | 'appUI';
export type FieldValue = string | number | boolean | number[];

interface RtaRequest {
  id: string;
  type: string;
  args: Record<string, unknown>;
  isRecuring: boolean;
}

interface PendingRequest {
  resolve: (json: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  /** Timed out on our side: its late reply is read and dropped. */
  abandoned?: boolean;
  /** Recurring request: called for every reply; true when done. */
  onReply?: (json: any) => boolean;
}

const HEADER_SIZE = 8;
/**
 * The RTA device task spins forever if it sends a reply to a socket the client already closed
 * (its send loop never gives up), and port 9000 then stays dead until the channel restarts.
 * So a timed-out request keeps its socket open until the reply arrives, for at most this long.
 */
const DRAIN_MS = 5 * 60_000;

/** Every open client: drainRta waits for any that still has a request outstanding. */
const clients = new Set<RtaClient>();

/**
 * Waits, at most maxMs, for every RTA connection that is draining late replies: call it before a
 * short-lived process (the CLI) exits, so the device never sends to a closed socket.
 */
export async function drainRta(maxMs = 10_000): Promise<void> {
  const until = Date.now() + maxMs;
  const busy = () => [...clients].some((c) => c.outstanding > 0);
  while (busy() && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
}
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export class RtaClient {
  private socket: Duplex;
  private connected = false;
  private pending = new Map<string, PendingRequest>();
  private incoming: { stringLength: number; binaryLength: number; stringPayload: string; binaryReceived: number } | null = null;
  private leftover: Buffer = Buffer.alloc(0);

  private constructor(socket: Duplex) {
    this.socket = socket;
    clients.add(this);
    socket.on('data', (chunk: Buffer | string) => this.onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    socket.on('close', () => {
      this.connected = false;
      clients.delete(this);
      if (this.drainTimer) clearTimeout(this.drainTimer);
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        if (!p.abandoned) p.reject(new Error('RTA socket closed before response was received'));
      }
      this.pending.clear();
    });
    socket.on('error', () => { /* swallow; close handler handles cleanup */ });
  }

  static async connect(target: RokuTarget, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<RtaClient> {
    const socket = await target.connect(RTA_PORT, timeoutMs);
    const client = new RtaClient(socket);
    client.connected = true;
    try {
      // Handshake: the RTA OnDeviceComponent expects an initial setSettings call.
      await client.send('setSettings', { logLevel: 'info' });
      return client;
    } catch (err) {
      // Not destroy(): a late setSettings reply to a closed socket hangs the device task (see DRAIN_MS).
      client.close();
      throw err;
    }
  }

  private closing = false;
  private drainTimer?: NodeJS.Timeout;

  /** Closes now, or once every outstanding reply has arrived (see DRAIN_MS). */
  close(): void {
    this.connected = false;
    if (this.pending.size === 0) return this.destroy();
    this.closing = true;
    this.drainTimer = setTimeout(() => this.destroy(), DRAIN_MS);
    this.drainTimer.unref();
  }

  /** Requests still waiting for a reply (abandoned ones included). */
  get outstanding(): number {
    return this.pending.size;
  }

  private destroy(): void {
    clients.delete(this);
    if (this.drainTimer) clearTimeout(this.drainTimer);
    try { this.socket.destroy(); } catch { /* ignore */ }
  }

  private onData(chunk: Buffer): void {
    let buf = Buffer.concat([this.leftover, chunk]);
    this.leftover = Buffer.alloc(0);

    while (buf.length > 0) {
      if (!this.incoming) {
        if (buf.length < HEADER_SIZE) {
          this.leftover = buf;
          return;
        }
        const stringLength = buf.readInt32LE(0);
        const binaryLength = buf.readInt32LE(4);
        // A real reply is small; a bogus header must not make us buffer without bound.
        if (stringLength < 0 || binaryLength < 0 || stringLength + binaryLength > MAX_FRAME_BYTES) {
          this.socket.destroy();
          return;
        }
        this.incoming = {
          stringLength,
          binaryLength,
          stringPayload: '',
          binaryReceived: 0,
        };
        buf = buf.slice(HEADER_SIZE);
      }

      const needString = this.incoming.stringLength - Buffer.byteLength(this.incoming.stringPayload, 'utf-8');
      if (needString > 0) {
        const take = Math.min(needString, buf.length);
        this.incoming.stringPayload += buf.slice(0, take).toString('utf-8');
        buf = buf.slice(take);
        if (Buffer.byteLength(this.incoming.stringPayload, 'utf-8') < this.incoming.stringLength) {
          this.leftover = buf;
          return;
        }
      }

      const needBinary = this.incoming.binaryLength - this.incoming.binaryReceived;
      if (needBinary > 0) {
        const take = Math.min(needBinary, buf.length);
        this.incoming.binaryReceived += take;
        buf = buf.slice(take);
        if (this.incoming.binaryReceived < this.incoming.binaryLength) {
          this.leftover = buf;
          return;
        }
      }

      try {
        const json = JSON.parse(this.incoming.stringPayload);
        const id = json.id as string | undefined;
        if (id && this.pending.has(id)) {
          const p = this.pending.get(id)!;
          if (p.onReply && !p.abandoned && !p.onReply(json)) {
            // A recurring request stays registered until its handler is done.
          } else if (!p.onReply || !p.abandoned) {
            this.pending.delete(id);
            clearTimeout(p.timer);
            if (!p.abandoned && !p.onReply) p.resolve(json);
          }
          if (this.closing && this.pending.size === 0) this.destroy();
        }
      } catch {
        // ignore malformed responses
      }
      this.incoming = null;
    }
  }

  send(type: string, args: Record<string, unknown>, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<any> {
    return this.request(type, args, timeoutMs).promise;
  }

  /**
   * A recurring request (onFieldChange): `handle` sees every reply and returns a value to finish.
   * End it with cancelRequest and then forget(id), or close() keeps waiting for more replies.
   */
  sendRecurring<T>(type: string, args: Record<string, unknown>, timeoutMs: number, handle: (json: any) => T | undefined): { id: string; promise: Promise<T> } {
    // Create the promise first: a socket may deliver replies while the request is still being written.
    let done!: (v: T) => void;
    let fail!: (e: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
      done = resolve;
      fail = reject;
    });
    const r = this.request(type, args, timeoutMs, (json) => {
      const v = handle(json);
      if (v === undefined) return false;
      done(v);
      return true;
    });
    r.promise.catch(fail);
    return { id: r.id, promise };
  }

  /** Stops tracking a recurring request the device has cancelled. */
  forget(id: string): void {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    if (this.closing && this.pending.size === 0) this.destroy();
  }

  private request(type: string, args: Record<string, unknown>, timeoutMs: number, onReply?: (json: any) => boolean): { id: string; promise: Promise<any> } {
    if (!this.connected) return { id: '', promise: Promise.reject(new Error('RTA client not connected')) };
    const id = Math.random().toString(36).slice(2, 14);
    const request: RtaRequest = { id, type, args, isRecuring: !!onReply };
    const stringPayload = JSON.stringify(request).replace(/[\x00-\x08\x0E-\x1F\x7F-\uFFFF]/g, '');
    const header = Buffer.alloc(HEADER_SIZE);
    header.writeInt32LE(Buffer.byteLength(stringPayload, 'utf-8'), 0);
    header.writeInt32LE(0, 4);
    const body = Buffer.from(stringPayload, 'utf-8');

    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // Keep it registered: the reply must still be read off the socket (see DRAIN_MS).
        const p = this.pending.get(id);
        if (p) p.abandoned = true;
        reject(new Error(`RTA request \`${type}\` timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, onReply });
      this.socket.write(Buffer.concat([header, body]), (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
    return { id, promise };
  }
}

/**
 * Determine the best `base`/`keyPath` pair for a given user-supplied node
 * identifier. We try elementId first because it always works against the
 * `uiElementId="RTA_*"` ids RTA assigns to every node, then fall back to
 * scene-relative lookup so callers can pass a real BrightScript `id` too.
 */
async function resolveNode(client: RtaClient, nodeId: string): Promise<{ base: Base; keyPath?: string; sceneKeyPath?: string }> {
  if (/^RTA_\d+$/i.test(nodeId)) {
    return { base: 'elementId', keyPath: nodeId };
  }
  // RTA finds a node by id with "#id" in a scene key path; a bare "id" was never found on a device.
  return { base: 'scene', keyPath: nodeId.startsWith('#') || nodeId.includes('.') ? nodeId : `#${nodeId}` };
}

async function withClient<T>(target: RokuTarget, fn: (client: RtaClient) => Promise<T>): Promise<T> {
  const client = await RtaClient.connect(target);
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

export function isRtaError(json: any): boolean {
  return !!(json && json.error);
}

/**
 * Build the `setValue` args for a node+field pair. RTA's device code takes the key path to the
 * node and the field separately, for every base: its getValue appends ".field" itself, and its
 * setValue sets `field` on the node the key path reaches. (A "keyPath.field" form was never found
 * on a device for scene ids, so those writes returned OK and changed nothing.)
 */
function buildSetValueArgs(target: { base: Base; keyPath?: string }, field: string, value: unknown): Record<string, unknown> {
  return { base: target.base, keyPath: target.keyPath ?? '', field, value };
}

/** An RTA response: the request id, `error` when it failed, and the request's result fields. */
export type RtaResponse = Record<string, any>;

const NEED_KEYPATH = 'Provide either `keyPath` or both `nodeId` and `field`.';

/** Resolves the device, connects to RTA, runs fn and closes the connection. */
async function rta<T>(options: TargetParams, fn: (client: RtaClient) => Promise<T>): Promise<T> {
  return withClient(await resolveDevice(options), fn);
}

/** keyPath args for getValue and onFieldChangeOnce from nodeId + field (elementId keeps field separate). */
function fieldArgs(node: { base: Base; keyPath?: string }, field: string, base: Base = node.base): Record<string, unknown> {
  return { base, keyPath: node.keyPath ?? '', field };
}

export interface NodeRef extends TargetParams {
  /** uiElementId (RTA_<digits>) or a BrightScript scene id. */
  nodeId: string;
}

/** One setValue per field, in order; each entry carries the RTA response. */
export async function editNode(options: NodeRef & { fields: Record<string, FieldValue> }): Promise<Array<{ field: string; value: FieldValue; response: RtaResponse }>> {
  const device = await resolveDevice(options);
  const entries = Object.entries(options.fields ?? {});
  if (entries.length === 0) throw new RokuError('bad_args', 'No fields provided.', { bare: true });
  return withClient(device, async (client) => {
    const node = await resolveNode(client, options.nodeId);
    const out: Array<{ field: string; value: FieldValue; response: RtaResponse }> = [];
    for (const [field, value] of entries) out.push({ field, value, response: await client.send('setValue', buildSetValueArgs(node, field, value)) });
    return out;
  });
}

export function setNodeVisible(options: NodeRef & { visible: boolean }): Promise<RtaResponse> {
  return rta(options, async (client) => client.send('setValue', buildSetValueArgs(await resolveNode(client, options.nodeId), 'visible', options.visible)));
}

export function moveNode(options: NodeRef & { x: number; y: number }): Promise<RtaResponse> {
  return rta(options, async (client) => client.send('setValue', buildSetValueArgs(await resolveNode(client, options.nodeId), 'translation', [options.x, options.y])));
}

export function focusNode(options: NodeRef & { on?: boolean }): Promise<RtaResponse> {
  return rta(options, async (client) => {
    const node = await resolveNode(client, options.nodeId);
    return client.send('focusNode', { base: node.base, keyPath: node.keyPath, on: options.on ?? true });
  });
}

export function removeNode(options: NodeRef): Promise<RtaResponse> {
  return rta(options, async (client) => {
    const node = await resolveNode(client, options.nodeId);
    return client.send('removeNode', { base: node.base, keyPath: node.keyPath });
  });
}

export interface CreateNodeOptions extends TargetParams {
  parentId: string;
  subtype: string;
  id?: string;
  fields?: Record<string, FieldValue>;
}

/** Appends a new child of `subtype` under parentId (createChild). */
export function createNode(options: CreateNodeOptions): Promise<RtaResponse> {
  return rta(options, async (client) => {
    const node = await resolveNode(client, options.parentId);
    const fields: Record<string, FieldValue> = { ...(options.fields ?? {}) };
    if (options.id) fields.id = options.id;
    return client.send('createChild', { base: node.base, keyPath: node.keyPath, subtype: options.subtype, fields });
  });
}

export interface FieldRef extends TargetParams {
  nodeId?: string;
  field?: string;
  /** A full RTA keyPath instead of nodeId + field. */
  keyPath?: string;
}

/** getValue; base defaults to the one inferred from nodeId, or "scene" with keyPath. */
export async function getValue(options: FieldRef & { base?: Base }): Promise<RtaResponse> {
  const device = await resolveDevice(options);
  if (!options.keyPath && !(options.nodeId && options.field)) throw new RokuError('bad_args', NEED_KEYPATH, { bare: true });
  return withClient(device, async (client) => {
    const args = options.keyPath
      ? { base: options.base ?? 'scene', keyPath: options.keyPath }
      : fieldArgs(await resolveNode(client, options.nodeId!), options.field!, options.base);
    return client.send('getValue', args);
  });
}

/** onFieldChangeOnce: resolves when the field changes (or equals match), or with the RTA timeout response. */
export async function observeField(options: FieldRef & { match?: string | number | boolean; timeoutMs?: number }): Promise<RtaResponse> {
  const device = await resolveDevice(options);
  if (!options.keyPath && !(options.nodeId && options.field)) throw new RokuError('bad_args', NEED_KEYPATH, { bare: true });
  const timeoutMs = options.timeoutMs ?? 10_000;
  return withClient(device, async (client) => {
    let node: { base: Base; keyPath: string; field: string };
    if (options.keyPath) {
      // RTA observes a field on a node: the last key path segment is the field.
      const parts = options.keyPath.split('.');
      const field = parts.pop()!;
      node = { base: 'scene', keyPath: parts.join('.'), field };
    } else {
      const r = await resolveNode(client, options.nodeId!);
      node = { base: r.base, keyPath: r.keyPath ?? '', field: options.field! };
    }
    // The device's node-retry timer must end before we cancel, or it fires on a deleted request.
    const args: Record<string, unknown> = { ...node, retryInterval: 100, retryTimeout: Math.max(0, Math.min(2000, timeoutMs - 200)) };
    if (options.match !== undefined) args.match = { ...node, value: options.match };
    // RTA 2.x: a recurring onFieldChange answers once when the observer is set, then when it fires.
    const watch = client.sendRecurring('onFieldChange', args, timeoutMs + 3000, (json) => (json.error || json.observerFired !== undefined ? json : undefined));
    watch.promise.catch(() => undefined); // a late timeout after the race is decided is not an error
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<RtaResponse>((resolve) => (timer = setTimeout(() => resolve({ observerFired: false, timedOut: true }), timeoutMs)));
    const json = await Promise.race([watch.promise, timedOut]).finally(() => clearTimeout(timer));
    if (json.timedOut || json.observerFired !== undefined) {
      // End the observer on the device before the connection closes.
      const cancelled = await client.send('cancelRequest', { id: watch.id }).catch(() => undefined);
      if (cancelled && !isRtaError(cancelled)) client.forget(watch.id);
      if (json.timedOut) throw new RokuError('timeout', `${node.field} did not change within ${timeoutMs} ms (the observer was cancelled).`, { bare: true });
      return json;
    }
    client.forget(watch.id);
    if (/not handled/i.test(JSON.stringify(json.error ?? ''))) {
      // An ODC older than 2.x only knows onFieldChangeOnce.
      const legacy: Record<string, unknown> = options.keyPath ? { base: 'scene', keyPath: options.keyPath } : { base: node.base, keyPath: node.keyPath, field: node.field };
      legacy.observerFireTimeout = timeoutMs;
      if (options.match !== undefined) legacy.match = options.match;
      return client.send('onFieldChangeOnce', legacy, timeoutMs + 2000);
    }
    return json;
  });
}

/** Node counts in the running scene graph: the total and the count per subtype, largest first. */
export async function nodeCounts(options: TargetParams & { top?: number } = {}): Promise<{ totalNodes: number; byType: Record<string, number> }> {
  const json = await rta(options, (client) => client.send('getAllCount', { convertResponseToJsonCompatible: false }, 30_000));
  if (isRtaError(json)) throw new RokuError('rta_error', `RTA error: ${JSON.stringify(json.error)}`);
  const sorted = Object.entries((json.nodeCountByType ?? {}) as Record<string, number>).sort((a, b) => b[1] - a[1]);
  return { totalNodes: json.totalNodes, byType: Object.fromEntries(options.top ? sorted.slice(0, options.top) : sorted) };
}

export interface FocusChainNode {
  subtype: string;
  id?: string;
  ref: number;
}

/** One node of RTA's flat tree (storeNodeReferences). sceneRect only with boundingRects. */
export interface TreeNode {
  ref: number;
  parentRef: number;
  subtype: string;
  id?: string;
  position?: number;
  visible?: boolean;
  opacity?: number;
  translation?: [number, number];
  sceneRect?: { x: number; y: number; width: number; height: number };
  /** A non-item child of an ArrayGrid: RTA's rect for it is often wrong. */
  sequestered?: boolean;
}

interface StoredTree {
  flatTree: TreeNode[];
  currentDesignResolution?: { width: number; height: number; resolution?: string };
}

/**
 * Stores the scene's node references under a key unique to this call, runs fn, then frees them.
 * storeNodeReferences walks the whole tree on the render thread, so this is not free on big scenes.
 */
async function withStoredTree<T>(client: RtaClient, args: Record<string, unknown>, fn: (tree: StoredTree, nodeRefKey: string) => Promise<T>): Promise<T> {
  // A key per call: parallel calls must not overwrite each other's stored references.
  const nodeRefKey = `rokumcp-${Math.random().toString(36).slice(2, 10)}`;
  const stored = await client.send('storeNodeReferences', { nodeRefKey, includeNodeCountInfo: false, convertResponseToJsonCompatible: false, ...args }, 30_000);
  if (isRtaError(stored)) throw new RokuError('rta_error', `RTA error: ${JSON.stringify(stored.error)}`);
  try {
    return await fn(stored as StoredTree, nodeRefKey);
  } finally {
    // Free the references on the device; a failure here does not change the answer.
    await client.send('deleteNodeReferences', { nodeRefKey }).catch(() => undefined);
  }
}

const label = (n: { subtype: string; id?: string }) => `${n.subtype}${n.id ? '#' + n.id : ''}`;

/** The node and its ancestors, scene first. */
function ancestry(byRef: Map<number, TreeNode>, ref: number): TreeNode[] {
  const chain: TreeNode[] = [];
  for (let n = byRef.get(ref); n; n = n.parentRef >= 0 ? byRef.get(n.parentRef) : undefined) {
    chain.unshift(n);
    if (chain.length > 500) break; // a malformed tree must not loop
  }
  return chain;
}

/** The focused node and every ancestor from the scene down ("MainScene > ... > TargetGroup#list"). */
export function focusChain(options: TargetParams = {}): Promise<{ focused: FocusChainNode | null; keyPath?: string; chain: FocusChainNode[]; text: string }> {
  return rta(options, (client) =>
    withStoredTree(client, {}, async (tree, nodeRefKey) => {
      const focused = await client.send('getFocusedNode', { base: 'scene', nodeRefKey, includeRef: true, responseMaxChildDepth: 0 });
      if (isRtaError(focused)) throw new RokuError('rta_error', `RTA error: ${JSON.stringify(focused.error)}`);
      const byRef = new Map(tree.flatTree.map((n) => [n.ref, n]));
      const chain: FocusChainNode[] = ancestry(byRef, focused.ref).map((n) => ({ subtype: n.subtype, ...(n.id ? { id: n.id } : {}), ref: n.ref }));
      return { focused: chain.at(-1) ?? null, keyPath: focused.keyPath, chain, text: chain.map(label).join(' > ') };
    })
  );
}

export interface NodeTreeOptions extends TargetParams {
  /** Add each rendered node's sceneRect (scene coordinates) and the design resolution. */
  boundingRects?: boolean;
  /** Include the item components inside RowList, MarkupGrid and other ArrayGrids. */
  arrayGridChildren?: boolean;
}

/** The whole scene graph as RTA's flat tree: every node with its ref and its parent's ref (-1 for the scene). */
export function nodeTree(options: NodeTreeOptions = {}): Promise<{ nodeCount: number; designResolution?: StoredTree['currentDesignResolution']; nodes: TreeNode[] }> {
  return rta(options, (client) =>
    withStoredTree(client, { includeBoundingRectInfo: !!options.boundingRects, includeArrayGridChildren: !!options.arrayGridChildren }, async (tree) => ({
      nodeCount: tree.flatTree.length,
      ...(tree.currentDesignResolution ? { designResolution: tree.currentDesignResolution } : {}),
      nodes: tree.flatTree.map((n) => (n.id === '' ? (({ id: _id, ...rest }) => rest)(n) : n)),
    }))
  );
}

export interface NodeAtLocation {
  ref: number;
  subtype: string;
  id?: string;
  sceneRect: NonNullable<TreeNode['sceneRect']>;
  /** "MainScene > Group#menu > Button#play" */
  path: string;
}

/**
 * The rendered nodes whose scene bounding rect contains (x, y), topmost first (SceneGraph draws in
 * tree order, so a later node paints over an earlier one). Hidden or fully transparent nodes, and
 * nodes under a hidden ancestor, are left out. Coordinates are in the scene's design resolution.
 */
export function nodesAt(options: TargetParams & { x: number; y: number }): Promise<{ x: number; y: number; designResolution?: StoredTree['currentDesignResolution']; nodes: NodeAtLocation[] }> {
  return rta(options, (client) =>
    withStoredTree(client, { includeBoundingRectInfo: true, includeArrayGridChildren: true }, async (tree) => {
      const byRef = new Map(tree.flatTree.map((n) => [n.ref, n]));
      const shown = (n: TreeNode) => n.visible !== false && n.opacity !== 0;
      const hits: NodeAtLocation[] = [];
      for (const n of tree.flatTree) {
        const r = n.sceneRect;
        if (!r || r.width <= 0 || r.height <= 0 || n.sequestered) continue;
        if (options.x < r.x || options.x >= r.x + r.width || options.y < r.y || options.y >= r.y + r.height) continue;
        const chain = ancestry(byRef, n.ref);
        if (!chain.every(shown)) continue;
        hits.push({ ref: n.ref, subtype: n.subtype, ...(n.id ? { id: n.id } : {}), sceneRect: r, path: chain.map(label).join(' > ') });
      }
      return { x: options.x, y: options.y, ...(tree.currentDesignResolution ? { designResolution: tree.currentDesignResolution } : {}), nodes: hits.reverse() };
    })
  );
}

export interface ComponentMOptions extends TargetParams {
  /** uiElementId (RTA_<digits>) or scene key path of the component; omitted: the scene itself. */
  nodeId?: string;
  /** Key path inside the component's `m`, e.g. "readyForInteraction" or "videoPlayer.state". */
  path: string;
}

/**
 * Reads a value from a component's `m` through RTA_componentOperation, which the component must
 * include (deploy with rta and list it in rtaComponents; the scene always gets it).
 */
export function componentM(options: ComponentMOptions): Promise<{ value: unknown }> {
  return rta(options, async (client) => {
    const node = options.nodeId ? await resolveNode(client, options.nodeId) : { base: 'scene' as Base, keyPath: '' };
    const json = await client.send('callFunc', {
      base: node.base,
      keyPath: node.keyPath ?? '',
      funcName: 'RTA_componentOperation',
      funcParams: ['getComponentGlobalAAKeyPath', { componentGlobalAAKeyPath: options.path }],
    });
    if (isRtaError(json)) throw new RokuError('rta_error', `RTA error: ${JSON.stringify(json.error)}`);
    if (!json?.value || typeof json.value !== 'object') {
      throw new RokuError(
        'no_component_operation',
        `The component${options.nodeId ? ` "${options.nodeId}"` : ''} does not answer RTA_componentOperation. Deploy with rta=true and list its XML in rtaComponents (the scene is included by default).`
      );
    }
    if (json.value.error) throw new RokuError('rta_error', `RTA error: ${typeof json.value.error === 'string' ? json.value.error : JSON.stringify(json.value.error)}`);
    return { value: json.value.result };
  });
}

/**
 * Render-thread responsiveness (RTA; deprecated upstream for its 3.0): start, read the data, or stop.
 * The state lives on the device, so start and read can be separate calls.
 */
export function responsiveness(
  options: TargetParams & { action: 'start' | 'read' | 'stop'; periodTickCount?: number; periodsTrackCount?: number; tickDuration?: number }
): Promise<RtaResponse> {
  const type = { start: 'startResponsivenessTesting', read: 'getResponsivenessTestingData', stop: 'stopResponsivenessTesting' }[options.action];
  const args =
    options.action === 'start'
      ? Object.fromEntries(Object.entries({ periodTickCount: options.periodTickCount, periodsTrackCount: options.periodsTrackCount, tickDuration: options.tickDuration }).filter(([, v]) => v !== undefined))
      : {};
  return rta(options, async (client) => {
    const json = await client.send(type, args);
    if (isRtaError(json)) throw new RokuError('rta_error', `RTA error: ${JSON.stringify(json.error)}`);
    const { id: _id, ...rest } = json;
    void _id;
    return rest;
  });
}

/** Throws the RTA error a reply carries, else returns the reply. */
function rtaOk(json: RtaResponse): RtaResponse {
  if (isRtaError(json)) throw new RokuError('rta_error', `RTA error: ${JSON.stringify(json.error)}`);
  return json;
}

/** Reads registry sections through RTA (all of them when `values` is empty): the fallback when ECP query/registry is refused. */
export async function registryReadRta(options: TargetParams): Promise<Record<string, Record<string, string>>> {
  return rtaOk(await rta(options, (client) => client.send('readRegistry', { values: {} }))).values ?? {};
}

/** Writes registry keys through RTA and flushes; a null value deletes that key. */
export async function registryWrite(options: TargetParams & { values: Record<string, Record<string, string | null>> }): Promise<void> {
  rtaOk(await rta(options, (client) => client.send('writeRegistry', { values: options.values })));
}

/** Deletes registry sections through RTA and flushes; `all` deletes every section of the app. */
export async function registryClear(options: TargetParams & { sections?: string[]; all?: boolean }): Promise<void> {
  rtaOk(await rta(options, (client) => client.send('deleteRegistrySections', { sections: options.sections ?? [], allowEntireRegistryDelete: options.all === true })));
}
