// What the service does, apart from HTTP: who may do what, the note lifecycle, routing, production confirmation.
// The HTTP routes, the MCP tools and the tests all go through this one class.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import { GATEWAY_PATH, LIMITS, canTransition, formatSession, parseSession } from '../shared/api.ts';
import type {
  AttachResponse,
  BootstrapResponse,
  CreateTokenResponse,
  ListNotesResponse,
  MessageResponse,
  NoteResponse,
  SendRoundResponse,
  ServerEvent,
  SiteResponse,
  WaitResponse,
} from '../shared/api.ts';
import type { Deliverer, PinshiftConfig, StartResult } from '../shared/config.ts';
import { ACTIVE_STATUSES } from '../shared/types.ts';
import type { Actor, Attachment, Binding, CaptureMode, Note, NoteInput, NoteStatus, OpenThread, Round, SessionRef, Site, SiteAccess, SiteDelivery, SiteMode, TokenInfo, TokenKind } from '../shared/types.ts';
import { ApiFailure, badRequest, conflict, forbidden, notFound, tooLarge, unauthorized } from './errors.ts';
import { codecastSessionOf, isAncestor, looksLikeCommit, originDefaultBranch, sameCommit } from './git.ts';
import type { Hub } from './hub.ts';
import { now, shortId } from './ids.ts';
import { renderNoteWake, renderRoundWake } from './render.ts';
import type { WakeText } from './render.ts';
import { publicToken } from './store.ts';
import type { ConfirmationRow, EventRow, PendingRow, Store, StoredToken } from './store.ts';
import { checkNoteContent, isDict, optionalString, originMatches, parseNoteInput, parseNotePatch, parseOrigin, parseSessionObject, requireString } from './validate.ts';
import { VERSION } from './version.ts';

/** Who is calling: the token, and the session the caller says it is (the SESSION_HEADER). */
export interface Auth {
  token: StoredToken;
  session: SessionRef | null;
  /** The gateway's address on the reviewed site (`https://example.com/_pinshift`) when the call came through one. */
  gateway: string | null;
}

/** A failure that is shown to a person as a small HTML page (the review link, renew and confirm routes). */
export class PageFailure extends Error {
  readonly status: number;
  readonly title: string;

  constructor(status: number, title: string, message: string) {
    super(message);
    this.name = 'PageFailure';
    this.status = status;
    this.title = title;
  }
}

export interface Redirect {
  location: string;
  /** The reviewer cookie value to set, when a new session was made. */
  cookie: string | null;
}

export interface ConfirmItem {
  pending: PendingRow;
  note: Note;
}

export interface ConfirmView {
  confirmation: ConfirmationRow;
  site: Site;
  reviewer: string;
  items: ConfirmItem[];
  bindings: Binding[];
  /** Open T3 threads that are not among the bindings, when the site offers them. */
  threads: OpenThread[];
  default_target: SessionRef | null;
  /** The site starts a T3 thread per round. `picked` when that is what happens unless the reviewer chooses otherwise. */
  new_thread: { picked: boolean } | null;
  csrf: string;
  state: string;
}

export interface ConfirmResult {
  site: Site;
  round: Round | null;
  sent_notes: number;
  messages: number;
  reopens: number;
  discarded: number;
  skipped: string[];
}

/** How long after its last wait a session still counts as listening: long enough for a watcher to ask again. */
const LISTEN_GRACE_MS = 20_000;
/** A session that has not called the service for this long is no longer offered to reviewers. */
const QUIET_AFTER_MS = 14 * 24 * 3600 * 1000;

const ALL_STATUSES: readonly NoteStatus[] = ['draft', 'open', 'claimed', 'fixed', 'accepted', 'dropped'];
const STAGING_TOKEN_MS = 30 * 24 * 3600 * 1000;
const PRODUCTION_TOKEN_MS = 8 * 3600 * 1000;
export const REVIEWER_SESSION_MS = 90 * 24 * 3600 * 1000;
const DELIVERY_TIMEOUT_MS = 30_000;
/** Listing T3 threads takes a second or two, and every open page asks. */
const THREADS_FRESH_MS = 10_000;

function sameSession(a: SessionRef | null, b: SessionRef | null): boolean {
  return !!a && !!b && a.provider === b.provider && a.id === b.id;
}

function withTimeout<T>(work: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(onTimeout()), ms);
    timer.unref();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** PNG, JPEG or WebP by their first bytes, null for anything else. */
export function sniffImage(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return null;
}

export interface CoreDeps {
  store: Store;
  hub: Hub;
  config: PinshiftConfig;
  deliverer: Deliverer;
  log: (line: string) => void;
}

export class Core {
  readonly store: Store;
  readonly hub: Hub;
  readonly config: PinshiftConfig;
  private readonly deliverer: Deliverer;
  private readonly log: (line: string) => void;
  private readonly filesDir: string;
  private queued: EventRow[] | null = null;
  private readonly waiters = new Set<() => void>();
  private closed = false;
  private readonly threadLists = new Map<string, { at: number; list: Promise<OpenThread[]> }>();

  constructor(deps: CoreDeps) {
    this.store = deps.store;
    this.hub = deps.hub;
    this.config = deps.config;
    this.deliverer = deps.deliverer;
    this.log = deps.log;
    this.filesDir = join(deps.config.data_dir, 'files');
  }

  /** Ends every long poll, so the server can close. */
  shutdown(): void {
    this.closed = true;
    for (const stop of [...this.waiters]) stop();
  }

  // ---------------------------------------------------------------- basics

  get publicUrl(): string {
    return this.config.public_url;
  }

  filePath(id: string): string {
    return join(this.filesDir, id);
  }

  scriptTag(site: Site): string {
    // A site with a sign-in needs a tag of its own only where it runs on this machine: there it is reviewed by link.
    const local = site.origins.find(isLoopback);
    return `<script src="${signsIn(site, local ?? null) ? GATEWAY_PATH : this.publicUrl}/pinshift.js" data-site="${site.id}" async></script>`;
  }

  /** The token behind a bearer value. Throws 401 with a sentence for a missing, unknown or expired one. */
  authenticate(bearer: string | null, sessionHeader: string | null): Auth {
    if (!bearer) throw unauthorized('This needs a token. Send it as "Authorization: Bearer <token>".');
    const token = this.store.findTokenBySecret(bearer);
    if (!token) throw unauthorized('This token is not known, or it was revoked. Open the review link again, or use a current token.');
    if (token.expires_at && token.expires_at <= now()) throw unauthorized('This page token expired. Open the review link again to get a new one.');
    return { token, session: parseSession(sessionHeader), gateway: null };
  }

  /**
   * What a gateway's call may do: exactly what a reviewer of the named site may. The gateway signed the person in, so
   * nothing here waits for a second confirmation, and addresses in the answers stay on the reviewed site.
   */
  throughGateway(auth: Auth, headers: { site: string | null; origin: string | null; reviewer: string | null }): Auth {
    const site = this.siteFor(auth, headers.site);
    const origin = headers.origin ? safeOrigin(headers.origin) : null;
    if (!origin) throw badRequest('A gateway has to name the page origin it serves.');
    if (!site.origins.some((o) => originMatches(o, origin))) {
      throw forbidden(`${origin} is not one of the origins of the site "${site.name}". Add it with \`pinshift site set ${site.name} --add-origin ${origin}\`.`);
    }
    // A site on review links may rely on their confirmation page, which a gateway does without.
    if (site.access !== 'login') throw forbidden(`The site "${site.name}" is reviewed by link, not through a gateway. Change that with \`pinshift site set ${site.name} --access login\`.`);
    let name = '';
    try {
      name = decodeURIComponent(headers.reviewer ?? '').trim().slice(0, 120);
    } catch {
      // Not percent-encoding: refused below like a missing name.
    }
    if (!name) throw badRequest('A gateway has to name the reviewer it signed in.');
    return {
      token: { ...auth.token, kind: 'reviewer', name, site_id: site.id, binding_id: null, reviewer_session_id: null },
      session: null,
      gateway: `${origin}${GATEWAY_PATH}`,
    };
  }

  private emit(siteId: string, type: EventRow['type'], reason: EventRow['reason'], noteId: string | null, roundId: string | null = null): void {
    const row = this.store.appendEvent({ site_id: siteId, type, reason, note_id: noteId, round_id: roundId });
    if (this.queued) this.queued.push(row);
    else this.hub.publish(row);
  }

  /** One transaction. Events made inside are published only after it commits. */
  private atomic<T>(work: () => T): T {
    if (this.queued) return work();
    this.queued = [];
    let events: EventRow[] = [];
    try {
      const result = this.store.transaction(work);
      events = this.queued;
      return result;
    } finally {
      this.queued = null;
      for (const row of events) this.hub.publish(row);
    }
  }

  private seesDrafts(auth: Auth, agentView: boolean): boolean {
    return !agentView && (auth.token.kind === 'reviewer' || auth.token.kind === 'admin');
  }

  private siteOrThrow(idOrName: string): Site {
    const site = this.store.findSite(idOrName);
    if (!site) throw notFound(`There is no site "${idOrName}". List the sites with \`pinshift site ls\`.`);
    return site;
  }

  /** The site a call is about: a site-bound token names it by itself, any other token has to say. */
  private siteFor(auth: Auth, param: string | null | undefined): Site {
    if (auth.token.site_id) {
      const own = this.store.getSite(auth.token.site_id);
      if (!own) throw notFound('The site this token belongs to no longer exists.');
      if (param && param !== own.id && param !== own.name) throw forbidden(`This token belongs to the site "${own.name}" and cannot reach another one.`);
      return own;
    }
    if (!param) throw badRequest('Say which site: add the `site` parameter with a site id or name.');
    return this.siteOrThrow(param);
  }

  private loadNote(auth: Auth, id: string, agentView: boolean): { note: Note; site: Site } {
    const note = this.store.getNote(id);
    const missing = notFound(`There is no note "${id}".`);
    if (!note) throw missing;
    if (auth.token.site_id && auth.token.site_id !== note.site_id) throw missing;
    if (note.status === 'draft' && !this.seesDrafts(auth, agentView)) throw missing;
    const site = this.store.getSite(note.site_id);
    if (!site) throw missing;
    return { note, site };
  }

  private async deployedOf(note: Note, site: Site, build: string | null): Promise<boolean | null> {
    if (note.status !== 'fixed' || !note.fix?.commit || !build) return null;
    if (sameCommit(note.fix.commit, build)) return true;
    if (!site.repo) return null;
    return isAncestor(site.repo, note.fix.commit, build);
  }

  /** The note as this caller may see it: pending items only for the reviewer who made them, `deployed` when a build is named. */
  private async view(note: Note, site: Site, auth: Auth, build: string | null, agentView: boolean): Promise<Note> {
    const sessionId = !agentView && auth.token.kind === 'reviewer' ? auth.token.reviewer_session_id : null;
    const pending = sessionId ? this.store.pendingForNote(sessionId, note.id).map((p) => ({ id: p.id, kind: p.kind, body: p.body, created_at: p.created_at })) : [];
    const attachments = auth.gateway ? note.attachments.map((a) => this.fileFor(auth, a)) : note.attachments;
    return { ...note, attachments, pending, deployed: await this.deployedOf(note, site, build) };
  }

  /** A reviewer behind a gateway reads files through it: the service itself is out of their browser's reach. */
  private fileFor(auth: Auth, attachment: Attachment): Attachment {
    return auth.gateway ? { ...attachment, url: `${auth.gateway}/files/${attachment.id}` } : attachment;
  }

  private async reload(id: string, site: Site, auth: Auth, agentView = false): Promise<Note> {
    const note = this.store.getNote(id);
    if (!note) throw notFound(`There is no note "${id}".`);
    return this.view(note, site, auth, null, agentView);
  }

  private sessionFrom(auth: Auth, value: unknown): SessionRef | null {
    if (typeof value === 'string') {
      const parsed = parseSession(value);
      if (!parsed) throw badRequest('session must look like "t3:<thread id>", "codecast:<session id>" or "claude:<session id>".');
      return parsed;
    }
    return parseSessionObject(value) ?? auth.session;
  }

  private needSession(session: SessionRef | null): SessionRef {
    if (!session) {
      throw badRequest('Say which session you are: pass `session` as "t3:<thread id>", "codecast:<session id>" or "claude:<session id>" (the stdio server and the CLI read it from the environment).');
    }
    return session;
  }

  /** Whether this call has to wait for the reviewer's confirmation on the service's own page. */
  private gated(auth: Auth, site: Site): boolean {
    return site.mode === 'production' && auth.token.kind === 'reviewer' && !auth.gateway;
  }

  private reviewerSession(auth: Auth): string {
    if (!auth.token.reviewer_session_id) {
      throw forbidden('On a production site this needs a token that came from a review link, so that it can be confirmed. Open the review link.');
    }
    return auth.token.reviewer_session_id;
  }

  private confirmUrl(confirmation: ConfirmationRow): string {
    return `${this.publicUrl}/confirm/${confirmation.id}`;
  }

  // ---------------------------------------------------------------- waking sessions

  /** Sessions with a wait open right now, and when each last had one. */
  private onLine = new Map<string, { open: number; last: number }>();

  private hear(session: SessionRef, opened: 1 | 0 | -1): void {
    const key = formatSession(session);
    const entry = this.onLine.get(key) ?? { open: 0, last: 0 };
    entry.open = Math.max(0, entry.open + opened);
    entry.last = Date.now();
    this.onLine.set(key, entry);
    if (this.onLine.size > 2000) {
      for (const [k, v] of this.onLine) if (v.open === 0 && Date.now() - v.last > LISTEN_GRACE_MS) this.onLine.delete(k);
    }
  }

  /** True while the session holds a wait, or had one moments ago: a watcher asks again as soon as it is answered. */
  private listening(session: SessionRef): boolean {
    const entry = this.onLine.get(formatSession(session));
    return !!entry && (entry.open > 0 || Date.now() - entry.last < LISTEN_GRACE_MS);
  }

  private async send(target: SessionRef, text: WakeText, clientId: string): Promise<Round['delivery']> {
    if (target.provider === 'claude') {
      // Nothing can push into a plain Claude Code session: its monitor, its channel or `pinshift wait` pulls.
      // What the reviewer can be told is whether one of those is on the line right now.
      const name = target.label ? `Claude Code session ${target.label}` : 'Claude Code session';
      return this.listening(target)
        ? { status: 'sent', detail: `The ${name} is listening and has them.` }
        : { status: 'none', detail: `The ${name} is not listening right now. It sees the notes when it next checks.` };
    }
    if (!this.deliverer.supports(target.provider)) {
      return {
        status: 'none',
        detail:
          target.provider === 'other'
            ? `${formatSession(target)} has no wake-up adapter. Its agent sees the notes the next time it lists them.`
            : `No ${target.provider} adapter is configured, so ${formatSession(target)} was not woken. The notes wait until the agent lists them.`,
      };
    }
    try {
      const result = await withTimeout(
        this.deliverer.deliver({ target, title: text.title, body: text.body, files: [], client_id: clientId }),
        DELIVERY_TIMEOUT_MS,
        () => ({ ok: false, detail: `The ${target.provider} adapter did not answer in ${DELIVERY_TIMEOUT_MS / 1000} seconds. The notes are saved.` }),
      );
      return { status: result.ok ? 'sent' : 'failed', detail: result.detail };
    } catch {
      return { status: 'failed', detail: `The ${target.provider} adapter failed. The notes are saved; the agent sees them when it lists them.` };
    }
  }

  private async wakeForNote(site: Site, note: Note, what: 'message' | 'reopen', clientId: string): Promise<void> {
    if (!note.target) return;
    const delivery = await this.send(note.target, renderNoteWake(site, note, what), clientId);
    this.log(`wake ${what} note=${note.id} target=${formatSession(note.target)} ${delivery.status}`);
  }

  // ---------------------------------------------------------------- routing

  private bindingOfAuth(auth: Auth, site: Site): Binding | null {
    let bindingId = auth.token.binding_id;
    if (!bindingId && auth.token.reviewer_session_id) bindingId = this.store.getGrant(auth.token.reviewer_session_id, site.id)?.binding_id ?? null;
    if (!bindingId) return null;
    const binding = this.store.getBinding(bindingId);
    return binding && binding.site_id === site.id ? binding : null;
  }

  /**
   * The sessions a reviewer is offered for a site: only ones that attached themselves to it, and of
   * those only the ones still heard from. `keep` is the session of the review link, which stays.
   */
  private offered(siteId: string, keep: Binding | null = null): Binding[] {
    const since = Date.now() - QUIET_AFTER_MS;
    return this.store.listBindings(siteId).filter((b) => b.id === keep?.id || Date.parse(b.last_seen_at) >= since);
  }

  /** Picks the session, in the documented order. `linked` is the binding of the review link, when there is one. */
  private async route(site: Site, explicit: SessionRef | null, linked: Binding | null, build: string | null): Promise<{ target: SessionRef | null; routed_by: Round['routed_by'] }> {
    if (explicit) return { target: explicit, routed_by: 'reviewer' };
    if (linked) return { target: linked.session, routed_by: 'link' };
    // Before the commit rules: they would hand the round to a session that has other work in its context.
    if (site.deliver === 't3') return { target: null, routed_by: 'site' };
    const bindings = this.offered(site.id);
    if (build) {
      const byCommit = bindings.find((b) => sameCommit(b.commit, build));
      if (byCommit) return { target: byCommit.session, routed_by: 'commit' };
      if (site.repo && looksLikeCommit(build)) {
        const session = await codecastSessionOf(site.repo, build);
        if (session) {
          const known = bindings.find((b) => b.session.provider === 'codecast' && b.session.id === session);
          return { target: known?.session ?? { provider: 'codecast', id: session, label: null }, routed_by: 'commit' };
        }
      }
    }
    const latest = bindings[0];
    if (latest) return { target: latest.session, routed_by: 'latest' };
    return { target: null, routed_by: 'none' };
  }

  private buildOf(notes: Note[]): string | null {
    for (const note of notes) if (note.page.build) return note.page.build;
    return null;
  }

  /** The open T3 threads of the site's project. None when the site does not offer them or T3 does not answer. */
  private openThreads(site: Site): Promise<OpenThread[]> {
    const { t3 } = this.deliverer;
    const { repo } = site;
    if (!site.t3_threads || !repo || !t3) return Promise.resolve([]);
    const known = this.threadLists.get(repo);
    if (known && Date.now() - known.at < THREADS_FRESH_MS) return known.list;
    const list = t3.threads(repo).then(
      (result) => {
        if (result.ok) return result.threads;
        this.log(`threads site=${site.name} ${result.detail}`);
        return [];
      },
      () => [],
    );
    this.threadLists.set(repo, { at: Date.now(), list });
    return list;
  }

  /** The explicit target has to be a session the site offers: a page cannot name an arbitrary session. */
  private async explicitTarget(site: Site, value: unknown): Promise<SessionRef | null> {
    const session = parseSessionObject(value, 'target');
    if (!session) return null;
    const binding = this.store.findBinding(site.id, session);
    if (!binding && session.provider === 't3' && site.t3_threads) {
      const open = (await this.openThreads(site)).find((t) => sameSession(t.session, session));
      if (open?.waiting) throw conflict(`The T3 thread "${open.session.label ?? open.session.id}" waits for an answer and would take the notes as that answer. Answer it first, or pick another.`);
      if (open) return open.session;
      throw badRequest('That T3 thread is not open any more. Pick another under "Deliver to".');
    }
    if (!binding) throw badRequest(`${formatSession(session)} is not attached to the site "${site.name}". Pick one of the sessions the site lists, or let the service route the round.`);
    return binding.session;
  }

  // ---------------------------------------------------------------- overlay (reviewer)

  async bootstrap(auth: Auth, siteParam: string | null, build: string | null, withThreads = false): Promise<BootstrapResponse> {
    const site = this.siteFor(auth, siteParam);
    const drafts = this.seesDrafts(auth, false);
    const statuses = ALL_STATUSES.filter((s) => s !== 'dropped' && (drafts || s !== 'draft'));
    const notes = await Promise.all(this.store.listNotes({ site_id: site.id, statuses }).map((n) => this.view(n, site, auth, build, false)));
    const linkedHere = this.bindingOfAuth(auth, site);
    const bindings = this.offered(site.id, linkedHere);
    const routed = await this.route(site, null, linkedHere, build);
    let confirmUrl: string | null = null;
    if (auth.token.reviewer_session_id) {
      const open = this.store.findOpenConfirmation(auth.token.reviewer_session_id, site.id);
      if (open && this.store.listPending(open.id).length > 0) confirmUrl = this.confirmUrl(open);
    }
    return {
      site,
      reviewer: { name: auth.token.name },
      confirm: this.gated(auth, site),
      token_expires_at: auth.token.expires_at,
      renew_url: auth.gateway ? `${auth.gateway}/` : `${this.publicUrl}/renew?site=${encodeURIComponent(site.id)}`,
      confirm_url: confirmUrl,
      notes,
      bindings,
      default_target: routed.target,
      new_thread: routed.routed_by === 'site',
      threads: withThreads && site.t3_threads ? await this.openThreads(site) : null,
      cursor: this.store.cursor(),
    };
  }

  async createNote(auth: Auth, siteParam: string | null, body: unknown): Promise<NoteResponse> {
    const site = this.siteFor(auth, siteParam);
    const input = parseNoteInput(body);
    const note = this.atomic(() => {
      const made = this.store.insertNote(site.id, input, auth.token.name);
      this.emit(site.id, 'note.created', 'created', made.id);
      return made;
    });
    return { note: await this.view(note, site, auth, null, false) };
  }

  async updateNote(auth: Auth, id: string, body: unknown): Promise<NoteResponse> {
    const { note, site } = this.loadNote(auth, id, false);
    if (note.status !== 'draft') {
      throw conflict(`Note #${note.seq} was already sent, so it cannot be edited. Add a message to its thread instead.`);
    }
    const patch = parseNotePatch(body);
    const merged: NoteInput = {
      kind: patch.kind ?? note.kind,
      comment: patch.comment ?? note.comment,
      page: patch.page ?? note.page,
      anchor: patch.anchor !== undefined ? patch.anchor : note.anchor,
      also: patch.also ?? note.also,
      region: patch.region !== undefined ? patch.region : note.region,
      text_edit: patch.text_edit !== undefined ? patch.text_edit : note.text_edit,
      style_edits: patch.style_edits ?? note.style_edits,
      layout_edit: patch.layout_edit !== undefined ? patch.layout_edit : note.layout_edit,
    };
    checkNoteContent(merged);
    this.atomic(() => {
      this.store.replaceNoteInput(id, merged);
      this.emit(site.id, 'note.updated', 'edited', id);
    });
    return { note: await this.reload(id, site, auth) };
  }

  /** A draft is removed, a note that was sent is dropped. Answers with the dropped note, or null when it is gone. */
  async deleteNote(auth: Auth, id: string): Promise<{ note: Note | null }> {
    const { note, site } = this.loadNote(auth, id, false);
    if (note.status === 'draft') {
      const files = this.atomic(() => {
        const removed = this.store.deleteNote(id);
        this.emit(site.id, 'note.deleted', 'deleted', id);
        return removed;
      });
      await Promise.all(files.map((file) => unlink(this.filePath(file)).catch(() => undefined)));
      return { note: null };
    }
    if (!canTransition(note.status, 'dropped', 'reviewer')) {
      throw conflict(`Note #${note.seq} is ${note.status} and cannot be withdrawn any more. ${note.status === 'fixed' ? 'Accept it or send it back.' : 'It stays as a record.'}`);
    }
    this.atomic(() => {
      this.store.setNoteState(id, { status: 'dropped', claimed_by: null, claimed_at: null });
      this.emit(site.id, 'note.updated', 'dropped', id);
    });
    return { note: await this.reload(id, site, auth) };
  }

  async addScreenshot(auth: Auth, id: string, query: { role: string | null; w: string | null; h: string | null }, contentType: string | null, bytes: Uint8Array): Promise<{ note: Note; attachment: Attachment }> {
    const { note, site } = this.loadNote(auth, id, false);
    if (note.status === 'dropped') throw conflict(`Note #${note.seq} was withdrawn, so nothing can be added to it.`);
    const role = query.role ?? 'element';
    if (role !== 'element' && role !== 'after' && role !== 'viewport') throw badRequest('role must be element, after or viewport.');
    const declared = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (declared !== 'image/png' && declared !== 'image/jpeg' && declared !== 'image/webp') {
      throw badRequest('Send the picture with Content-Type image/png, image/jpeg or image/webp.');
    }
    if (bytes.length === 0) throw badRequest('The request body is empty. Send the image bytes as the body.');
    if (bytes.length > LIMITS.screenshot_bytes) throw tooLarge(`A screenshot can be at most ${Math.floor(LIMITS.screenshot_bytes / 1024 / 1024)} MB. Send a smaller or more compressed picture.`);
    const mime = sniffImage(bytes);
    if (!mime) throw badRequest('The body is not a PNG, JPEG or WebP image.');
    if (this.store.countAttachments(id) >= LIMITS.screenshots_per_note) {
      throw conflict(`Note #${note.seq} already has ${LIMITS.screenshots_per_note} screenshots, which is the most a note can hold.`);
    }
    const w = Math.max(0, Math.min(100000, Math.round(Number(query.w) || 0)));
    const h = Math.max(0, Math.min(100000, Math.round(Number(query.h) || 0)));
    const attachment = this.store.addAttachment({ note_id: id, role, mime, w, h, bytes: bytes.length });
    await writeFile(this.filePath(attachment.id), bytes, { mode: 0o600 });
    this.emit(site.id, 'note.updated', 'screenshot', id);
    return { note: await this.reload(id, site, auth), attachment: this.fileFor(auth, attachment) };
  }

  async addMessage(auth: Auth, id: string, body: unknown): Promise<MessageResponse> {
    const { note, site } = this.loadNote(auth, id, false);
    const text = requireString(isDict(body) ? body.body : undefined, 'body', LIMITS.message_chars);
    if (note.status === 'draft') throw conflict(`Note #${note.seq} is still a draft. Edit its comment instead of adding a message.`);
    if (note.status === 'dropped') throw conflict(`Note #${note.seq} was withdrawn, so its thread is closed.`);
    if (this.gated(auth, site)) {
      const sessionId = this.reviewerSession(auth);
      const confirmation = this.atomic(() => {
        const open = this.store.openConfirmation(sessionId, site.id);
        this.store.addPending({ confirmation_id: open.id, note_id: id, kind: 'message', body: text });
        this.emit(site.id, 'note.updated', 'edited', id);
        return open;
      });
      return { note: await this.reload(id, site, auth), message: null, confirm_url: this.confirmUrl(confirmation) };
    }
    const message = this.applyMessage(note, site, auth.token.name, text);
    const fresh = await this.reload(id, site, auth);
    await this.wakeForNote(site, fresh, 'message', `msg:${message.id}`);
    return { note: fresh, message, confirm_url: null };
  }

  private applyMessage(note: Note, site: Site, reviewer: string, text: string) {
    return this.atomic(() => {
      const message = this.store.addMessage(note.id, { kind: 'reviewer', name: reviewer, session: null }, text);
      this.emit(site.id, 'note.updated', 'reviewer_message', note.id);
      return message;
    });
  }

  async acceptNote(auth: Auth, id: string): Promise<NoteResponse> {
    const { note, site } = this.loadNote(auth, id, false);
    if (!canTransition(note.status, 'accepted', 'reviewer')) {
      throw conflict(`Note #${note.seq} is ${note.status}. Only a fixed note can be accepted.`);
    }
    this.atomic(() => {
      this.store.setNoteState(id, { status: 'accepted' });
      this.emit(site.id, 'note.updated', 'accepted', id);
    });
    return { note: await this.reload(id, site, auth) };
  }

  async reopenNote(auth: Auth, id: string, body: unknown): Promise<MessageResponse> {
    const { note, site } = this.loadNote(auth, id, false);
    const comment = requireString(isDict(body) ? body.comment : undefined, 'comment', LIMITS.message_chars);
    if (note.status !== 'fixed' && note.status !== 'accepted') {
      throw conflict(`Note #${note.seq} is ${note.status}. Only a fixed or accepted note can be sent back.`);
    }
    if (this.gated(auth, site)) {
      const sessionId = this.reviewerSession(auth);
      const confirmation = this.atomic(() => {
        const open = this.store.openConfirmation(sessionId, site.id);
        for (const item of this.store.pendingForNote(sessionId, id)) if (item.kind === 'reopen') this.store.removePending(item.id);
        this.store.addPending({ confirmation_id: open.id, note_id: id, kind: 'reopen', body: comment });
        this.emit(site.id, 'note.updated', 'edited', id);
        return open;
      });
      return { note: await this.reload(id, site, auth), message: null, confirm_url: this.confirmUrl(confirmation) };
    }
    const message = this.applyReopen(note, site, auth.token.name, comment);
    const fresh = await this.reload(id, site, auth);
    await this.wakeForNote(site, fresh, 'reopen', `reopen:${id}:${fresh.reopened}`);
    return { note: fresh, message, confirm_url: null };
  }

  private applyReopen(note: Note, site: Site, reviewer: string, comment: string) {
    return this.atomic(() => {
      if (note.fix) {
        const earlier = `Sent back by the reviewer. The earlier fix${note.fix.commit ? ` (commit ${note.fix.commit})` : ''} said: ${note.fix.summary}`;
        this.store.addMessage(note.id, { kind: 'system', name: 'pinshift', session: note.fix.by }, earlier);
      }
      const message = this.store.addMessage(note.id, { kind: 'reviewer', name: reviewer, session: null }, comment);
      this.store.setNoteState(note.id, { status: 'open', claimed_by: null, claimed_at: null, fix: null, reopened: note.reopened + 1 });
      this.emit(site.id, 'note.updated', 'reopened', note.id);
      return message;
    });
  }

  async sendRound(auth: Auth, body: unknown): Promise<SendRoundResponse> {
    const request = isDict(body) ? body : {};
    const site = this.siteFor(auth, typeof request.site === 'string' ? request.site : null);
    if (!Array.isArray(request.note_ids) || request.note_ids.length === 0) throw badRequest('note_ids must list at least one draft note.');
    if (request.note_ids.length > 200) throw badRequest('A round can hold at most 200 notes. Send it in parts.');
    const ids = [...new Set(request.note_ids.map((id) => (typeof id === 'string' ? id : '')))];
    const notes: Note[] = [];
    for (const id of ids) {
      const note = id ? this.store.getNote(id) : null;
      if (!note || note.site_id !== site.id) throw notFound(`There is no note "${id}" on the site "${site.name}".`);
      if (note.status !== 'draft') throw conflict(`Note #${note.seq} is ${note.status}: it was already sent. Only drafts go into a round.`);
      notes.push(note);
    }
    const explicit = await this.explicitTarget(site, request.target);

    if (this.gated(auth, site)) {
      const sessionId = this.reviewerSession(auth);
      const confirmation = this.atomic(() => {
        const open = this.store.openConfirmation(sessionId, site.id);
        if (explicit) this.store.setConfirmationTarget(open.id, explicit);
        for (const note of notes) {
          if (this.store.pendingForNote(sessionId, note.id).some((p) => p.kind === 'send')) continue;
          this.store.addPending({ confirmation_id: open.id, note_id: note.id, kind: 'send', body: null });
          this.emit(site.id, 'note.updated', 'edited', note.id);
        }
        return open;
      });
      return { round: null, notes: await Promise.all(ids.map((id) => this.reload(id, site, auth))), confirm_url: this.confirmUrl(confirmation) };
    }

    const routed = await this.route(site, explicit, this.bindingOfAuth(auth, site), this.buildOf(notes));
    const round = this.atomic(() => {
      // Routing may have taken a while. A second send of the same notes must not start a second thread.
      const gone = notes.find((n) => this.store.getNote(n.id)?.status !== 'draft');
      if (gone) throw conflict(`Note #${gone.seq} was already sent. Only drafts go into a round.`);
      return this.createRound(site, notes, routed.target, routed.routed_by, auth.token.name);
    });
    const finished = await this.finishRound(site, round);
    return { round: finished, notes: await Promise.all(ids.map((id) => this.reload(id, site, auth))), confirm_url: null };
  }

  /** Inside a transaction: the drafts become open and the round is stored. Delivery comes after, in finishRound. */
  private createRound(site: Site, notes: Note[], target: SessionRef | null, routedBy: Round['routed_by'], sentBy: string): Round {
    const round: Round = {
      id: shortId('r', 8),
      site_id: site.id,
      note_ids: notes.map((n) => n.id),
      sent_by: sentBy,
      sent_at: now(),
      target,
      routed_by: routedBy,
      delivery: { status: 'none', detail: 'Sending.' },
    };
    this.store.insertRound(round);
    for (const note of notes) {
      this.store.setNoteState(note.id, { status: 'open', round_id: round.id, target });
      // Announced once the new thread is known: until then a session that waits on the site would take them as nobody's.
      if (routedBy !== 'site') this.emit(site.id, 'note.updated', 'sent', note.id);
    }
    return round;
  }

  /** Starts the thread of a round and makes it the session of its notes, so what comes later on them goes there. */
  private async startThread(site: Site, round: Round): Promise<Round> {
    const notes = round.note_ids.map((id) => this.store.getNote(id)).filter((n): n is Note => n !== null);
    const { t3 } = this.deliverer;
    let result: StartResult;
    if (!t3 || !site.repo || !site.t3_base) result = { ok: false, detail: 'This site starts a T3 thread for each round, but T3 is not set up on the service. The notes are saved.' };
    else {
      const text = renderRoundWake(site, round, notes, true);
      const unknown: StartResult = { ok: false, detail: 'T3 did not answer, so it is not known whether a thread was started. Look in T3 Code before you ask for the same thing again. The notes are saved.' };
      try {
        result = await withTimeout(t3.start({ project: site.repo, base: site.t3_base, title: text.title, body: text.body }), DELIVERY_TIMEOUT_MS, () => unknown);
      } catch {
        result = unknown;
      }
    }
    const target = result.ok ? result.session : null;
    this.atomic(() => {
      if (target) this.store.setRoundTarget(round.id, target);
      for (const id of round.note_ids) {
        // The new agent can be quicker than the command that started it, and may hold a note by now.
        if (target && !this.store.getNote(id)?.target) this.store.setNoteState(id, { target });
        this.emit(site.id, 'note.updated', 'sent', id);
      }
    });
    return { ...round, target, delivery: { status: result.ok ? 'sent' : 'failed', detail: result.detail } };
  }

  private async finishRound(site: Site, sent: Round): Promise<Round> {
    const round = sent.routed_by === 'site' ? await this.startThread(site, sent) : sent;
    let delivery: Round['delivery'];
    if (round.routed_by === 'site') delivery = round.delivery;
    else if (!round.target) {
      delivery = { status: 'none', detail: 'No session is attached to this site, so the notes wait in the inbox until an agent lists them.' };
    } else {
      const notes = round.note_ids.map((id) => this.store.getNote(id)).filter((n): n is Note => n !== null);
      delivery = await this.send(round.target, renderRoundWake(site, round, notes), round.id);
    }
    this.store.setRoundDelivery(round.id, delivery);
    this.emit(site.id, 'round.sent', 'sent', null, round.id);
    this.log(`round ${round.id} site=${site.name} notes=${round.note_ids.length} target=${round.target ? formatSession(round.target) : '-'} ${delivery.status}`);
    return { ...round, delivery };
  }

  // ---------------------------------------------------------------- agents

  private parseStatuses(text: string | null, drafts: boolean): NoteStatus[] {
    if (!text) return [...ACTIVE_STATUSES];
    const out: NoteStatus[] = [];
    for (const part of text.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (part === 'all') return ALL_STATUSES.filter((s) => drafts || s !== 'draft');
      if (!ALL_STATUSES.includes(part as NoteStatus)) throw badRequest(`"${part}" is not a status. Use open, claimed, fixed, accepted, dropped, or all.`);
      if (part === 'draft' && !drafts) continue;
      out.push(part as NoteStatus);
    }
    return out;
  }

  async listNotes(
    auth: Auth,
    query: { site?: string | null; status?: string | null; round?: string | null; session?: string | null; path?: string | null; build?: string | null; mine?: boolean },
    agentView: boolean,
  ): Promise<ListNotesResponse> {
    const site = auth.token.site_id || query.site ? this.siteFor(auth, query.site ?? null) : null;
    let session: SessionRef | null = null;
    if (query.session) {
      session = parseSession(query.session);
      if (!session) throw badRequest('session must look like "t3:<thread id>", "codecast:<session id>" or "claude:<session id>".');
    } else if (query.mine) {
      session = this.needSession(auth.session);
    }
    if (auth.session) this.store.touchBinding(auth.session, site?.id);
    const statuses = this.parseStatuses(query.status ?? null, this.seesDrafts(auth, agentView));
    let notes = this.store.listNotes({
      ...(site ? { site_id: site.id } : {}),
      statuses,
      ...(query.round ? { round_id: query.round } : {}),
      ...(query.path ? { path: query.path } : {}),
    });
    if (session) notes = notes.filter((n) => sameSession(n.target, session) || sameSession(n.claimed_by, session));
    const sites = new Map(this.store.listSites().map((s) => [s.id, s]));
    const out: Note[] = [];
    for (const note of notes) {
      const owner = sites.get(note.site_id);
      if (owner) out.push(await this.view(note, owner, auth, query.build ?? null, agentView));
    }
    return { notes: out, cursor: this.store.cursor() };
  }

  async getNote(auth: Auth, id: string, build: string | null, agentView: boolean): Promise<{ note: Note; site: Site }> {
    const { note, site } = this.loadNote(auth, id, agentView);
    return { note: await this.view(note, site, auth, build, agentView), site };
  }

  async claimNote(auth: Auth, id: string, bodySession: unknown): Promise<NoteResponse> {
    const session = this.needSession(this.sessionFrom(auth, bodySession));
    const { note, site } = this.loadNote(auth, id, true);
    this.store.touchBinding(session, site.id);
    if (note.status === 'claimed') {
      if (sameSession(note.claimed_by, session)) return { note: await this.view(note, site, auth, null, true) };
      throw conflict(
        `Note #${note.seq} is already claimed by ${note.claimed_by ? formatSession(note.claimed_by) : 'another session'}${note.claimed_at ? ` since ${note.claimed_at}` : ''}. Take another note, or ask that session to release it.`,
      );
    }
    if (!canTransition(note.status, 'claimed', 'agent')) throw conflict(`Note #${note.seq} is ${note.status}. Only an open note can be claimed.`);
    this.atomic(() => {
      // A round whose thread could not be started, or not for sure, belongs to whoever takes it up.
      const adopt = !note.target && note.round_id !== null && this.store.getRound(note.round_id)?.routed_by === 'site';
      this.store.setNoteState(id, { status: 'claimed', claimed_by: session, claimed_at: now(), ...(adopt ? { target: session } : {}) });
      this.emit(site.id, 'note.updated', 'claimed', id);
    });
    return { note: await this.reload(id, site, auth, true) };
  }

  async releaseNote(auth: Auth, id: string, bodySession: unknown): Promise<NoteResponse> {
    const session = this.needSession(this.sessionFrom(auth, bodySession));
    const { note, site } = this.loadNote(auth, id, true);
    if (note.status !== 'claimed') throw conflict(`Note #${note.seq} is ${note.status}, not claimed, so there is nothing to release.`);
    if (!sameSession(note.claimed_by, session)) {
      throw conflict(`Note #${note.seq} is claimed by ${note.claimed_by ? formatSession(note.claimed_by) : 'another session'}, not by you. Only that session can release it.`);
    }
    this.atomic(() => {
      this.store.setNoteState(id, { status: 'open', claimed_by: null, claimed_at: null });
      this.emit(site.id, 'note.updated', 'released', id);
    });
    return { note: await this.reload(id, site, auth, true) };
  }

  async replyNote(auth: Auth, id: string, body: unknown): Promise<{ note: Note; message: MessageResponse['message'] }> {
    const request = isDict(body) ? body : {};
    const text = requireString(request.body, 'body', LIMITS.message_chars);
    const session = this.sessionFrom(auth, request.session);
    const { note, site } = this.loadNote(auth, id, true);
    if (note.status === 'dropped') throw conflict(`Note #${note.seq} was withdrawn by the reviewer, so its thread is closed.`);
    if (session) this.store.touchBinding(session, site.id);
    const author: Actor = { kind: 'agent', name: session?.label ?? auth.token.name, session };
    const message = this.atomic(() => {
      const made = this.store.addMessage(id, author, text);
      this.emit(site.id, 'note.updated', 'reply', id);
      return made;
    });
    return { note: await this.reload(id, site, auth, true), message };
  }

  async resolveNote(auth: Auth, id: string, body: unknown): Promise<NoteResponse> {
    const request = isDict(body) ? body : {};
    const summary = requireString(request.summary, 'summary', LIMITS.message_chars);
    const commit = optionalString(request.commit, 'commit', 80);
    if (commit !== null && !looksLikeCommit(commit)) throw badRequest('commit must be a commit id: 7 to 40 hex characters. Leave it out when there is no commit.');
    const session = this.sessionFrom(auth, request.session);
    const { note, site } = this.loadNote(auth, id, true);
    if (note.status === 'claimed' && !sameSession(note.claimed_by, session)) {
      throw conflict(`Note #${note.seq} is claimed by ${note.claimed_by ? formatSession(note.claimed_by) : 'another session'}. Only that session can resolve it.`);
    }
    if (!canTransition(note.status, 'fixed', 'agent')) throw conflict(`Note #${note.seq} is ${note.status}. Only an open or claimed note can be resolved.`);
    if (session) this.store.touchBinding(session, site.id);
    this.atomic(() => {
      this.store.setNoteState(id, { status: 'fixed', fix: { commit, summary, by: session, at: now() } });
      this.emit(site.id, 'note.updated', 'fixed', id);
    });
    return { note: await this.reload(id, site, auth, true) };
  }

  /**
   * Whether an event is something `session` should act on, judged by how the note stands now.
   * With a session: a claimed note belongs to whoever claimed it, a routed one to its target, and a note
   * nobody was picked for counts only when the caller named the site it is on.
   */
  private relevant(row: EventRow, session: SessionRef | null, siteNamed: boolean, auth: Auth): Note | null {
    if (row.type !== 'note.updated' || !row.note_id) return null;
    if (row.reason !== 'sent' && row.reason !== 'reopened' && row.reason !== 'reviewer_message') return null;
    if (auth.token.site_id && auth.token.site_id !== row.site_id) return null;
    const note = this.store.getNote(row.note_id);
    if (!note) return null;
    if (row.reason === 'reviewer_message') {
      if (note.status !== 'open' && note.status !== 'claimed' && note.status !== 'fixed') return null;
    } else if (note.status !== 'open') return null;
    if (session) {
      if (note.claimed_by) return sameSession(note.claimed_by, session) ? note : null;
      if (note.target) return sameSession(note.target, session) ? note : null;
      return siteNamed ? note : null;
    }
    return note;
  }

  async wait(auth: Auth, query: { site?: string | null; session?: string | null; since?: number | null; timeout?: number | null }, signal?: AbortSignal): Promise<WaitResponse> {
    const site = auth.token.site_id || query.site ? this.siteFor(auth, query.site ?? null) : null;
    const siteNamed = !!query.site;
    let session = auth.session;
    if (query.session) {
      session = parseSession(query.session);
      if (!session) throw badRequest('session must look like "t3:<thread id>", "codecast:<session id>" or "claude:<session id>".');
    }
    if (session) this.store.touchBinding(session, site?.id);
    const since = query.since ?? 0;
    if (!Number.isInteger(since) || since < 0) throw badRequest('since must be a cursor: a whole number that an earlier answer gave you.');
    const timeout = Math.max(0, Math.min(LIMITS.wait_seconds, query.timeout ?? 25));

    type Reason = WaitResponse['events'][number]['reason'];
    const found = new Map<string, Reason>();
    // A cursor from before the database was replaced points past the end: start over from what there is.
    let cursor = Math.min(since, this.store.cursor());
    const take = (row: EventRow): void => {
      if (row.id > cursor) cursor = row.id;
      if (this.relevant(row, session, siteNamed, auth)) found.set(row.note_id as string, row.reason as Reason);
    };
    const answer = async (): Promise<WaitResponse> => {
      const notes: Note[] = [];
      const events: WaitResponse['events'] = [];
      for (const [id, reason] of found) {
        const note = this.store.getNote(id);
        const owner = note ? this.store.getSite(note.site_id) : null;
        if (!note || !owner || note.status === 'draft') continue;
        notes.push(await this.view(note, owner, auth, null, true));
        events.push({ note_id: id, reason });
      }
      return { timed_out: notes.length === 0, notes, events, cursor };
    };

    for (;;) {
      const rows = this.store.eventsAfter(site?.id ?? null, cursor);
      for (const row of rows) take(row);
      if (rows.length < 1000) break;
    }
    if (session) this.hear(session, 0);
    if (found.size > 0 || timeout === 0 || this.closed || signal?.aborted) return answer();

    // Nothing is awaited between the scan above and the subscription below, so no event falls in between.
    const listener = session;
    if (listener) this.hear(listener, 1);
    return new Promise<WaitResponse>((resolve) => {
      let done = false;
      let pause: NodeJS.Timeout | null = null;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (listener) this.hear(listener, -1);
        clearTimeout(timer);
        if (pause) clearTimeout(pause);
        unsubscribe();
        this.waiters.delete(finish);
        signal?.removeEventListener('abort', finish);
        void answer().then(resolve);
      };
      const timer = setTimeout(finish, timeout * 1000);
      const unsubscribe = this.hub.subscribe(site?.id ?? null, (row) => {
        take(row);
        // A short pause lets the other notes of the same round land in the same answer.
        if (found.size > 0 && !pause) pause = setTimeout(finish, 40);
      });
      this.waiters.add(finish);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }

  private reviewLink(site: Site, reviewer: string, bindingId: string | null, url: string | null): string {
    const page = url ? new URL(url) : null;
    const fixed = site.origins.filter((o) => !o.includes('*'));
    const origin = page?.origin ?? fixed.find((o) => signsIn(site, o)) ?? fixed[0] ?? null;
    if (signsIn(site, origin)) {
      // Not a secret: whoever opens it has to sign in. Which session the notes go to follows from the attachment.
      if (!origin) throw badRequest(`The site "${site.name}" has no fixed address. Give \`url\`, the page to review.`);
      return `${origin}${GATEWAY_PATH}/${page ? `?to=${encodeURIComponent(page.pathname + page.search + page.hash)}` : ''}`;
    }
    const { code } = this.store.createLink({ site_id: site.id, reviewer, binding_id: bindingId });
    return `${this.publicUrl}/r/${code}${url ? `?to=${encodeURIComponent(url)}` : ''}`;
  }

  /** Checks a page address against the site. An admin may add its origin on the way, anyone else is told how. */
  private pageUrl(auth: Auth, site: Site, value: unknown): { url: string | null; site: Site } {
    const url = optionalString(value, 'url', 2000);
    if (url === null) return { url: null, site };
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw badRequest('url is not an address. Give the full page address, for example https://staging.example.com/pricing.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw badRequest('url must be an http or https address.');
    if (site.origins.some((o) => originMatches(o, parsed.origin))) return { url, site };
    if (auth.token.kind !== 'admin') {
      throw badRequest(`${parsed.origin} is not one of the origins of the site "${site.name}". Add it first: \`pinshift site set ${site.name} --add-origin ${parsed.origin}\`.`);
    }
    const updated = this.store.updateSite(site.id, { origins: [...site.origins, parseOrigin(parsed.origin, 'url')] });
    return { url, site: updated ?? site };
  }

  async attach(auth: Auth, body: unknown): Promise<AttachResponse> {
    const request = isDict(body) ? body : {};
    const name = requireString(request.site, 'site', 120);
    const session = this.needSession(this.sessionFrom(auth, request.session));
    let site = auth.token.site_id ? this.siteFor(auth, name) : this.store.findSite(name);
    if (!site) {
      const origin = typeof request.origin === 'string' ? request.origin : typeof request.url === 'string' ? safeOrigin(request.url) : null;
      if (auth.token.kind !== 'admin' || !origin) {
        throw notFound(`There is no site "${name}". Create it first: \`pinshift site add ${name} --origin https://staging.example.com\`.`);
      }
      site = this.store.createSite({ name: this.siteName(name), origins: [parseOrigin(origin, 'origin')], repo: null, mode: 'staging', capture: 'element', access: 'link', deliver: 'session', t3_base: null, t3_threads: false });
    }
    const page = this.pageUrl(auth, site, request.url);
    site = page.site;
    const branch = optionalString(request.branch, 'branch', 200);
    const commit = optionalString(request.commit, 'commit', 80);
    if (commit !== null && !looksLikeCommit(commit)) throw badRequest('commit must be a commit id: 7 to 40 hex characters.');
    const reviewer = optionalString(request.reviewer, 'reviewer', 120) ?? 'reviewer';
    const binding = this.store.upsertBinding({ site_id: site.id, session, branch, commit });
    return { binding, site, review_link: this.reviewLink(site, reviewer, binding.id, page.url), script_tag: this.scriptTag(site) };
  }

  /** A review link that is not tied to a session. */
  async createLink(auth: Auth, body: unknown): Promise<{ review_link: string; site: Site }> {
    const request = isDict(body) ? body : {};
    const site = this.siteFor(auth, requireString(request.site, 'site', 120));
    const page = this.pageUrl(auth, site, request.url);
    const reviewer = optionalString(request.reviewer, 'reviewer', 120) ?? 'reviewer';
    return { review_link: this.reviewLink(page.site, reviewer, null, page.url), site: page.site };
  }

  listSites(auth: Auth): { sites: Site[] } {
    const sites = this.store.listSites();
    return { sites: auth.token.site_id ? sites.filter((s) => s.id === auth.token.site_id) : sites };
  }

  listRounds(auth: Auth, siteParam: string | null): { rounds: Round[] } {
    const site = auth.token.site_id || siteParam ? this.siteFor(auth, siteParam) : null;
    return { rounds: this.store.listRounds(site?.id ?? null) };
  }

  // ---------------------------------------------------------------- admin

  private siteName(value: unknown): string {
    const name = requireString(value, 'name', 80).trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw badRequest('A site name is letters, digits, dots, dashes and underscores, starting with a letter or digit.');
    return name;
  }

  private parseOrigins(value: unknown): string[] {
    if (!Array.isArray(value) || value.length === 0) throw badRequest('origins must list at least one origin, for example ["https://staging.example.com"].');
    if (value.length > 50) throw badRequest('A site can have at most 50 origins.');
    return [...new Set(value.map((o, i) => parseOrigin(o, `origins[${i}]`)))];
  }

  private parseMode(value: unknown): SiteMode | undefined {
    if (value === undefined || value === null) return undefined;
    if (value !== 'staging' && value !== 'production') throw badRequest('mode must be staging or production.');
    return value;
  }

  private parseCapture(value: unknown): CaptureMode | undefined {
    if (value === undefined || value === null) return undefined;
    if (value !== 'element' && value !== 'off') throw badRequest('capture must be element or off.');
    return value;
  }

  private parseAccess(value: unknown): SiteAccess | undefined {
    if (value === undefined || value === null) return undefined;
    if (value !== 'login' && value !== 'link') throw badRequest('access must be login or link.');
    return value;
  }

  /** Where the site's notes go by default. T3 is asked at once, so that a wrong path shows up here and not at the first round. */
  private async parseDelivery(request: Record<string, unknown>, repo: string | null, current: Site | null): Promise<Pick<Site, 'deliver' | 't3_base' | 't3_threads'>> {
    const { deliver = current?.deliver ?? 'session', t3_threads: threads = current?.t3_threads ?? false } = request;
    if (deliver !== 'session' && deliver !== 't3') throw badRequest('deliver must be session or t3.');
    if (typeof threads !== 'boolean') throw badRequest('t3_threads must be true or false.');
    let base = 't3_base' in request ? optionalString(request.t3_base, 't3_base', 200) : (current?.t3_base ?? null);
    // It becomes an argument of a command, so it must not look like an option.
    if (base !== null && (!/^[A-Za-z0-9][A-Za-z0-9._/@+-]*$/.test(base) || base.includes('..'))) throw badRequest('t3_base must be a branch, a tag or a commit, for example origin/main.');
    const settled = { deliver: deliver as SiteDelivery, t3_base: base, t3_threads: threads };
    if ((deliver !== 't3' && !threads) || !['deliver', 't3_base', 't3_threads', 'repo'].some((key) => key in request)) return settled;

    if (!repo || !isAbsolute(repo)) throw badRequest('Notes can only go to T3 threads when the site has a repo: the full path of the project in T3 Code. Set it with --repo.');
    const { t3 } = this.deliverer;
    if (!t3) throw badRequest('The service has no T3 adapter. Add "t3": {} under "adapters" in its config file and restart it, see docs/t3.md.');
    if (deliver === 't3' && !base) {
      base = await originDefaultBranch(repo);
      if (!base) throw badRequest(`The default branch of ${repo} could not be read. Say what a new thread starts from with --t3-base, for example --t3-base main.`);
    }
    const asked = await t3.threads(repo);
    if (!asked.ok) throw badRequest(asked.detail);
    return { ...settled, t3_base: base };
  }

  async createSite(body: unknown): Promise<SiteResponse> {
    const request = isDict(body) ? body : {};
    const name = this.siteName(request.name);
    if (this.store.findSite(name)) throw conflict(`A site named "${name}" already exists. Pick another name, or change that one.`);
    const mode = this.parseMode(request.mode) ?? 'staging';
    const capture = this.parseCapture(request.capture) ?? (mode === 'production' ? 'off' : 'element');
    const origins = this.parseOrigins(request.origins);
    const access = this.parseAccess(request.access) ?? (origins.every(isLoopback) ? 'link' : 'login');
    const repo = optionalString(request.repo, 'repo', 1000);
    const site = this.store.createSite({ name, origins, repo, mode, capture, access, ...(await this.parseDelivery(request, repo, null)) });
    return { site, script_tag: this.scriptTag(site) };
  }

  async updateSite(id: string, body: unknown): Promise<SiteResponse> {
    const request = isDict(body) ? body : {};
    const current = this.siteOrThrow(id);
    const patch: Parameters<Store['updateSite']>[1] = {};
    if ('name' in request) {
      const name = this.siteName(request.name);
      const other = this.store.findSite(name);
      if (other && other.id !== current.id) throw conflict(`A site named "${name}" already exists.`);
      patch.name = name;
    }
    if ('origins' in request) patch.origins = this.parseOrigins(request.origins);
    if ('repo' in request) patch.repo = optionalString(request.repo, 'repo', 1000);
    const mode = this.parseMode(request.mode);
    if (mode) patch.mode = mode;
    const capture = this.parseCapture(request.capture);
    const access = this.parseAccess(request.access);
    if (access) patch.access = access;
    if (capture) patch.capture = capture;
    // Turning a site into production also turns its screenshots off, unless the same call says otherwise.
    else if (mode === 'production' && current.mode !== 'production') patch.capture = 'off';
    Object.assign(patch, await this.parseDelivery(request, patch.repo !== undefined ? patch.repo : current.repo, current));
    const site = this.store.updateSite(current.id, patch) as Site;
    // From here on a sign-in decides who gets in, so the links handed out before stop working.
    if (site.access === 'login' && current.access !== 'login') this.store.endLinks(site.id);
    return { site, script_tag: this.scriptTag(site) };
  }

  createToken(body: unknown): CreateTokenResponse {
    const request = isDict(body) ? body : {};
    const kind = request.kind as TokenKind;
    if (kind !== 'reviewer' && kind !== 'agent' && kind !== 'admin' && kind !== 'gateway') throw badRequest('kind must be reviewer, agent, gateway or admin.');
    const name = requireString(request.name, 'name', 120);
    const site = typeof request.site === 'string' && request.site ? this.siteOrThrow(request.site) : null;
    if (kind === 'reviewer' && !site) throw badRequest('A reviewer token belongs to one site. Say which with `site`.');
    if (kind === 'admin' && site) throw badRequest('An admin token is not tied to a site. Leave `site` out.');
    const made = this.store.createToken({ kind, name, site_id: site?.id ?? null, binding_id: null });
    return { token: publicToken(made.token), secret: made.secret };
  }

  listTokens(): { tokens: TokenInfo[] } {
    return { tokens: this.store.listTokens().map(publicToken) };
  }

  revokeToken(id: string): { revoked: true } {
    if (!this.store.revokeToken(id)) throw notFound(`There is no token "${id}". List them with \`pinshift token ls\`.`);
    return { revoked: true };
  }

  health(overlayBuilt: boolean): { ok: true; version: string; overlay: boolean } {
    return { ok: true, version: VERSION, overlay: overlayBuilt };
  }

  // ---------------------------------------------------------------- events

  /** A stored event as one viewer gets it, null when it is not theirs to see or its note is gone. */
  async materialize(row: EventRow, auth: Auth): Promise<ServerEvent | null> {
    if (row.type === 'note.deleted') {
      return row.note_id ? { id: row.id, type: 'note.deleted', site_id: row.site_id, note_id: row.note_id, reason: 'deleted' } : null;
    }
    if (row.type === 'round.sent') {
      const round = row.round_id ? this.store.getRound(row.round_id) : null;
      return round ? { id: row.id, type: 'round.sent', site_id: row.site_id, round, reason: 'sent' } : null;
    }
    const note = row.note_id ? this.store.getNote(row.note_id) : null;
    const site = this.store.getSite(row.site_id);
    if (!note || !site || row.reason === 'deleted') return null;
    if (note.status === 'draft' && !this.seesDrafts(auth, false)) return null;
    return { id: row.id, type: row.type, site_id: row.site_id, note: await this.view(note, site, auth, null, false), reason: row.reason };
  }

  /** The site an event stream is for, after the access check. */
  eventSite(auth: Auth, siteParam: string | null): Site {
    return this.siteFor(auth, siteParam);
  }

  // ---------------------------------------------------------------- review links (cookie side)

  private mintPageToken(site: Site, reviewer: string, bindingId: string | null, sessionId: string): string {
    this.store.sweepTokens();
    const lifetime = site.mode === 'production' ? PRODUCTION_TOKEN_MS : STAGING_TOKEN_MS;
    return this.store.createToken({
      kind: 'reviewer',
      name: reviewer,
      site_id: site.id,
      binding_id: bindingId,
      expires_at: new Date(Date.now() + lifetime).toISOString(),
      reviewer_session_id: sessionId,
    }).secret;
  }

  /** Where a review may land: `to` when it is on the site, else the site's first plain origin. Never anywhere else. */
  private landing(site: Site, to: string | null): URL {
    if (to) {
      let parsed: URL | null = null;
      try {
        parsed = new URL(to);
      } catch {
        parsed = null;
      }
      if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !site.origins.some((o) => originMatches(o, parsed.origin))) {
        throw new PageFailure(400, 'This link cannot open that page', `The page it points to is not part of the site "${site.name}". Ask for a new review link.`);
      }
      return parsed;
    }
    const plain = site.origins.find((o) => !o.includes('*'));
    if (!plain) throw new PageFailure(400, 'This link needs a page', `The site "${site.name}" has no fixed address. Ask for a review link that names the page.`);
    return new URL(`${plain}/`);
  }

  private redirectTo(target: URL, token: string): string {
    const url = new URL(target.href);
    url.hash = `pinshift=${token}`;
    return url.href;
  }

  /** `/r/:code`: sets up the reviewer session when the cookie is not one yet, and sends the browser to the page. */
  reviewEntry(code: string, to: string | null, cookie: string | null): Redirect {
    const link = this.store.findLinkByCode(code);
    const site = link ? this.store.getSite(link.site_id) : null;
    if (!link || !site) throw new PageFailure(404, 'This review link does not work', 'It is not known to this service. Ask for a new one.');
    const target = this.landing(site, to);
    let sessionId = cookie ? this.store.findReviewerSession(cookie) : null;
    let setCookie: string | null = null;
    if (!sessionId) {
      const made = this.store.createReviewerSession(REVIEWER_SESSION_MS);
      sessionId = made.id;
      setCookie = made.secret;
    }
    this.store.setGrant({ session_id: sessionId, site_id: site.id, reviewer: link.reviewer, binding_id: link.binding_id });
    return { location: this.redirectTo(target, this.mintPageToken(site, link.reviewer, link.binding_id, sessionId)), cookie: setCookie };
  }

  /** `/renew`: a new page token for a reviewer whose cookie still stands. */
  reviewRenew(siteParam: string | null, to: string | null, cookie: string | null): Redirect {
    const site = siteParam ? this.store.findSite(siteParam) : null;
    const sessionId = cookie ? this.store.findReviewerSession(cookie) : null;
    const grant = site && sessionId ? this.store.getGrant(sessionId, site.id) : null;
    if (!site || !sessionId || !grant) {
      throw new PageFailure(401, 'Open the review link again', 'This browser has no current review session for that site. Open the review link you were given, or ask for a new one.');
    }
    const target = this.landing(site, to);
    return { location: this.redirectTo(target, this.mintPageToken(site, grant.reviewer, grant.binding_id, sessionId)), cookie: null };
  }

  // ---------------------------------------------------------------- confirmation (production sites)

  private csrf(sessionId: string, confirmationId: string): string {
    return createHmac('sha256', this.store.secret('csrf')).update(`${sessionId}:${confirmationId}`).digest('hex');
  }

  private stateOf(items: ConfirmItem[]): string {
    const hash = createHash('sha256');
    for (const item of items) hash.update(JSON.stringify([item.pending.id, item.pending.kind, item.pending.body, item.note.id, item.note.status, item.note.updated_at]));
    return hash.digest('hex');
  }

  private confirmationFor(id: string, cookie: string | null): { confirmation: ConfirmationRow; site: Site; sessionId: string; reviewer: string } {
    const sessionId = cookie ? this.store.findReviewerSession(cookie) : null;
    if (!sessionId) throw new PageFailure(401, 'Open the review link again', 'This browser has no current review session, so there is nothing it can confirm. Open the review link you were given.');
    const confirmation = this.store.getConfirmation(id);
    const site = confirmation ? this.store.getSite(confirmation.site_id) : null;
    if (!confirmation || !site || confirmation.session_id !== sessionId) {
      throw new PageFailure(404, 'Nothing to confirm here', 'This confirmation does not exist, or it belongs to another browser.');
    }
    const grant = this.store.getGrant(sessionId, site.id);
    return { confirmation, site, sessionId, reviewer: grant?.reviewer ?? 'reviewer' };
  }

  private confirmItems(confirmation: ConfirmationRow): ConfirmItem[] {
    const items: ConfirmItem[] = [];
    for (const pending of this.store.listPending(confirmation.id)) {
      const note = this.store.getNote(pending.note_id);
      if (note) items.push({ pending, note });
    }
    return items;
  }

  async confirmView(id: string, cookie: string | null): Promise<ConfirmView> {
    const { confirmation, site, sessionId, reviewer } = this.confirmationFor(id, cookie);
    const items = confirmation.status === 'open' ? this.confirmItems(confirmation) : [];
    const grant = this.store.getGrant(sessionId, site.id);
    const linked = grant?.binding_id ? this.store.getBinding(grant.binding_id) : null;
    const bindings = this.offered(site.id, linked && linked.site_id === site.id ? linked : null);
    const sends = items.filter((i) => i.pending.kind === 'send').map((i) => i.note);
    const routed = await this.route(site, confirmation.target, linked && linked.site_id === site.id ? linked : null, this.buildOf(sends));
    const threads = (await this.openThreads(site)).filter((t) => !bindings.some((b) => sameSession(b.session, t.session)));
    // Only a session the list below offers can be preselected.
    const listed = [...bindings.map((b) => b.session), ...threads.filter((t) => !t.waiting).map((t) => t.session)];
    const preselected = listed.find((s) => sameSession(s, routed.target)) ?? null;
    const newThread = site.deliver === 't3' ? { picked: routed.routed_by === 'site' } : null;
    return { confirmation, site, reviewer, items, bindings, threads, default_target: preselected, new_thread: newThread, csrf: this.csrf(sessionId, confirmation.id), state: this.stateOf(items) };
  }

  /**
   * Applies a confirmation. `origin` is the Origin header, or the origin of the Referer when there is no Origin.
   * Ticked items go out, the rest are discarded.
   */
  async confirmSubmit(id: string, cookie: string | null, origin: string | null, form: URLSearchParams): Promise<ConfirmResult> {
    const { confirmation, site, sessionId, reviewer } = this.confirmationFor(id, cookie);
    if (!origin || origin !== new URL(this.publicUrl).origin) {
      throw new PageFailure(403, 'This did not come from the confirmation page', 'The request was not sent from this service, so nothing was done. Open the confirmation page and use its button.');
    }
    const given = Buffer.from(form.get('csrf') ?? '', 'utf8');
    const expected = Buffer.from(this.csrf(sessionId, confirmation.id), 'utf8');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new PageFailure(403, 'This form is not valid', 'Nothing was done. Reload the confirmation page and try again.');
    }
    if (confirmation.status !== 'open') throw new PageFailure(409, 'Already sent', 'This was confirmed before. You can close this tab.');
    const items = this.confirmItems(confirmation);
    if ((form.get('state') ?? '') !== this.stateOf(items)) {
      throw new PageFailure(409, 'This changed since you opened it', 'This changed since you opened it, reload the page to see what would be sent now.');
    }
    const ticked = new Set(form.getAll('item'));
    const chosen = items.filter((i) => ticked.has(i.pending.id));
    const discarded = items.length - chosen.length;

    let target: SessionRef | null = null;
    const pick = form.get('target') ?? 'none';
    const fresh = pick === 'new' && site.deliver === 't3';
    if (pick.startsWith('t3:')) {
      const open = (await this.openThreads(site)).find((t) => formatSession(t.session) === pick);
      if (!open || open.waiting) throw new PageFailure(400, 'That thread is not available', 'It was closed, or it waits for an answer. Pick another and send again.');
      target = open.session;
    } else if (pick !== 'none' && !fresh) {
      const binding = this.store.getBinding(pick);
      if (!binding || binding.site_id !== site.id) throw new PageFailure(400, 'That session is not available', 'Pick one of the listed sessions and send again.');
      target = binding.session;
    }

    const skipped: string[] = [];
    const wakes: Array<{ note_id: string; what: 'message' | 'reopen'; client_id: string }> = [];
    let messages = 0;
    let reopens = 0;
    const round = this.atomic(() => {
      const sends: Note[] = [];
      for (const item of chosen) {
        const note = this.store.getNote(item.note.id);
        if (!note) continue;
        if (item.pending.kind === 'send') {
          if (note.status === 'draft') sends.push(note);
          else skipped.push(`Note #${note.seq} was already sent.`);
        } else if (item.pending.kind === 'message') {
          if (note.status === 'draft' || note.status === 'dropped') skipped.push(`Note #${note.seq} is ${note.status}, so the message was not added.`);
          else {
            const message = this.applyMessage(note, site, reviewer, item.pending.body ?? '');
            wakes.push({ note_id: note.id, what: 'message', client_id: `msg:${message.id}` });
            messages++;
          }
        } else if (note.status !== 'fixed' && note.status !== 'accepted') skipped.push(`Note #${note.seq} is ${note.status}, so it was not sent back.`);
        else {
          this.applyReopen(note, site, reviewer, item.pending.body ?? '');
          wakes.push({ note_id: note.id, what: 'reopen', client_id: `reopen:${note.id}:${note.reopened + 1}` });
          reopens++;
        }
      }
      const made = sends.length > 0 ? this.createRound(site, sends, target, target ? 'reviewer' : fresh ? 'site' : 'none', reviewer) : null;
      this.store.closeConfirmation(confirmation.id);
      // Notes whose pending items went away look different to their reviewer now.
      for (const item of items) if (!chosen.includes(item) || item.pending.kind !== 'send') this.emit(site.id, 'note.updated', 'edited', item.note.id);
      return made;
    });

    const finished = round ? await this.finishRound(site, round) : null;
    for (const wake of wakes) {
      const note = this.store.getNote(wake.note_id);
      if (note) await this.wakeForNote(site, note, wake.what, wake.client_id);
    }
    return { site, round: finished, sent_notes: round?.note_ids.length ?? 0, messages, reopens, discarded, skipped };
  }
}

function safeOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

/** An origin only this machine can open. */
function isLoopback(origin: string): boolean {
  return /^https?:\/\/(localhost|[^/]+\.localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/.test(origin);
}

/** Whether a reviewer gets in on this origin by signing in. A copy on this machine next to a site on the web goes by link. */
function signsIn(site: Site, origin: string | null): boolean {
  return site.access === 'login' && (!origin || !isLoopback(origin) || site.origins.every(isLoopback));
}

export { ApiFailure };
