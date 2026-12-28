// Wakes a codecast session through the `cast` command of the machine the service runs on.
//
// Checked against `cast send --help` and a real self-hosted backend (2026-12-28):
//   cast send [--from <id>] <session> -      "'-' reads it from stdin"
//   "Detached scripts must pass --from <your session id> ... An unattributed message is not queued."
//
// What follows from that:
// - `cast` keeps its token encrypted and signs its own requests, so pinshift holds no codecast secret here.
// - The message goes in on stdin, so it never shows in a process list. The session id is an argument: an id, not a secret.
// - The service is no session, so `--from` names the target itself. The agent then reads the text inside
//   codecast's session-message wrapper. `--raw` needs no sender, but its text would read as typed by the person.
// - No `--wake`: a session a person killed stays killed, and the reviewer is told.
// - The command has no idempotency key, so a send is never repeated here.
// - Screenshots travel as the links in the body: the command takes no files.

import { execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { CastCommandAdapterConfig, Delivery, DeliveryResult } from '../shared/config.ts';
import { expandHome, safeText } from './util.ts';

const DEFAULT_TIMEOUT_MS = 20_000;
/** A session id: never something the command could read as a flag. */
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

export interface CastCommandDeps {
  /** Swapped in tests for a fake executable's runner. */
  execFile?: typeof execFile;
}

export function createCastCommandAdapter(config: CastCommandAdapterConfig, deps: CastCommandDeps = {}) {
  const run = deps.execFile ?? execFile;
  const bin = config.bin ? expandHome(config.bin) : 'cast';
  const timeoutMs = config.timeout_ms ?? DEFAULT_TIMEOUT_MS;

  return {
    deliver(delivery: Delivery): Promise<DeliveryResult> {
      const session = delivery.target.id;
      if (!SESSION_ID_RE.test(session)) {
        return Promise.resolve({ ok: false, detail: 'The codecast session id is not usable. Attach the session again from inside it.' });
      }
      if (!delivery.body.trim()) return Promise.resolve({ ok: false, detail: 'Nothing to send: the message is empty.' });

      return new Promise<DeliveryResult>((resolve) => {
        let child: ChildProcess;
        try {
          child = run(bin, ['send', '--from', session, session, '-'], { timeout: timeoutMs, killSignal: 'SIGTERM', maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
            if (error) {
              resolve({ ok: false, detail: failureSentence(error, `${String(stderr ?? '')}\n${String(stdout ?? '')}`, session, timeoutMs, bin) });
              return;
            }
            const arrives = /, arrives ([^\n.]+)/.exec(plain(String(stdout ?? '')))?.[1];
            resolve({ ok: true, detail: `Sent to codecast session ${safeText(session, [], 60)}${arrives ? `, arrives ${safeText(arrives, [], 80)}` : ''}.` });
          });
        } catch (error) {
          resolve({ ok: false, detail: failureSentence(error as RunFailure, '', session, timeoutMs, bin) });
          return;
        }
        // A command that exits before reading must not take the service down with EPIPE.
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

/** The text without terminal colours. */
function plain(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

function failureSentence(error: RunFailure, output: string, session: string, timeoutMs: number, bin: string): string {
  const id = safeText(session, [], 60);
  const text = plain(output);
  if (error.code === 'ENOENT') {
    return `The cast command was not found (${safeText(bin, [], 80)}). Set adapters.codecast.bin to its path on the machine pinshift runs on.`;
  }
  if (error.code === 'EACCES') return `The cast command at ${safeText(bin, [], 80)} cannot be run. Check its permissions.`;
  if (error.killed || error.signal === 'SIGTERM') {
    // It may have been sent before the command was stopped, so this does not ask for a second send.
    return `Codecast did not confirm the message within ${Math.round(timeoutMs / 1000)} seconds, so it may not have arrived. The notes are saved.`;
  }
  if (/names \d+ sessions/.test(text)) return `The id ${id} matches several codecast sessions. Attach the session again with its longer id.`;
  if (/^\s*Not sent\./m.test(text)) return `Codecast held the message: session ${id} was killed and a send would restart it.`;
  if (/no session found/i.test(text)) return `Codecast has no session ${id} that this machine can message. Attach the session again from inside it.`;
  if (/has ended/i.test(text)) return `Codecast session ${id} has ended, so the message was not sent. Pick another session.`;
  if (/not authenticated|authentication failed|unauthorized|not signed in/i.test(text)) {
    return 'The cast command is not signed in on the machine pinshift runs on. Run `cast auth` there, then send the round again.';
  }
  const said = safeText(text.trim().split('\n').filter((line) => line.trim())[0] ?? '', [], 160);
  return `Codecast refused the message for session ${id}${said ? `: ${said}` : '.'}`;
}
