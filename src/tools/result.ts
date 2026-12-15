import { friendlyError } from '../roku-config.js';
import { RokuError } from '../sdk/errors.js';

export type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

export const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
export const failure = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

export { jsonify } from '../sdk/json.js';

/** The text a tool returns for an error: SDK errors as written, everything else through friendlyError. */
export function errorText(prefix: string, error: unknown, options: { notFound?: string } = {}): string {
  if (error instanceof RokuError) return error.bare ? error.message : `${prefix}: ${error.message}`;
  return `${prefix}: ${friendlyError(error, options)}`;
}

export const fail = (prefix: string, error: unknown, options?: { notFound?: string }): ToolResult => failure(errorText(prefix, error, options));

/** What a tool handler gets as `extra`, as far as progress needs it. */
interface ProgressExtra {
  _meta?: { progressToken?: string | number };
  sendNotification: (notification: { method: 'notifications/progress'; params: { progressToken: string | number; progress: number; total?: number; message?: string } }) => Promise<void>;
}

/** Sends a progress notification every `everyMs` while a long call runs, when the client asked for progress. Returns the stop function. */
export function heartbeat(extra: ProgressExtra, message: string, totalSec?: number, everyMs = 10_000): () => void {
  const token = extra._meta?.progressToken;
  if (token === undefined) return () => {};
  const start = Date.now();
  const timer = setInterval(() => {
    const progress = Math.round((Date.now() - start) / 1000);
    void extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress, total: totalSec, message: `${message} (${progress} s)` } }).catch(() => {});
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
