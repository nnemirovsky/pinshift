// Calls to the pinshift service. The token travels in a header, never in a URL the page could log.

import type {
  ApiError,
  BootstrapResponse,
  MessageResponse,
  NoteResponse,
  SendRoundRequest,
  SendRoundResponse,
  ServerEvent,
} from '../shared/api.ts';
import type { Attachment, NoteInput, OpenThread } from '../shared/types.ts';

export class ApiFailure extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface Client {
  bootstrap(site: string, build: string | null): Promise<BootstrapResponse>;
  /** The open T3 threads of the site's project. */
  threads(site: string): Promise<OpenThread[]>;
  createNote(input: NoteInput): Promise<NoteResponse>;
  updateNote(id: string, patch: Partial<NoteInput>): Promise<NoteResponse>;
  deleteNote(id: string): Promise<void>;
  addScreenshot(id: string, image: Blob, role: Attachment['role'], w: number, h: number): Promise<NoteResponse>;
  addMessage(id: string, body: string): Promise<MessageResponse>;
  accept(id: string): Promise<NoteResponse>;
  reopen(id: string, comment: string): Promise<MessageResponse>;
  sendRound(request: SendRoundRequest): Promise<SendRoundResponse>;
  /** Resolves when the stream ends, rejects when it cannot start. */
  events(site: string, since: number, onEvent: (event: ServerEvent) => void, signal: AbortSignal): Promise<void>;
}

export function createClient(base: string, token: () => string | null, login: boolean): Client {
  /** Behind the site's gateway the browser's own cookie says who this is. On the service it is the token, and no cookie goes along. */
  const access = (): Record<string, string> => (login ? {} : { authorization: `Bearer ${token() ?? ''}` });
  const how: RequestInit = { credentials: login ? 'same-origin' : 'omit', redirect: login ? 'manual' : 'follow', cache: 'no-store', referrerPolicy: 'no-referrer' };
  /** A login that ran out is answered with a redirect to the sign-in page, which a script must not follow. */
  const checkLogin = (res: Response): void => {
    if (res.type === 'opaqueredirect') throw new ApiFailure(401, 'unauthorized', 'Your sign-in on this site ended.');
  };

  async function call<T>(method: string, path: string, opts: { query?: Record<string, string | null>; json?: unknown; blob?: Blob } = {}): Promise<T> {
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== null && v !== '') url.searchParams.set(k, v);
    const headers = access();
    let body: BodyInit | undefined;
    if (opts.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(opts.json);
    } else if (opts.blob) {
      headers['content-type'] = opts.blob.type || 'image/png';
      body = opts.blob;
    }
    let res: Response;
    try {
      res = await fetch(url, { ...how, method, headers, body });
    } catch {
      throw new ApiFailure(0, 'network', 'pinshift could not reach its service. Check your connection, then try again.');
    }
    checkLogin(res);
    if (res.status === 204) return undefined as T;
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      // Not JSON: handled below by status.
    }
    if (!res.ok) {
      const err = (parsed as ApiError | null)?.error;
      throw new ApiFailure(res.status, err?.code ?? 'internal', err?.message ?? `The pinshift service answered ${res.status}.`);
    }
    return parsed as T;
  }

  return {
    bootstrap: (site, build) => call('GET', '/api/overlay/bootstrap', { query: { site, build } }),
    threads: async (site) => (await call<BootstrapResponse>('GET', '/api/overlay/bootstrap', { query: { site, threads: '1' } })).threads ?? [],
    createNote: (input) => call('POST', '/api/notes', { json: input }),
    updateNote: (id, patch) => call('PATCH', `/api/notes/${encodeURIComponent(id)}`, { json: patch }),
    deleteNote: (id) => call('DELETE', `/api/notes/${encodeURIComponent(id)}`),
    addScreenshot: (id, image, role, w, h) => call('POST', `/api/notes/${encodeURIComponent(id)}/screenshots`, { query: { role, w: String(w), h: String(h) }, blob: image }),
    addMessage: (id, body) => call('POST', `/api/notes/${encodeURIComponent(id)}/messages`, { json: { body } }),
    accept: (id) => call('POST', `/api/notes/${encodeURIComponent(id)}/accept`, { json: {} }),
    reopen: (id, comment) => call('POST', `/api/notes/${encodeURIComponent(id)}/reopen`, { json: { comment } }),
    sendRound: (request) => call('POST', '/api/rounds', { json: request }),

    async events(site, since, onEvent, signal) {
      const url = new URL(base + '/api/events');
      url.searchParams.set('site', site);
      url.searchParams.set('since', String(since));
      const res = await fetch(url, {
        ...how,
        headers: { ...access(), accept: 'text/event-stream' },
        signal,
      });
      checkLogin(res);
      if (!res.ok || !res.body) throw new ApiFailure(res.status, 'events', `The event stream answered ${res.status}.`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
        for (let cut = buffer.indexOf('\n\n'); cut >= 0; cut = buffer.indexOf('\n\n')) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const data = block
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).replace(/^ /, ''))
            .join('\n');
          if (!data) continue;
          try {
            onEvent(JSON.parse(data) as ServerEvent);
          } catch {
            // A line that does not parse is skipped: the next bootstrap repairs any gap.
          }
        }
      }
    },
  };
}
