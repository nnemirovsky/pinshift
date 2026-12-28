// `POST /mcp`: streamable HTTP without sessions. Every request gets its own server object and a JSON answer.

import type { IncomingMessage, ServerResponse } from 'node:http';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import type { Auth, Core } from '../server/core.ts';
import { buildServer, localBackend } from './server.ts';
import type { SkillSet } from './skills.ts';

export async function handleMcpRequest(core: Core, auth: Auth, skills: SkillSet | null, req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
  const server = buildServer(localBackend(core, auth, skills));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close().catch(() => undefined);
    void server.close().catch(() => undefined);
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
