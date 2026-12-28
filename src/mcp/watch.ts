// Follows the service's long poll for one session or one site and reports each batch of notes that needs an agent.
// Used by `pinshift watch` (one line per batch on stdout) and by the channel of the stdio MCP server.
// What it says about a note is its number, id, kind and page path: never a word the reviewer typed or the page held.

import { SESSION_HEADER } from '../shared/api.ts';
import type { ListSitesResponse, WaitResponse } from '../shared/api.ts';
import type { Note } from '../shared/types.ts';

export type WatchEvent = 'round' | 'reopen' | 'message';

export interface WatchNote {
  id: string;
  number: number;
  kind: Note['kind'];
  path: string;
  event: WatchEvent;
}

/** The notes of one site that came back from one wait. */
export interface WatchBatch {
  site: string;
  site_id: string;
  /** The most pressing thing in the batch: a new round, else a note sent back, else a message. */
  event: WatchEvent;
  /** Set when every new note of the batch is from the same round. */
  round: string | null;
  notes: WatchNote[];
  cursor: number;
}

export interface WatchOptions {
  /** Address of the service. */
  url: string;
  token: string;
  /** `<provider>:<id>`: only what is routed to this session or claimed by it. Null: everything on the site. */
  session: string | null;
  /** Site id or name, or null for every site the token reaches. */
  site: string | null;
  /** Cursor to start from. Default 0: what is still waiting counts as the first batch. */
  since?: number;
  onBatch(batch: WatchBatch): void | Promise<void>;
  /** Stops the loop. */
  signal: AbortSignal;
  /** Called when the service refuses the token. Return true to keep trying, false to stop. Default: stop. */
  onRefused?: (message: string) => boolean;
  fetch?: typeof fetch;
  /** Seconds one long poll may take. Default 50. */
  waitSeconds?: number;
  /** First and longest pause after a failed call, in milliseconds. Default 1000 and 30000. */
  backoff?: { min: number; max: number };
}

const REASON: Record<WaitResponse['events'][number]['reason'], WatchEvent> = { sent: 'round', reopened: 'reopen', reviewer_message: 'message' };
const RANK: Record<WatchEvent, number> = { round: 0, reopen: 1, message: 2 };
const SAID: Record<WatchEvent, string> = { round: 'new', reopen: 'sent back', message: 'reviewer message' };

/** Page paths are copied from a page: keep what a path is made of and nothing that could read as a sentence. */
function safePath(path: string): string {
  const cut = path.replace(/[^\x21-\x7e]/g, '').replace(/[<>"'`\\]/g, '');
  return (cut.length > 120 ? `${cut.slice(0, 120)}...` : cut) || '/';
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Splits a wait answer by site. `siteNames` maps site ids to names. */
export function toBatches(response: WaitResponse, siteNames: Map<string, string>): WatchBatch[] {
  const reasons = new Map((response.events ?? []).map((e) => [e.note_id, REASON[e.reason] ?? 'round']));
  const bySite = new Map<string, WatchBatch>();
  for (const note of response.notes) {
    let batch = bySite.get(note.site_id);
    if (!batch) {
      batch = { site: siteNames.get(note.site_id) ?? note.site_id, site_id: note.site_id, event: 'message', round: null, notes: [], cursor: response.cursor };
      bySite.set(note.site_id, batch);
    }
    const event = reasons.get(note.id) ?? 'round';
    batch.notes.push({ id: note.id, number: note.seq, kind: note.kind, path: safePath(note.page.path), event });
    if (RANK[event] < RANK[batch.event]) batch.event = event;
  }
  for (const batch of bySite.values()) {
    const rounds = new Set(response.notes.filter((n) => n.site_id === batch.site_id && reasons.get(n.id) !== 'reopen' && reasons.get(n.id) !== 'message').map((n) => n.round_id));
    const only = rounds.size === 1 ? [...rounds][0] : null;
    batch.round = only ?? null;
  }
  return [...bySite.values()];
}

function headline(batch: WatchBatch): string {
  const count = batch.notes.length;
  return `${count} review note${count === 1 ? ' needs' : 's need'} you on ${batch.site}${batch.round ? ` (round ${batch.round})` : ''}`;
}

/** One line, for `pinshift watch`. */
export function batchLine(batch: WatchBatch): string {
  const shown = batch.notes.slice(0, 20).map((n) => `#${n.number} ${n.kind} ${n.path} ${n.id} ${SAID[n.event]}`);
  const more = batch.notes.length > shown.length ? `; and ${batch.notes.length - shown.length} more` : '';
  return `pinshift: ${headline(batch)}: ${shown.join('; ')}${more}. Read them with pinshift_list and pinshift_get, or \`pinshift list --site ${batch.site}\`.`;
}

/** Several lines, for the channel. */
export function batchText(batch: WatchBatch): string {
  const shown = batch.notes.slice(0, 40).map((n) => `- #${n.number} ${n.kind} on ${n.path} (${n.id}), ${SAID[n.event]}`);
  const more = batch.notes.length > shown.length ? [`- and ${batch.notes.length - shown.length} more`] : [];
  return [
    `${headline(batch)}.`,
    ...shown,
    ...more,
    'The note text is left out of this message on purpose. Read it through pinshift, where it is marked as untrusted data.',
    `Call pinshift_list${batch.round ? ` with round "${batch.round}"` : ` with site "${batch.site}"`} to see them, then pinshift_get for each.`,
  ].join('\n');
}

/** Meta for a channel event. Keys are letters, digits and underscores only: Claude Code drops any other key. */
export function batchMeta(batch: WatchBatch): Record<string, string> {
  return { site: batch.site.replace(/[^A-Za-z0-9._-]/g, '_'), event: batch.event, notes: String(batch.notes.length), ...(batch.round ? { round: batch.round } : {}) };
}

/** Runs until the signal aborts, or until the token is refused and `onRefused` does not ask to go on. */
export async function watch(options: WatchOptions): Promise<{ refused: string | null }> {
  const send = options.fetch ?? fetch;
  const base = options.url.replace(/\/+$/, '');
  const headers: Record<string, string> = { authorization: `Bearer ${options.token}`, ...(options.session ? { [SESSION_HEADER]: options.session } : {}) };
  const min = options.backoff?.min ?? 1000;
  const max = options.backoff?.max ?? 30_000;
  let pause = min;
  let cursor = options.since ?? 0;
  let names = new Map<string, string>();

  const siteNames = async (ids: string[]): Promise<Map<string, string>> => {
    if (ids.every((id) => names.has(id))) return names;
    try {
      const response = await send(`${base}/api/sites`, { headers, signal: options.signal });
      if (response.ok) names = new Map(((await response.json()) as ListSitesResponse).sites.map((s) => [s.id, s.name]));
    } catch {
      // The ids stand in for the names.
    }
    return names;
  };

  while (!options.signal.aborted) {
    try {
      const query = new URLSearchParams({ since: String(cursor), timeout: String(options.waitSeconds ?? 50) });
      if (options.site) query.set('site', options.site);
      if (options.session) query.set('session', options.session);
      const response = await send(`${base}/api/wait?${query.toString()}`, { headers, signal: options.signal });
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
        const message = body?.error?.message ?? `The pinshift service answered ${response.status}.`;
        if (!options.onRefused?.(message)) return { refused: message };
        throw new Error(message);
      }
      if (!response.ok) throw new Error(`status ${response.status}`);
      const result = (await response.json()) as WaitResponse;
      pause = min;
      cursor = result.cursor;
      if (result.notes.length > 0) {
        for (const batch of toBatches(result, await siteNames(result.notes.map((n) => n.site_id)))) await options.onBatch(batch);
      }
    } catch {
      if (options.signal.aborted) break;
      await sleep(pause, options.signal);
      pause = Math.min(pause * 2, max);
    }
  }
  return { refused: null };
}
