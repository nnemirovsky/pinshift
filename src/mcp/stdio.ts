// `pinshift mcp`: an MCP server on stdin and stdout that forwards to the service's `/mcp`.
// For agents that only start local servers. It adds the session it runs in, read from the environment.

import type { Readable, Writable } from 'node:stream';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';

import { SESSION_HEADER } from '../shared/api.ts';
import { buildServer, CHANNEL_FALLBACK_VERSION, CHANNEL_FIRST_UNSUPPORTED, CHANNEL_METHOD } from './server.ts';
import type { McpBackend } from './server.ts';
import { TOOLS } from './tools.ts';
import type { ToolResult } from './tools.ts';
import { batchMeta, batchText, watch } from './watch.ts';

export interface StdioOptions {
  /** Address of the service, without `/mcp`. */
  url: string;
  token: string;
  /** `<provider>:<id>` of the session this process runs in, or null. */
  session: string | null;
  /** False leaves the skills extension and the skill resources out: a plugin that bundles the skills as files sets it. */
  skills: boolean;
  /**
   * True also announces new notes to the client as Claude Code channel events, read from the service's long poll.
   * Harmless where the client is not Claude Code or did not load the server as a channel: the events are dropped.
   */
  channel?: boolean;
  fetch?: typeof fetch;
  /** Pauses of the channel loop after a failed call, in milliseconds. */
  backoff?: { min: number; max: number };
}

class Unreachable extends Error {}

function failed(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/** A backend that sends every call to the service as one JSON-RPC request. */
export function remoteBackend(options: StdioOptions): McpBackend {
  const send = options.fetch ?? fetch;
  const endpoint = `${options.url.replace(/\/+$/, '')}/mcp`;
  let next = 1;

  const rpc = async (method: string, params: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> => {
    let response: Response;
    try {
      response = await send(endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${options.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(options.session ? { [SESSION_HEADER]: options.session } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: next++, method, params }),
        ...(signal ? { signal } : {}),
      });
    } catch {
      throw new Unreachable(`The pinshift service at ${options.url} did not answer. Start it with \`pinshift serve\`, or point PINSHIFT_URL at the running one.`);
    }
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    const body = (payload && typeof payload === 'object' ? payload : {}) as { result?: Record<string, unknown>; error?: { code?: unknown; message?: unknown } };
    if (body.error && typeof body.error.message === 'string') {
      // The service's own refusals (a bad token) come as its ApiError shape, protocol errors as JSON-RPC ones.
      if (typeof body.error.code === 'number') throw new McpError(body.error.code, body.error.message);
      throw new Unreachable(response.status === 401 || response.status === 403 ? `The pinshift service refused the token: ${body.error.message} Set PINSHIFT_TOKEN to an agent token.` : body.error.message);
    }
    if (!response.ok || !body.result) throw new Unreachable(`The pinshift service at ${options.url} answered ${response.status} without a result.`);
    return body.result;
  };

  return {
    listTools: async () => {
      try {
        return (await rpc('tools/list', {})) as { tools: typeof TOOLS };
      } catch (error) {
        // The tool list is the same text on both sides, so an agent still sees its tools while the service is down.
        if (error instanceof Unreachable) return { tools: TOOLS };
        throw error;
      }
    },
    callTool: async (name, args, signal) => {
      try {
        return (await rpc('tools/call', { name, arguments: args }, signal)) as ToolResult;
      } catch (error) {
        if (error instanceof Unreachable) return failed(error.message);
        throw error;
      }
    },
    skills: options.skills
      ? async (method, params) => {
          try {
            return await rpc(method, params);
          } catch (error) {
            if (error instanceof Unreachable) throw new McpError(-32603, error.message);
            throw error;
          }
        }
      : null,
  };
}

/** A server with a channel must not answer with a protocol revision that Claude Code refuses channels on. */
export function capProtocolVersion<T>(message: T): T {
  const result = (message as { result?: { protocolVersion?: unknown } } | null)?.result;
  if (result && typeof result.protocolVersion === 'string' && result.protocolVersion >= CHANNEL_FIRST_UNSUPPORTED) {
    return { ...message, result: { ...result, protocolVersion: CHANNEL_FALLBACK_VERSION } };
  }
  return message;
}

/** Serves MCP on the given streams until the input ends. */
export async function runStdio(options: StdioOptions, streams: { stdin?: Readable; stdout?: Writable } = {}): Promise<{ closed: Promise<void>; close(): Promise<void> }> {
  const channel = options.channel === true;
  const server = buildServer(remoteBackend(options), { channel });
  const transport = new StdioServerTransport(streams.stdin ?? process.stdin, streams.stdout ?? process.stdout);
  const stop = new AbortController();
  const closed = new Promise<void>((resolve) => {
    server.onclose = () => {
      stop.abort();
      resolve();
    };
  });
  if (channel) {
    const send = transport.send.bind(transport);
    transport.send = (message) => send(capProtocolVersion(message));
    // The loop starts once the client is ready for notifications, and ends with the connection.
    server.oninitialized = () => {
      void watch({
        url: options.url,
        token: options.token,
        session: options.session,
        site: null,
        signal: stop.signal,
        // A refused token may be fixed while the session lives: keep trying, slowly and silently.
        onRefused: () => true,
        onBatch: async (batch) => {
          await server.notification({ method: CHANNEL_METHOD, params: { content: batchText(batch), meta: batchMeta(batch) } } as never).catch(() => undefined);
        },
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.backoff ? { backoff: options.backoff } : {}),
      });
    };
  }
  await server.connect(transport);
  (streams.stdin ?? process.stdin).on('end', () => void server.close());
  return { closed, close: () => server.close() };
}
