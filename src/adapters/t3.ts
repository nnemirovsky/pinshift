// Talks to T3 Code through the `t3` CLI of the machine the service runs on: wakes a thread, starts one, lists them.
//
// Checked against t3 0.1.18 (`t3 thread send|start|list --help`):
//   t3 thread send [--base-dir <dir>] [--json] [--wait] <thread> <message>
//   t3 thread start [--base-dir <dir>] [--title <title>] [--worktree <base ref>] [--json] <project> <message>
//   t3 thread list [--base-dir <dir>] [--project <project>] [--json]
//   "message: Message for the agent, or - to read it from stdin."
//   "A busy thread gets it as its next turn; nothing is interrupted. A thread waiting on a
//    question gets it as the answer."
//
// What follows from that:
// - The message goes in on stdin (`-`), so reviewer text never shows in a process list.
// - The thread id, the project path, the base ref and the title are process arguments. None is a secret, and none
//   holds a word from a note or a page.
// - `thread send` has no flag for files. Attaching images to a thread exists only as MCP tools
//   inside a T3 session (t3_attachment_prepare_upload, t3_thread_send_attachments), which a plain
//   process cannot call, so screenshots travel as the links in the body.
// - No `--wait`: the adapter hands the message over and returns. The agent answers through pinshift.
// - The CLI has no key to make a start or a send safe to repeat, so each runs once, whatever comes back.
// - The CLI talks to the T3 server running on this machine. A thread on another machine needs the
//   service, or a second pinshift, next to that T3.

import { execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { Delivery, DeliveryResult, T3AdapterConfig, ThreadStarter } from '../shared/config.ts';
import type { OpenThread, SessionRef } from '../shared/types.ts';
import { expandHome, safeText } from './util.ts';

const DEFAULT_TIMEOUT_MS = 20_000;
/** A thread id: printable, no spaces, and never something the CLI could read as a flag. */
const THREAD_ID_RE = /^[A-Za-z0-9][\x21-\x7e]{0,399}$/;
/** What the service can store as a session id. Threads outside it cannot be offered or followed up. */
const SESSION_ID_MAX = 200;

export interface T3Deps {
  /** Swapped in tests for a fake executable's runner. */
  execFile?: typeof execFile;
}

interface RunFailure {
  code?: string | number | null;
  killed?: boolean;
  signal?: string | null;
}

type Ran = { error: null; stdout: string } | { error: RunFailure; stderr: string };

export function createT3Adapter(config: T3AdapterConfig, deps: T3Deps = {}): ThreadStarter & { deliver(delivery: Delivery): Promise<DeliveryResult> } {
  const exec = deps.execFile ?? execFile;
  const bin = config.bin ? expandHome(config.bin) : 't3';
  const timeoutMs = config.timeout_ms ?? DEFAULT_TIMEOUT_MS;

  const run = (command: 'send' | 'start' | 'list', args: string[], input = ''): Promise<Ran> =>
    new Promise((resolve) => {
      const all = ['thread', command, ...(config.base_dir ? ['--base-dir', expandHome(config.base_dir)] : []), '--json', ...args];
      let child: ChildProcess;
      try {
        child = exec(bin, all, { timeout: timeoutMs, killSignal: 'SIGTERM', maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) =>
          resolve(error ? { error, stderr: String(stderr ?? '') } : { error: null, stdout: String(stdout ?? '') }),
        );
      } catch (error) {
        resolve({ error: error as RunFailure, stderr: '' });
        return;
      }
      // A CLI that exits before reading must not take the service down with EPIPE.
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    });

  const seconds = Math.round(timeoutMs / 1000);

  return {
    async deliver(delivery) {
      const thread = delivery.target.id;
      if (!THREAD_ID_RE.test(thread)) return { ok: false, detail: 'The T3 thread id is not usable. Attach the thread again from inside it.' };
      if (!delivery.body.trim()) return { ok: false, detail: 'Nothing to send: the message is empty.' };
      const ran = await run('send', [thread, '-'], delivery.body);
      const id = safeText(thread, [], 60);
      if (!ran.error) return { ok: true, detail: `Sent to T3 thread ${id}.` };
      if (timedOut(ran.error)) return { ok: false, detail: `T3 did not take the message within ${seconds} seconds. Check that T3 Code is running on this machine, then send the round again.` };
      if (/not found|no such thread|unknown thread/i.test(ran.stderr)) return { ok: false, detail: `T3 has no thread ${id} on this machine. Attach the thread again from inside it.` };
      const known = setupProblem(ran, bin);
      if (known) return { ok: false, detail: known === NOT_RUNNING ? `${known} Start it, then send the round again.` : known };
      const said = lastLine(ran.stderr);
      return { ok: false, detail: `T3 refused the message for thread ${id}${said ? `: ${said}` : '.'}` };
    },

    async start(request) {
      if (!request.body.trim()) return { ok: false, detail: 'Nothing to send: the message is empty.' };
      const ran = await run('start', ['--title', request.title, '--worktree', request.base, request.project, '-'], request.body);
      // The thread may be there all the same, and a second try would then make a second one.
      const unknown = (why: string) => ({ ok: false as const, detail: `${why}, so it is not known whether a thread was started. Look in T3 Code before you ask for the same thing again. The notes are saved.` });
      if (!ran.error) {
        const session = sessionOf(parse(ran.stdout), request.title);
        return session ? { ok: true, session, detail: `Started T3 thread ${safeText(session.id, [], 60)}.` } : unknown('T3 did not say which thread it started');
      }
      if (timedOut(ran.error)) return unknown(`T3 did not answer within ${seconds} seconds`);
      const known = setupProblem(ran, bin);
      if (known) return { ok: false, detail: `${known} The notes are saved.` };
      if (/could not reach|unexpected .*result/i.test(ran.stderr)) return unknown('T3 stopped answering');
      const said = lastLine(ran.stderr);
      return { ok: false, detail: `T3 did not start a thread${said ? `: ${said}` : '.'} The notes are saved.` };
    },

    async threads(project) {
      const ran = await run('list', ['--project', project]);
      if (ran.error) {
        if (timedOut(ran.error)) return { ok: false, detail: `T3 did not list its threads within ${seconds} seconds.` };
        const said = lastLine(ran.stderr);
        return { ok: false, detail: setupProblem(ran, bin) ?? `T3 did not list its threads${said ? `: ${said}` : '.'}` };
      }
      const rows = parse(ran.stdout);
      if (!Array.isArray(rows)) return { ok: false, detail: 'T3 listed its threads in a form this version of pinshift does not know.' };
      const threads: OpenThread[] = [];
      for (const row of rows as Array<Record<string, unknown> | null>) {
        const session = sessionOf(row, row?.title);
        if (session && row?.settled !== true && row?.archived !== true) threads.push({ session, waiting: row?.waitingForInput === true });
      }
      return { ok: true, threads };
    },
  };
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function sessionOf(row: unknown, title: unknown): SessionRef | null {
  const id = (row as { threadId?: unknown } | null)?.threadId;
  if (typeof id !== 'string' || id.length > SESSION_ID_MAX || !THREAD_ID_RE.test(id)) return null;
  return { provider: 't3', id, label: safeText(title, [], 100) || null };
}

const NOT_RUNNING = 'T3 Code is not running on this machine.';

const timedOut = (error: RunFailure): boolean => error.killed === true || error.signal === 'SIGTERM';

const lastLine = (stderr: string): string => safeText(stderr.trim().split('\n').filter(Boolean).pop() ?? '', [], 200);

/** The failures that mean nothing reached T3, whatever was asked. */
function setupProblem(ran: { error: RunFailure; stderr: string }, bin: string): string | null {
  if (ran.error.code === 'ENOENT') return `The t3 command was not found (${safeText(bin, [], 80)}). Set adapters.t3.bin to its path on the machine pinshift runs on.`;
  if (ran.error.code === 'EACCES') return `The t3 command at ${safeText(bin, [], 80)} cannot be run. Check its permissions.`;
  if (/ECONNREFUSED|not running|no running|cannot connect|could not connect/i.test(ran.stderr)) return NOT_RUNNING;
  return null;
}
