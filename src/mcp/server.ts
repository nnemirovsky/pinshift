// Builds the MCP server object: the tools, and when asked the skills extension with its resources.
// What stands behind it is a backend: the service itself for `/mcp`, or a forwarder for the stdio stand-in.

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '@modelcontextprotocol/sdk/types.js';

import type { Auth, Core } from '../server/core.ts';
import { VERSION } from '../server/version.ts';
import { SKILLS_EXTENSION, SkillError } from './skills.ts';
import type { SkillSet } from './skills.ts';
import { callTool, INSTRUCTIONS, SKILLS_HINT, TOOLS } from './tools.ts';
import type { ToolDefinition, ToolResult } from './tools.ts';

/** The methods the skills extension adds or leans on. */
export const SKILL_METHODS = ['skills/list', 'skills/get', 'resources/list', 'resources/read', 'resources/directory/read'] as const;
export type SkillMethod = (typeof SKILL_METHODS)[number];

export interface McpBackend {
  listTools(): Promise<{ tools: readonly ToolDefinition[] }>;
  callTool(name: string, args: unknown, signal?: AbortSignal): Promise<ToolResult>;
  /** Null leaves the skills extension and the skill resources out. */
  skills: ((method: SkillMethod, params: Record<string, unknown>) => Promise<Record<string, unknown>>) | null;
}

type Loose = Record<string, unknown>;

/** The service as a backend: tools run in process, as the caller behind `auth`. */
export function localBackend(core: Core, auth: Auth, skills: SkillSet | null): McpBackend {
  return {
    listTools: async () => ({ tools: TOOLS }),
    callTool: (name, args, signal) => callTool(core, auth, name, args, signal),
    skills: skills
      ? async (method, params) => {
          try {
            if (method === 'skills/list') return skills.list();
            if (method === 'skills/get') return skills.get(params.uri);
            if (method === 'resources/list') return skills.resources();
            if (method === 'resources/read') return skills.read(params.uri);
            return skills.readDirectory(params.uri);
          } catch (error) {
            if (error instanceof SkillError) throw new McpError(error.code, error.message);
            throw error;
          }
        }
      : null,
  };
}

/** The experimental capability that makes Claude Code treat the server as a channel. */
export const CHANNEL_CAPABILITY = 'claude/channel';
export const CHANNEL_METHOD = 'notifications/claude/channel';
/** Claude Code does not register a server that negotiates this protocol revision or a later one as a channel. */
export const CHANNEL_FIRST_UNSUPPORTED = '2026-07-28';
export const CHANNEL_FALLBACK_VERSION = '2025-11-25';

/** The protocol versions a server with a channel may offer. Revision names are dates, so they sort as text. */
export function channelVersions(versions: readonly string[]): string[] {
  return versions.filter((version) => version < CHANNEL_FIRST_UNSUPPORTED);
}

export function serverCapabilities(skills: boolean, channel = false): Loose {
  return {
    tools: {},
    ...(skills ? { resources: {}, extensions: { [SKILLS_EXTENSION]: { directoryRead: true } } } : {}),
    ...(channel ? { experimental: { [CHANNEL_CAPABILITY]: {} } } : {}),
  };
}

export function serverInstructions(skills: boolean): string {
  return skills ? `${INSTRUCTIONS} ${SKILLS_HINT}` : INSTRUCTIONS;
}

export function buildServer(backend: McpBackend, options: { channel?: boolean } = {}): Server {
  const skills = backend.skills;
  const channel = options.channel === true;
  const capabilities = serverCapabilities(skills !== null, channel);
  const instructions = serverInstructions(skills !== null);
  const server = new Server({ name: 'pinshift', title: 'pinshift', version: VERSION }, { capabilities, instructions });

  server.setRequestHandler(ListToolsRequestSchema, async () => (await backend.listTools()) as Loose);
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => backend.callTool(request.params.name, request.params.arguments ?? {}, extra.signal));

  if (skills) {
    server.setRequestHandler(ListResourcesRequestSchema, async () => skills('resources/list', {}));
    server.setRequestHandler(ReadResourceRequestSchema, async (request) => skills('resources/read', request.params as Loose));
    server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [] }));
  }

  // Methods the SDK has no schema for: the skills extension, and discovery for clients that probe before they initialize.
  server.fallbackRequestHandler = async (request) => {
    const params = (request.params ?? {}) as Loose;
    if (request.method === 'server/discover') {
      return { resultType: 'complete', supportedVersions: channel ? channelVersions(SUPPORTED_PROTOCOL_VERSIONS) : SUPPORTED_PROTOCOL_VERSIONS, capabilities, instructions, serverInfo: { name: 'pinshift', version: VERSION }, ttlMs: 300_000, cacheScope: 'public' };
    }
    if (skills && (request.method === 'skills/list' || request.method === 'skills/get' || request.method === 'resources/directory/read')) {
      return skills(request.method, params);
    }
    throw new McpError(ErrorCode.MethodNotFound, `Method not found: ${request.method}`);
  };
  return server;
}
