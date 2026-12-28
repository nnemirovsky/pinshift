// Wakes a T3 Code thread through the `t3` CLI of the machine the service runs on.
//
// Checked against t3 0.1.16 (`t3 thread send --help`):
//   t3 thread send [--base-dir <dir>] [--json] [--wait] <thread> <message>
//   "message: Message for the agent, or - to read it from stdin."
//   "A busy thread gets it as its next turn; nothing is interrupted. A thread waiting on a
//    question gets it as the answer."
//
// What follows from that:
// - The message goes in on stdin (`-`), so reviewer text never shows in a process list.
// - The thread id is a process argument. It is an id, not a secret.
// - `thread send` has no flag for files. Attaching images to a thread exists only as MCP tools
//   inside a T3 session (t3_attachment_prepare_upload, t3_thread_send_attachments), which a plain
//   process cannot call, so screenshots travel as the links in the body.
// - No `--wait`: the adapter hands the message over and returns. The agent answers through pinshift.
// - The CLI talks to the T3 server running on this machine. A thread on another machine needs the
//   service, or a second pinshift, next to that T3.

import { execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { Delivery, DeliveryResult, T3AdapterConfig } from '../shared/config.ts';
import { expandHome, safeText } from './util.ts';

const DEFAULT_TIMEOUT_MS = 20_000;
/** A thread id: printable, no spaces, and never something the CLI could read as a flag. */
const THREAD_ID_RE = /^[A-Za-z0-9][\x21-\x7e]{0,399}$/;

export interface T3Deps {
  /** Swapped in tests for a fake executable's runner. */
  execFile?: typeof execFile;
}

export function createT3Adapter(config: T3AdapterConfig, deps: T3Deps = {}) {
  const run = deps.execFile ?? execFile;
  const bin = config.bin ? expandHome(config.bin) : 't3';
  const timeoutMs = config.timeout_ms ?? DEFAULT_TIMEOUT_MS;

  return {
    deliver(delivery: Delivery): Promise<DeliveryResult> {
      const thread = delivery.target.id;
      if (!THREAD_ID_RE.test(thread)) {
        return Promise.resolve({ ok: false, detail: 'The T3 thread id is not usable. Attach the thread again from inside it.' });
      }
      if (!delivery.body.trim()) return Promise.resolve({ ok: false, detail: 'Nothing to send: the message is empty.' });

      const args = ['thread', 'send'];
      if (config.base_dir) args.push('--base-dir', expandHome(config.base_dir));
      args.push('--json', thread, '-');

      return new Promise<DeliveryResult>((resolve) => {
        let child: ChildProcess;
        try {
          child = run(bin, args, { timeout: timeoutMs, killSignal: 'SIGTERM', maxBuffer: 1024 * 1024, windowsHide: true }, (error, _stdout, stderr) => {
            if (!error) {
              resolve({ ok: true, detail: `Sent to T3 thread ${safeText(thread, [], 60)}.` });
              return;
            }
            resolve({ ok: false, detail: failureSentence(error, String(stderr ?? ''), thread, timeoutMs, bin) });
          });
        } catch (error) {
          resolve({ ok: false, detail: failureSentence(error as RunFailure, '', thread, timeoutMs, bin) });
          return;
        }
        // A CLI that exits before reading must not take the service down with EPIPE.
        child.stdin?.on('error', () => {});
        child.stdin?.end(delivery.body);
      });
    },
  };
}

interface RunFailure {
  code?: string | number | null;
  killed?: boolean;
  signal?: string | null;
}

function failureSentence(error: RunFailure, stderr: string, thread: string, timeoutMs: number, bin: string): string {
  const id = safeText(thread, [], 60);
  if (error.code === 'ENOENT') {
    return `The t3 command was not found (${safeText(bin, [], 80)}). Set adapters.t3.bin to its path on the machine pinshift runs on.`;
  }
  if (error.code === 'EACCES') return `The t3 command at ${safeText(bin, [], 80)} cannot be run. Check its permissions.`;
  if (error.killed || error.signal === 'SIGTERM') {
    return `T3 did not take the message within ${Math.round(timeoutMs / 1000)} seconds. Check that T3 Code is running on this machine, then send the round again.`;
  }
  const said = safeText(stderr.trim().split('\n').filter(Boolean).pop() ?? '', [], 160);
  if (/not found|no such thread|unknown thread/i.test(stderr)) {
    return `T3 has no thread ${id} on this machine. Attach the thread again from inside it.`;
  }
  if (/ECONNREFUSED|not running|no running|cannot connect|could not connect/i.test(stderr)) {
    return 'T3 Code is not running on this machine. Start it, then send the round again.';
  }
  return `T3 refused the message for thread ${id}${said ? `: ${said}` : '.'}`;
}
