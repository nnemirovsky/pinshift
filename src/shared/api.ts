// The HTTP surface of the service. One table of routes, with who may call each and what goes in and out.
// The overlay, the CLI, the stdio stand-in and the tests all build their requests from this file.

import type {
  Binding,
  Message,
  Note,
  NoteInput,
  NoteStatus,
  OpenThread,
  Round,
  SessionRef,
  Site,
  SiteAccess,
  SiteDelivery,
  SiteMode,
  CaptureMode,
  TokenInfo,
  TokenKind,
} from './types.ts';

/** Default listen address of `pinshift serve`. */
export const DEFAULT_PORT = 7467;

/** Auth: `Authorization: Bearer <token>`. Token prefixes say the kind: ps_r_ reviewer, ps_a_ agent, ps_x_ admin, ps_g_ gateway. */
export const TOKEN_PREFIX: Record<TokenKind, string> = { reviewer: 'ps_r_', agent: 'ps_a_', admin: 'ps_x_', gateway: 'ps_g_' };

/** Where a site's gateway answers, on the site's own address. The overlay loaded from here uses the browser's login, not a token. */
export const GATEWAY_PATH = '/_pinshift';

/**
 * What a gateway says on every call: the site (id or name), the page origin it serves (one of the site's origins), and
 * the name of the reviewer it signed in, percent-encoded. The service takes its word for all three.
 */
export const GATEWAY_HEADERS = { site: 'x-pinshift-site', origin: 'x-pinshift-origin', reviewer: 'x-pinshift-reviewer' } as const;

/**
 * Optional on every agent call: which session is calling, as `<provider>:<id>`, for example `t3:abc123`.
 * The stdio stand-in fills it from the environment, first match wins: PINSHIFT_SESSION, T3CODE_THREAD_ID (`t3:`),
 * CODECAST_SESSION_ID or CODECAST_CONVERSATION_ID (`codecast:`), CLAUDE_CODE_SESSION_ID (`claude:`). The apps come first because they run
 * Claude Code inside and so set its variable too.
 * It is the caller's word, not proof.
 */
export const SESSION_HEADER = 'x-pinshift-session';

/**
 * Routes. `:id` is a path parameter.
 *
 * Who may call:
 *   public    no token
 *   reviewer  a reviewer token of the note's site, or a gateway for one (an agent or admin token also passes)
 *   agent     an agent or admin token
 *   admin     an admin token
 */
export const ROUTES = {
  // public
  health: { method: 'GET', path: '/health', who: 'public' },
  /** The overlay bundle. Cacheable, CORS open, no cookies. */
  overlayScript: { method: 'GET', path: '/pinshift.js', who: 'public' },
  /** A screenshot. The id is an unguessable 128-bit value, which is the access check. */
  file: { method: 'GET', path: '/files/:id', who: 'public' },

  /**
   * Where a review link points: `/r/<link code>?to=<page url>`. Served by the service, so the cookie it
   * sets (`__Host-pinshift_reviewer`, HttpOnly, SameSite=Lax; without the prefix and Secure on plain
   * http for local development) is first party and out of reach of the reviewed page. It then redirects
   * to the page with a fresh page token in the fragment: `<page url>#pinshift=<token>`.
   * `to` must be on one of the site's origins.
   */
  reviewEntry: { method: 'GET', path: '/r/:code', who: 'public' },
  /** A new page token for a reviewer whose cookie is still good. Query: `site`, `to`. Redirects like reviewEntry. */
  reviewRenew: { method: 'GET', path: '/renew', who: 'public' },
  /**
   * The confirmation page for a production site: an HTML page that lists exactly what will be sent
   * (notes, messages, reopens) and to which session, with the session picker. Cookie auth.
   * It must refuse to be framed (`frame-ancestors 'none'`).
   */
  confirmPage: { method: 'GET', path: '/confirm/:id', who: 'public' },
  /** Confirms it. Cookie auth, a CSRF token from the page, and an Origin check. Form post. */
  confirmSubmit: { method: 'POST', path: '/confirm/:id', who: 'public' },

  // overlay (reviewer)
  /**
   * Everything the overlay needs on load. Query: `site`, `build` (the page's commit, may be empty), `threads` (1: also
   * the open T3 threads, which take a second or two to list). Not a route of its own, because a site's gateway passes
   * on only the routes it was built with.
   */
  bootstrap: { method: 'GET', path: '/api/overlay/bootstrap', who: 'reviewer' },
  /** Server-sent events for one site. Read with fetch, so the token travels in the header. Query: `site`. */
  events: { method: 'GET', path: '/api/events', who: 'reviewer' },
  createNote: { method: 'POST', path: '/api/notes', who: 'reviewer' },
  updateNote: { method: 'PATCH', path: '/api/notes/:id', who: 'reviewer' },
  /** Deletes a draft, drops a sent note. */
  deleteNote: { method: 'DELETE', path: '/api/notes/:id', who: 'reviewer' },
  /** Body is the image bytes. Query: `role`, `w`, `h`. Content-Type: image/png, image/jpeg or image/webp. */
  addScreenshot: { method: 'POST', path: '/api/notes/:id/screenshots', who: 'reviewer' },
  /** A reviewer message in a note's thread. */
  addMessage: { method: 'POST', path: '/api/notes/:id/messages', who: 'reviewer' },
  acceptNote: { method: 'POST', path: '/api/notes/:id/accept', who: 'reviewer' },
  reopenNote: { method: 'POST', path: '/api/notes/:id/reopen', who: 'reviewer' },
  /** Hands drafts over: draft -> open, picks the session, wakes it. */
  sendRound: { method: 'POST', path: '/api/rounds', who: 'reviewer' },

  // agent
  /** Query: `site`, `status` (comma list), `round`, `session` (`provider:id`), `path`, `build`, `mine` (1). */
  listNotes: { method: 'GET', path: '/api/notes', who: 'agent' },
  /** Query: `build`. */
  getNote: { method: 'GET', path: '/api/notes/:id', who: 'reviewer' },
  claimNote: { method: 'POST', path: '/api/notes/:id/claim', who: 'agent' },
  releaseNote: { method: 'POST', path: '/api/notes/:id/release', who: 'agent' },
  replyNote: { method: 'POST', path: '/api/notes/:id/reply', who: 'agent' },
  resolveNote: { method: 'POST', path: '/api/notes/:id/resolve', who: 'agent' },
  /**
   * Long poll. Query: `site`, `session`, `since` (cursor), `timeout` (seconds, at most 50).
   * With a session it returns the notes routed to it or claimed by it, and the unrouted ones only when `site` is given.
   */
  wait: { method: 'GET', path: '/api/wait', who: 'agent' },
  /** A session attaches itself to a site and gets a review link. */
  attach: { method: 'POST', path: '/api/attach', who: 'agent' },
  /** A review link that is not tied to a session (`pinshift link`). Body: CreateLinkRequest. */
  createLink: { method: 'POST', path: '/api/links', who: 'agent' },
  listSites: { method: 'GET', path: '/api/sites', who: 'agent' },
  listRounds: { method: 'GET', path: '/api/rounds', who: 'agent' },
  /** MCP, streamable HTTP, stateless, JSON answers. */
  mcp: { method: 'POST', path: '/mcp', who: 'agent' },

  // admin
  createSite: { method: 'POST', path: '/api/sites', who: 'admin' },
  updateSite: { method: 'PATCH', path: '/api/sites/:id', who: 'admin' },
  createToken: { method: 'POST', path: '/api/tokens', who: 'admin' },
  listTokens: { method: 'GET', path: '/api/tokens', who: 'admin' },
  revokeToken: { method: 'DELETE', path: '/api/tokens/:id', who: 'admin' },
} as const satisfies Record<string, { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; path: string; who: 'public' | 'reviewer' | 'agent' | 'admin' }>;

export type RouteName = keyof typeof ROUTES;

/** Every error is this shape, with a sentence that says what to do. */
export interface ApiError {
  error: { code: 'unauthorized' | 'forbidden' | 'not_found' | 'bad_request' | 'conflict' | 'too_large' | 'internal'; message: string };
}

export interface BootstrapResponse {
  site: Site;
  reviewer: { name: string };
  /** Whether what the reviewer sends waits for a confirmation on the service's own page (a production site opened by a review link). */
  confirm: boolean;
  /** When the page token stops working, so the overlay can renew it in time. */
  token_expires_at: string | null;
  /** Where the overlay sends the reviewer for a new page token: the reviewRenew address for this site, without `to`. */
  renew_url: string;
  /** Production sites: the confirmation page, when this reviewer has anything waiting. */
  confirm_url: string | null;
  /** Every note of the site that is not dropped. The overlay shows the ones for the page it is on. */
  notes: Note[];
  /** Sessions the reviewer can pick under "Deliver to". The first is the default. */
  bindings: Binding[];
  /** Where this reviewer's notes go when they pick nothing. Null with `new_thread`, and when they wait for whoever lists them. */
  default_target: SessionRef | null;
  /** Picking nothing starts a new T3 thread for the round. */
  new_thread: boolean;
  /** Open T3 threads the reviewer can pick too. Null when they were not asked for, or the site does not offer them. */
  threads: OpenThread[] | null;
  /** Cursor for the event stream. */
  cursor: number;
}

export type CreateNoteRequest = NoteInput;
export type UpdateNoteRequest = Partial<NoteInput>;
export interface NoteResponse {
  note: Note;
}

export interface AddMessageRequest {
  body: string;
}
export interface MessageResponse {
  note: Note;
  /** Null on a production site until the reviewer confirms: the message then sits in `note.pending`. */
  message: Message | null;
  /** Production sites: open this in a new tab, from the click, to confirm. */
  confirm_url: string | null;
}

export interface ReopenRequest {
  /** Why it is not right yet. Lands in the thread. */
  comment: string;
}

export interface SendRoundRequest {
  site: string;
  note_ids: string[];
  /** The session the reviewer picked. Omitted: the service routes it. */
  target?: SessionRef | null;
}
export interface SendRoundResponse {
  /** Null on a production site until the reviewer confirms: the notes stay drafts with a `send` in `pending`. */
  round: Round | null;
  notes: Note[];
  /** Production sites: open this in a new tab, from the click, to confirm. */
  confirm_url: string | null;
}

export interface ListNotesResponse {
  notes: Note[];
  cursor: number;
}

export interface ClaimRequest {
  session?: SessionRef;
}
export interface ReplyRequest {
  body: string;
  session?: SessionRef;
}
export interface ResolveRequest {
  summary: string;
  commit?: string | null;
  session?: SessionRef;
}

export interface WaitResponse {
  /** True when nothing happened before the timeout. */
  timed_out: boolean;
  /** Notes that changed in a way the session should act on: newly open, reopened, or a reviewer message. */
  notes: Note[];
  /** Why each note of `notes` is here, in the same order. */
  events: Array<{ note_id: string; reason: 'sent' | 'reopened' | 'reviewer_message' }>;
  cursor: number;
}

export interface AttachRequest {
  /** Site id or name. With `origin` and no such site, an admin token creates it. */
  site: string;
  session: SessionRef;
  /** Page the review link should open, for example the staging URL of the branch. */
  url?: string;
  /** Origin to create the site with when it does not exist yet (admin tokens only). */
  origin?: string;
  branch?: string | null;
  commit?: string | null;
  /** Reviewer name written on the notes made through this link. */
  reviewer?: string;
}
export interface AttachResponse {
  binding: Binding;
  site: Site;
  /** Open this in the browser to review: a reviewEntry address on the service, or the site's own sign-in address when its access is `login`. */
  review_link: string;
  /** The script tag the site needs, in case it is not there yet. */
  script_tag: string;
}

export interface CreateLinkRequest {
  /** Site id or name. */
  site: string;
  /** Page the link should open. It must be on one of the site's origins. */
  url?: string;
  /** Reviewer name written on the notes made through this link. */
  reviewer?: string;
}
export interface CreateLinkResponse {
  review_link: string;
  site: Site;
}

/** deleteNote: the dropped note, or null when a draft was removed. */
export interface DeleteNoteResponse {
  note: Note | null;
}
export interface ListSitesResponse {
  sites: Site[];
}
export interface ListRoundsResponse {
  rounds: Round[];
}
export interface ListTokensResponse {
  tokens: TokenInfo[];
}
/** health */
export interface HealthResponse {
  ok: true;
  version: string;
  /** Whether the overlay bundle is built and `/pinshift.js` can serve it. */
  overlay: boolean;
}

/** updateSite: every field is optional, only the ones given change. */
export type UpdateSiteRequest = Partial<CreateSiteRequest>;

export interface CreateSiteRequest {
  name: string;
  origins: string[];
  repo?: string | null;
  /** Default `staging`. */
  mode?: SiteMode;
  /** Default follows the mode. */
  capture?: CaptureMode;
  /** Default `login`, or `link` when every origin is on this machine. */
  access?: SiteAccess;
  /** Default `session`. `t3` needs `repo` and the T3 adapter. */
  deliver?: SiteDelivery;
  /** Default: the default branch of the repository's `origin`. */
  t3_base?: string | null;
  /** Default false. */
  t3_threads?: boolean;
}
export interface SiteResponse {
  site: Site;
  script_tag: string;
}

export interface CreateTokenRequest {
  kind: TokenKind;
  name: string;
  site?: string | null;
}
export interface CreateTokenResponse {
  token: TokenInfo;
  /** Shown once. Only its hash is stored. */
  secret: string;
}

/** One line of the event stream: `event: <type>` and `data: <json of this>`. `id` is the cursor. */
export type ServerEvent =
  | { id: number; type: 'note.created' | 'note.updated'; site_id: string; note: Note; reason: EventReason }
  | { id: number; type: 'note.deleted'; site_id: string; note_id: string; reason: 'deleted' }
  | { id: number; type: 'round.sent'; site_id: string; round: Round; reason: 'sent' };

export type EventReason =
  | 'created'
  | 'edited'
  | 'sent'
  | 'claimed'
  | 'released'
  | 'reply'
  | 'reviewer_message'
  | 'fixed'
  | 'accepted'
  | 'reopened'
  | 'dropped'
  | 'screenshot';

/** Which status changes are allowed, and by whom. */
export const TRANSITIONS: Record<NoteStatus, Partial<Record<NoteStatus, 'reviewer' | 'agent'>>> = {
  draft: { open: 'reviewer' },
  open: { claimed: 'agent', fixed: 'agent', dropped: 'reviewer' },
  claimed: { open: 'agent', fixed: 'agent', dropped: 'reviewer' },
  fixed: { accepted: 'reviewer', open: 'reviewer' },
  accepted: { open: 'reviewer' },
  dropped: {},
};

export function canTransition(from: NoteStatus, to: NoteStatus, by: 'reviewer' | 'agent'): boolean {
  return TRANSITIONS[from][to] === by;
}

/** `codecast:abc`, `t3:abc` or `claude:abc` to a SessionRef, null when it does not parse. */
export function parseSession(text: string | null | undefined): SessionRef | null {
  if (!text) return null;
  const at = text.indexOf(':');
  if (at <= 0 || at === text.length - 1) return null;
  const provider = text.slice(0, at);
  const id = text.slice(at + 1);
  if (provider !== 'codecast' && provider !== 't3' && provider !== 'claude' && provider !== 'other') return null;
  if (!/^[\x21-\x7e]{1,200}$/.test(id)) return null;
  return { provider, id, label: null };
}

export function formatSession(session: SessionRef): string {
  return `${session.provider}:${session.id}`;
}

/** For a session that attached to a site with a sign-in: which notes it will get. */
export function attachedGets(site: Site): string {
  return site.deliver === 't3'
    ? 'Each round on this site starts a new T3 Code thread, so notes come to this session only when the reviewer picks it under "Deliver to".'
    : 'Notes come to the session that attached last, unless the reviewer picks another.';
}

/** Limits the service enforces. */
export const LIMITS = {
  comment_chars: 8000,
  message_chars: 8000,
  text_edit_chars: 20000,
  style_edits: 60,
  also: 40,
  screenshot_bytes: 6 * 1024 * 1024,
  screenshots_per_note: 6,
  body_bytes: 512 * 1024,
  wait_seconds: 50,
} as const;
