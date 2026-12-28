// Which coding agent session the current process runs in, read from the environment.
// Shared by the stdio MCP server and the CLI.

import { formatSession, parseSession } from '../shared/api.ts';
import type { SessionRef } from '../shared/types.ts';

/**
 * PINSHIFT_SESSION wins, then the T3 Code thread, then the codecast session, then a plain Claude Code session.
 * The apps come before Claude Code because they run Claude Code inside, where its variable is set too.
 * Null outside all of them.
 */
export function sessionFromEnv(env: NodeJS.ProcessEnv = process.env): SessionRef | null {
  const explicit = parseSession(env.PINSHIFT_SESSION);
  if (explicit) return explicit;
  if (env.T3CODE_THREAD_ID) return parseSession(`t3:${env.T3CODE_THREAD_ID}`);
  if (env.CODECAST_SESSION_ID) return parseSession(`codecast:${env.CODECAST_SESSION_ID}`);
  // Sessions codecast starts itself carry the conversation id and not the session id. `cast send` takes either.
  if (env.CODECAST_CONVERSATION_ID) return parseSession(`codecast:${env.CODECAST_CONVERSATION_ID}`);
  if (env.CLAUDE_CODE_SESSION_ID) return parseSession(`claude:${env.CLAUDE_CODE_SESSION_ID}`);
  return null;
}

/** The same as the header value, or null. */
export function sessionHeaderFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const session = sessionFromEnv(env);
  return session ? formatSession(session) : null;
}
