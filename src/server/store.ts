// Everything that is kept: one SQLite file. Structured parts of a note are JSON columns.
// No access rules live here: the callers decide who may do what.

import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';

import type { EventReason } from '../shared/api.ts';
import type {
  Actor,
  Attachment,
  Binding,
  CaptureMode,
  Fix,
  Message,
  Note,
  NoteInput,
  NoteStatus,
  PendingItem,
  Round,
  SessionRef,
  Site,
  SiteAccess,
  SiteMode,
  TokenInfo,
  TokenKind,
} from '../shared/types.ts';
import { fileId, hashToken, newTokenSecret, now, shortId } from './ids.ts';

const SCHEMA = `
create table if not exists meta (
  key text primary key,
  value text not null
);
create table if not exists sites (
  id text primary key,
  name text not null unique,
  mode text not null default 'staging',
  capture text not null default 'element',
  origins text not null,
  repo text,
  access text not null default 'link',
  deliver text not null default 'session',
  t3_base text,
  t3_threads integer not null default 0,
  created_at text not null
);
create table if not exists tokens (
  id text primary key,
  kind text not null,
  name text not null,
  site_id text,
  binding_id text,
  reviewer_session_id text,
  hash text not null unique,
  created_at text not null,
  expires_at text,
  revoked_at text
);
create table if not exists links (
  id text primary key,
  hash text not null unique,
  site_id text not null,
  reviewer text not null,
  binding_id text,
  created_at text not null
);
create table if not exists reviewer_sessions (
  id text primary key,
  hash text not null unique,
  created_at text not null,
  expires_at text not null
);
create table if not exists grants (
  session_id text not null,
  site_id text not null,
  reviewer text not null,
  binding_id text,
  created_at text not null,
  primary key (session_id, site_id)
);
create table if not exists bindings (
  id text primary key,
  site_id text not null,
  provider text not null,
  session_id text not null,
  label text,
  branch text,
  commit_sha text,
  created_at text not null,
  last_seen_at text not null,
  unique (site_id, provider, session_id)
);
create table if not exists notes (
  id text primary key,
  seq integer not null,
  site_id text not null,
  round_id text,
  status text not null,
  kind text not null,
  comment text not null,
  page text not null,
  path text not null,
  anchor text,
  also text not null,
  region text,
  text_edit text,
  style_edits text not null,
  layout_edit text,
  author text not null,
  target text,
  claimed_by text,
  claimed_at text,
  fix text,
  reopened integer not null default 0,
  created_at text not null,
  updated_at text not null
);
create index if not exists notes_site on notes (site_id, status);
create index if not exists notes_round on notes (round_id);
create table if not exists messages (
  id text primary key,
  note_id text not null,
  author text not null,
  body text not null,
  created_at text not null
);
create index if not exists messages_note on messages (note_id, created_at);
create table if not exists attachments (
  id text primary key,
  note_id text not null,
  role text not null,
  mime text not null,
  w integer not null,
  h integer not null,
  bytes integer not null,
  created_at text not null
);
create index if not exists attachments_note on attachments (note_id, created_at);
create table if not exists rounds (
  id text primary key,
  site_id text not null,
  note_ids text not null,
  sent_by text not null,
  sent_at text not null,
  target text,
  routed_by text not null,
  delivery text not null
);
create index if not exists rounds_site on rounds (site_id, sent_at);
create table if not exists confirmations (
  id text primary key,
  site_id text not null,
  session_id text not null,
  status text not null,
  target text,
  created_at text not null,
  done_at text
);
create index if not exists confirmations_owner on confirmations (session_id, site_id, status);
create table if not exists pending (
  id text primary key,
  confirmation_id text not null,
  note_id text not null,
  kind text not null,
  body text,
  created_at text not null
);
create index if not exists pending_confirmation on pending (confirmation_id);
create index if not exists pending_note on pending (note_id);
create table if not exists events (
  id integer primary key autoincrement,
  site_id text not null,
  type text not null,
  reason text not null,
  note_id text,
  round_id text,
  created_at text not null
);
create index if not exists events_site on events (site_id, id);
`;

type Row = Record<string, unknown>;
type Param = string | number | null;

export interface EventRow {
  id: number;
  site_id: string;
  type: 'note.created' | 'note.updated' | 'note.deleted' | 'round.sent';
  reason: EventReason | 'deleted';
  note_id: string | null;
  round_id: string | null;
  created_at: string;
}

export interface NoteFilter {
  site_id?: string;
  statuses?: readonly NoteStatus[];
  round_id?: string;
  path?: string;
}

/** A token as the service knows it: what the contract shows, plus the reviewer session a page token came from. */
export interface StoredToken extends TokenInfo {
  reviewer_session_id: string | null;
}

export interface LinkRow {
  id: string;
  site_id: string;
  reviewer: string;
  binding_id: string | null;
  created_at: string;
}

export interface GrantRow {
  session_id: string;
  site_id: string;
  reviewer: string;
  binding_id: string | null;
}

export interface ConfirmationRow {
  id: string;
  site_id: string;
  session_id: string;
  status: 'open' | 'done';
  /** The session the reviewer picked in the overlay, shown preselected. */
  target: SessionRef | null;
  created_at: string;
}

export interface PendingRow extends PendingItem {
  confirmation_id: string;
  note_id: string;
}

/** The page of a note. Notes written before `scroll` existed get the top of the page. */
function pageOf(value: unknown): Note['page'] {
  const page = json<Partial<Note['page']>>(value, {});
  return { url: '', path: '', title: '', viewport: { w: 0, h: 0, dpr: 1 }, scroll: { x: 0, y: 0 }, user_agent: '', build: null, ...page };
}

function json<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value === '') return fallback;
  return JSON.parse(value) as T;
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function siteOf(row: Row): Site {
  return {
    id: row.id as string,
    name: row.name as string,
    mode: row.mode as SiteMode,
    capture: row.capture as CaptureMode,
    origins: json<string[]>(row.origins, []),
    repo: text(row.repo),
    access: row.access === 'login' ? 'login' : 'link',
    deliver: row.deliver === 't3' ? 't3' : 'session',
    t3_base: text(row.t3_base),
    t3_threads: row.t3_threads === 1,
    created_at: row.created_at as string,
  };
}

function tokenOf(row: Row): StoredToken {
  return {
    id: row.id as string,
    kind: row.kind as TokenKind,
    name: row.name as string,
    site_id: text(row.site_id),
    binding_id: text(row.binding_id),
    created_at: row.created_at as string,
    expires_at: text(row.expires_at),
    reviewer_session_id: text(row.reviewer_session_id),
  };
}

/** The contract's view of a token: without the internal session column. */
export function publicToken(token: StoredToken): TokenInfo {
  return { id: token.id, kind: token.kind, name: token.name, site_id: token.site_id, binding_id: token.binding_id, created_at: token.created_at, expires_at: token.expires_at };
}

function bindingOf(row: Row): Binding {
  return {
    id: row.id as string,
    site_id: row.site_id as string,
    session: { provider: row.provider as SessionRef['provider'], id: row.session_id as string, label: text(row.label) },
    branch: text(row.branch),
    commit: text(row.commit_sha),
    created_at: row.created_at as string,
    last_seen_at: row.last_seen_at as string,
  };
}

function roundOf(row: Row): Round {
  return {
    id: row.id as string,
    site_id: row.site_id as string,
    note_ids: json<string[]>(row.note_ids, []),
    sent_by: row.sent_by as string,
    sent_at: row.sent_at as string,
    target: json<SessionRef | null>(row.target, null),
    routed_by: row.routed_by as Round['routed_by'],
    delivery: json<Round['delivery']>(row.delivery, { status: 'none', detail: '' }),
  };
}

function confirmationOf(row: Row): ConfirmationRow {
  return {
    id: row.id as string,
    site_id: row.site_id as string,
    session_id: row.session_id as string,
    status: row.status as ConfirmationRow['status'],
    target: json<SessionRef | null>(row.target, null),
    created_at: row.created_at as string,
  };
}

function pendingOf(row: Row): PendingRow {
  return {
    id: row.id as string,
    confirmation_id: row.confirmation_id as string,
    note_id: row.note_id as string,
    kind: row.kind as PendingItem['kind'],
    body: text(row.body),
    created_at: row.created_at as string,
  };
}

export class Store {
  private readonly db: DatabaseSync;
  private readonly publicUrl: string;
  private readonly statements = new Map<string, StatementSync>();
  private depth = 0;

  constructor(path: string, publicUrl: string) {
    this.db = new DatabaseSync(path);
    this.publicUrl = publicUrl;
    this.db.exec('pragma journal_mode = wal; pragma busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    // A data directory from before sites had an access setting: those sites were all opened by review links.
    const columns = this.db.prepare('pragma table_info(sites)').all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === 'access')) this.db.exec("alter table sites add column access text not null default 'link'");
    // From before a site could start T3 threads.
    if (!columns.some((c) => c.name === 'deliver')) {
      this.transaction(() => this.db.exec("alter table sites add column deliver text not null default 'session'; alter table sites add column t3_base text; alter table sites add column t3_threads integer not null default 0"));
    }
  }

  close(): void {
    this.statements.clear();
    this.db.close();
  }

  private sql(query: string): StatementSync {
    let statement = this.statements.get(query);
    if (!statement) {
      statement = this.db.prepare(query);
      this.statements.set(query, statement);
    }
    return statement;
  }

  private one(query: string, ...params: Param[]): Row | undefined {
    return this.sql(query).get(...params) as Row | undefined;
  }

  private many(query: string, ...params: Param[]): Row[] {
    return this.sql(query).all(...params) as Row[];
  }

  private run(query: string, ...params: Param[]): void {
    this.sql(query).run(...params);
  }

  /** Runs `work` in one transaction: all of it lands or none of it. Nested calls join the outer one. */
  transaction<T>(work: () => T): T {
    if (this.depth > 0) return work();
    this.db.exec('begin immediate');
    this.depth++;
    try {
      const result = work();
      this.db.exec('commit');
      return result;
    } catch (error) {
      this.db.exec('rollback');
      throw error;
    } finally {
      this.depth--;
    }
  }

  // --- meta ---

  /** A random secret that stays the same for this data directory, made on first use. */
  secret(name: string): string {
    const row = this.one('select value from meta where key = ?', name);
    if (row) return row.value as string;
    const value = randomBytes(32).toString('hex');
    this.run('insert into meta (key, value) values (?, ?)', name, value);
    return value;
  }

  // --- sites ---

  createSite(input: Omit<Site, 'id' | 'created_at'>): Site {
    const site: Site = { ...input, id: shortId('s', 8), created_at: now() };
    this.run(
      'insert into sites (id, name, mode, capture, origins, repo, access, deliver, t3_base, t3_threads, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      site.id,
      site.name,
      site.mode,
      site.capture,
      JSON.stringify(site.origins),
      site.repo,
      site.access,
      site.deliver,
      site.t3_base,
      site.t3_threads ? 1 : 0,
      site.created_at,
    );
    return site;
  }

  updateSite(id: string, patch: Partial<Omit<Site, 'id' | 'created_at'>>): Site | null {
    const current = this.getSite(id);
    if (!current) return null;
    const next: Site = { ...current, ...patch };
    this.run(
      'update sites set name = ?, mode = ?, capture = ?, origins = ?, repo = ?, access = ?, deliver = ?, t3_base = ?, t3_threads = ? where id = ?',
      next.name,
      next.mode,
      next.capture,
      JSON.stringify(next.origins),
      next.repo,
      next.access,
      next.deliver,
      next.t3_base,
      next.t3_threads ? 1 : 0,
      id,
    );
    return next;
  }

  getSite(id: string): Site | null {
    const row = this.one('select * from sites where id = ?', id);
    return row ? siteOf(row) : null;
  }

  /** By id first, then by name. */
  findSite(idOrName: string): Site | null {
    const row = this.one('select * from sites where id = ?', idOrName) ?? this.one('select * from sites where name = ?', idOrName);
    return row ? siteOf(row) : null;
  }

  listSites(): Site[] {
    return this.many('select * from sites order by created_at, rowid').map(siteOf);
  }

  // --- tokens ---

  createToken(input: {
    kind: TokenKind;
    name: string;
    site_id: string | null;
    binding_id: string | null;
    expires_at?: string | null;
    reviewer_session_id?: string | null;
  }): { token: StoredToken; secret: string } {
    const secret = newTokenSecret(input.kind);
    const token: StoredToken = {
      id: shortId('t', 8),
      kind: input.kind,
      name: input.name,
      site_id: input.site_id,
      binding_id: input.binding_id,
      created_at: now(),
      expires_at: input.expires_at ?? null,
      reviewer_session_id: input.reviewer_session_id ?? null,
    };
    this.run(
      'insert into tokens (id, kind, name, site_id, binding_id, reviewer_session_id, hash, created_at, expires_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      token.id,
      token.kind,
      token.name,
      token.site_id,
      token.binding_id,
      token.reviewer_session_id,
      hashToken(secret),
      token.created_at,
      token.expires_at,
    );
    return { token, secret };
  }

  /** Stores a token whose secret the caller already holds (the local token files). */
  adoptToken(input: { kind: TokenKind; name: string; secret: string }): StoredToken {
    const existing = this.one('select * from tokens where hash = ? and revoked_at is null', hashToken(input.secret));
    if (existing) return tokenOf(existing);
    const id = shortId('t', 8);
    this.run('insert into tokens (id, kind, name, hash, created_at) values (?, ?, ?, ?, ?)', id, input.kind, input.name, hashToken(input.secret), now());
    return tokenOf(this.one('select * from tokens where id = ?', id) as Row);
  }

  /** The token behind a secret, expired ones included (the caller says why it is refused). */
  findTokenBySecret(secret: string): StoredToken | null {
    const row = this.one('select * from tokens where hash = ? and revoked_at is null', hashToken(secret));
    return row ? tokenOf(row) : null;
  }

  /** Tokens that still work. Page tokens (the short-lived ones a review link mints) are left out. */
  listTokens(): StoredToken[] {
    return this.many('select * from tokens where revoked_at is null and reviewer_session_id is null order by created_at, rowid').map(tokenOf);
  }

  revokeToken(id: string): boolean {
    const row = this.one('select id from tokens where id = ? and revoked_at is null', id);
    if (!row) return false;
    this.run('update tokens set revoked_at = ? where id = ?', now(), id);
    return true;
  }

  tokenWorks(id: string): boolean {
    return this.one('select id from tokens where id = ? and revoked_at is null and (expires_at is null or expires_at > ?)', id, now()) !== undefined;
  }

  /** Ends everything review links opened on a site: the links, what browsers remember of them, and their page tokens. */
  endLinks(siteId: string): void {
    this.run('delete from links where site_id = ?', siteId);
    this.run('delete from grants where site_id = ?', siteId);
    this.run('update tokens set revoked_at = ? where site_id = ? and reviewer_session_id is not null and revoked_at is null', now(), siteId);
  }

  /** Removes page tokens that expired more than a day ago. */
  sweepTokens(): void {
    this.run('delete from tokens where expires_at is not null and expires_at < ?', new Date(Date.now() - 86_400_000).toISOString());
  }

  // --- review links and reviewer sessions ---

  createLink(input: { site_id: string; reviewer: string; binding_id: string | null }): { link: LinkRow; code: string } {
    const code = randomBytes(24).toString('base64url');
    const link: LinkRow = { id: shortId('l', 8), site_id: input.site_id, reviewer: input.reviewer, binding_id: input.binding_id, created_at: now() };
    this.run('insert into links (id, hash, site_id, reviewer, binding_id, created_at) values (?, ?, ?, ?, ?, ?)', link.id, hashToken(code), link.site_id, link.reviewer, link.binding_id, link.created_at);
    return { link, code };
  }

  findLinkByCode(code: string): LinkRow | null {
    const row = this.one('select * from links where hash = ?', hashToken(code));
    if (!row) return null;
    return { id: row.id as string, site_id: row.site_id as string, reviewer: row.reviewer as string, binding_id: text(row.binding_id), created_at: row.created_at as string };
  }

  createReviewerSession(lifetimeMs: number): { id: string; secret: string } {
    const secret = randomBytes(32).toString('base64url');
    const id = shortId('v', 12);
    this.run('insert into reviewer_sessions (id, hash, created_at, expires_at) values (?, ?, ?, ?)', id, hashToken(secret), now(), new Date(Date.now() + lifetimeMs).toISOString());
    return { id, secret };
  }

  /** The id of the reviewer session a cookie value belongs to, null when it is unknown or expired. */
  findReviewerSession(secret: string): string | null {
    const row = this.one('select id from reviewer_sessions where hash = ? and expires_at > ?', hashToken(secret), now());
    return row ? (row.id as string) : null;
  }

  setGrant(grant: GrantRow): void {
    this.run(
      `insert into grants (session_id, site_id, reviewer, binding_id, created_at) values (?, ?, ?, ?, ?)
       on conflict (session_id, site_id) do update set reviewer = excluded.reviewer, binding_id = excluded.binding_id`,
      grant.session_id,
      grant.site_id,
      grant.reviewer,
      grant.binding_id,
      now(),
    );
  }

  getGrant(sessionId: string, siteId: string): GrantRow | null {
    const row = this.one('select * from grants where session_id = ? and site_id = ?', sessionId, siteId);
    if (!row) return null;
    return { session_id: sessionId, site_id: siteId, reviewer: row.reviewer as string, binding_id: text(row.binding_id) };
  }

  // --- bindings ---

  upsertBinding(input: { site_id: string; session: SessionRef; branch: string | null; commit: string | null }): Binding {
    const at = now();
    const existing = this.one('select * from bindings where site_id = ? and provider = ? and session_id = ?', input.site_id, input.session.provider, input.session.id);
    if (existing) {
      const current = bindingOf(existing);
      this.run(
        'update bindings set label = ?, branch = ?, commit_sha = ?, last_seen_at = ? where id = ?',
        input.session.label ?? current.session.label,
        input.branch ?? current.branch,
        input.commit ?? current.commit,
        at,
        current.id,
      );
      return this.getBinding(current.id) as Binding;
    }
    const id = shortId('b', 8);
    this.run(
      'insert into bindings (id, site_id, provider, session_id, label, branch, commit_sha, created_at, last_seen_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      input.site_id,
      input.session.provider,
      input.session.id,
      input.session.label,
      input.branch,
      input.commit,
      at,
      at,
    );
    return this.getBinding(id) as Binding;
  }

  getBinding(id: string): Binding | null {
    const row = this.one('select * from bindings where id = ?', id);
    return row ? bindingOf(row) : null;
  }

  /** Most recently seen first. */
  listBindings(siteId: string): Binding[] {
    return this.many('select * from bindings where site_id = ? order by last_seen_at desc, rowid desc', siteId).map(bindingOf);
  }

  findBinding(siteId: string, session: SessionRef): Binding | null {
    const row = this.one('select * from bindings where site_id = ? and provider = ? and session_id = ?', siteId, session.provider, session.id);
    return row ? bindingOf(row) : null;
  }

  /** Marks a session as seen, on one site or on every site it is attached to. */
  touchBinding(session: SessionRef, siteId?: string): void {
    if (siteId) this.run('update bindings set last_seen_at = ? where site_id = ? and provider = ? and session_id = ?', now(), siteId, session.provider, session.id);
    else this.run('update bindings set last_seen_at = ? where provider = ? and session_id = ?', now(), session.provider, session.id);
  }

  // --- notes ---

  private noteOf(row: Row): Note {
    const id = row.id as string;
    return {
      id,
      seq: row.seq as number,
      site_id: row.site_id as string,
      round_id: text(row.round_id),
      status: row.status as NoteStatus,
      kind: row.kind as Note['kind'],
      comment: row.comment as string,
      page: pageOf(row.page),
      anchor: json<Note['anchor']>(row.anchor, null),
      also: json<Note['also']>(row.also, []),
      region: json<Note['region']>(row.region, null),
      text_edit: json<Note['text_edit']>(row.text_edit, null),
      style_edits: json<Note['style_edits']>(row.style_edits, []),
      layout_edit: json<Note['layout_edit']>(row.layout_edit, null),
      attachments: this.many('select * from attachments where note_id = ? order by created_at, rowid', id).map((a) => this.attachmentOf(a)),
      thread: this.many('select * from messages where note_id = ? order by created_at, rowid', id).map((m) => ({
        id: m.id as string,
        note_id: id,
        author: json<Actor>(m.author, { kind: 'system', name: 'pinshift', session: null }),
        body: m.body as string,
        created_at: m.created_at as string,
      })),
      author: row.author as string,
      target: json<SessionRef | null>(row.target, null),
      claimed_by: json<SessionRef | null>(row.claimed_by, null),
      claimed_at: text(row.claimed_at),
      fix: json<Fix | null>(row.fix, null),
      reopened: row.reopened as number,
      pending: [],
      deployed: null,
      created_at: row.created_at as string,
      updated_at: row.updated_at as string,
    };
  }

  private attachmentOf(row: Row): Attachment {
    return {
      id: row.id as string,
      role: row.role as Attachment['role'],
      url: `${this.publicUrl}/files/${row.id as string}`,
      mime: row.mime as string,
      w: row.w as number,
      h: row.h as number,
      bytes: row.bytes as number,
      created_at: row.created_at as string,
    };
  }

  private inputParams(input: NoteInput): Param[] {
    return [
      input.kind,
      input.comment,
      JSON.stringify(input.page),
      input.page.path,
      input.anchor ? JSON.stringify(input.anchor) : null,
      JSON.stringify(input.also),
      input.region ? JSON.stringify(input.region) : null,
      input.text_edit ? JSON.stringify(input.text_edit) : null,
      JSON.stringify(input.style_edits),
      input.layout_edit ? JSON.stringify(input.layout_edit) : null,
    ];
  }

  insertNote(siteId: string, input: NoteInput, author: string): Note {
    return this.transaction(() => {
      const last = this.one('select max(seq) as seq from notes where site_id = ?', siteId);
      const seq = ((last?.seq as number | null) ?? 0) + 1;
      const id = shortId('n');
      const at = now();
      this.run(
        `insert into notes (id, seq, site_id, status, kind, comment, page, path, anchor, also, region, text_edit, style_edits, layout_edit, author, created_at, updated_at)
         values (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        seq,
        siteId,
        ...this.inputParams(input),
        author,
        at,
        at,
      );
      return this.getNote(id) as Note;
    });
  }

  replaceNoteInput(id: string, input: NoteInput): void {
    this.run(
      'update notes set kind = ?, comment = ?, page = ?, path = ?, anchor = ?, also = ?, region = ?, text_edit = ?, style_edits = ?, layout_edit = ?, updated_at = ? where id = ?',
      ...this.inputParams(input),
      now(),
      id,
    );
  }

  /** Sets the lifecycle columns that are passed. `undefined` leaves a column alone, `null` clears it. */
  setNoteState(
    id: string,
    state: {
      status?: NoteStatus;
      round_id?: string | null;
      target?: SessionRef | null;
      claimed_by?: SessionRef | null;
      claimed_at?: string | null;
      fix?: Fix | null;
      reopened?: number;
    },
  ): void {
    const sets: string[] = [];
    const params: Param[] = [];
    const add = (column: string, value: Param) => {
      sets.push(`${column} = ?`);
      params.push(value);
    };
    if (state.status !== undefined) add('status', state.status);
    if (state.round_id !== undefined) add('round_id', state.round_id);
    if (state.target !== undefined) add('target', state.target ? JSON.stringify(state.target) : null);
    if (state.claimed_by !== undefined) add('claimed_by', state.claimed_by ? JSON.stringify(state.claimed_by) : null);
    if (state.claimed_at !== undefined) add('claimed_at', state.claimed_at);
    if (state.fix !== undefined) add('fix', state.fix ? JSON.stringify(state.fix) : null);
    if (state.reopened !== undefined) add('reopened', state.reopened);
    add('updated_at', now());
    params.push(id);
    this.run(`update notes set ${sets.join(', ')} where id = ?`, ...params);
  }

  touchNote(id: string): void {
    this.run('update notes set updated_at = ? where id = ?', now(), id);
  }

  getNote(id: string): Note | null {
    const row = this.one('select * from notes where id = ?', id);
    return row ? this.noteOf(row) : null;
  }

  listNotes(filter: NoteFilter): Note[] {
    const where: string[] = [];
    const params: Param[] = [];
    if (filter.site_id) {
      where.push('site_id = ?');
      params.push(filter.site_id);
    }
    if (filter.statuses) {
      if (filter.statuses.length === 0) return [];
      where.push(`status in (${filter.statuses.map(() => '?').join(', ')})`);
      params.push(...filter.statuses);
    }
    if (filter.round_id) {
      where.push('round_id = ?');
      params.push(filter.round_id);
    }
    if (filter.path) {
      where.push('path = ?');
      params.push(filter.path);
    }
    const query = `select * from notes ${where.length ? `where ${where.join(' and ')}` : ''} order by site_id, seq`;
    return this.many(query, ...params).map((row) => this.noteOf(row));
  }

  /** Removes a note with everything that hangs off it. Returns the ids of its files, for the caller to delete. */
  deleteNote(id: string): string[] {
    return this.transaction(() => {
      const files = this.many('select id from attachments where note_id = ?', id).map((r) => r.id as string);
      this.run('delete from attachments where note_id = ?', id);
      this.run('delete from messages where note_id = ?', id);
      this.run('delete from pending where note_id = ?', id);
      this.run('delete from notes where id = ?', id);
      return files;
    });
  }

  // --- messages and attachments ---

  addMessage(noteId: string, author: Actor, body: string): Message {
    const message: Message = { id: shortId('m'), note_id: noteId, author, body, created_at: now() };
    this.run('insert into messages (id, note_id, author, body, created_at) values (?, ?, ?, ?, ?)', message.id, noteId, JSON.stringify(author), body, message.created_at);
    this.touchNote(noteId);
    return message;
  }

  countAttachments(noteId: string): number {
    return (this.one('select count(*) as n from attachments where note_id = ?', noteId)?.n as number | undefined) ?? 0;
  }

  addAttachment(input: { note_id: string; role: Attachment['role']; mime: string; w: number; h: number; bytes: number }): Attachment {
    const id = fileId();
    this.run('insert into attachments (id, note_id, role, mime, w, h, bytes, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)', id, input.note_id, input.role, input.mime, input.w, input.h, input.bytes, now());
    this.touchNote(input.note_id);
    return this.attachmentOf(this.one('select * from attachments where id = ?', id) as Row);
  }

  getAttachment(id: string): Attachment | null {
    const row = this.one('select * from attachments where id = ?', id);
    return row ? this.attachmentOf(row) : null;
  }

  // --- rounds ---

  insertRound(round: Round): void {
    this.run(
      'insert into rounds (id, site_id, note_ids, sent_by, sent_at, target, routed_by, delivery) values (?, ?, ?, ?, ?, ?, ?, ?)',
      round.id,
      round.site_id,
      JSON.stringify(round.note_ids),
      round.sent_by,
      round.sent_at,
      round.target ? JSON.stringify(round.target) : null,
      round.routed_by,
      JSON.stringify(round.delivery),
    );
  }

  setRoundTarget(id: string, target: SessionRef): void {
    this.run('update rounds set target = ? where id = ?', JSON.stringify(target), id);
  }

  setRoundDelivery(id: string, delivery: Round['delivery']): void {
    this.run('update rounds set delivery = ? where id = ?', JSON.stringify(delivery), id);
  }

  getRound(id: string): Round | null {
    const row = this.one('select * from rounds where id = ?', id);
    return row ? roundOf(row) : null;
  }

  /** Newest first. */
  listRounds(siteId: string | null, limit = 50): Round[] {
    const rows = siteId
      ? this.many('select * from rounds where site_id = ? order by sent_at desc, rowid desc limit ?', siteId, limit)
      : this.many('select * from rounds order by sent_at desc, rowid desc limit ?', limit);
    return rows.map(roundOf);
  }

  // --- confirmations (production sites) ---

  /** The one open confirmation of a reviewer session on a site, made when there is none. */
  openConfirmation(sessionId: string, siteId: string): ConfirmationRow {
    const existing = this.findOpenConfirmation(sessionId, siteId);
    if (existing) return existing;
    const id = `c_${randomBytes(12).toString('hex')}`;
    this.run("insert into confirmations (id, site_id, session_id, status, created_at) values (?, ?, ?, 'open', ?)", id, siteId, sessionId, now());
    return confirmationOf(this.one('select * from confirmations where id = ?', id) as Row);
  }

  findOpenConfirmation(sessionId: string, siteId: string): ConfirmationRow | null {
    const row = this.one("select * from confirmations where session_id = ? and site_id = ? and status = 'open'", sessionId, siteId);
    return row ? confirmationOf(row) : null;
  }

  getConfirmation(id: string): ConfirmationRow | null {
    const row = this.one('select * from confirmations where id = ?', id);
    return row ? confirmationOf(row) : null;
  }

  setConfirmationTarget(id: string, target: SessionRef | null): void {
    this.run('update confirmations set target = ? where id = ?', target ? JSON.stringify(target) : null, id);
  }

  /** Marks a confirmation done and forgets whatever was still waiting in it. */
  closeConfirmation(id: string): void {
    this.run("update confirmations set status = 'done', done_at = ? where id = ?", now(), id);
    this.run('delete from pending where confirmation_id = ?', id);
  }

  addPending(input: { confirmation_id: string; note_id: string; kind: PendingItem['kind']; body: string | null }): PendingRow {
    const id = shortId('p');
    this.run('insert into pending (id, confirmation_id, note_id, kind, body, created_at) values (?, ?, ?, ?, ?, ?)', id, input.confirmation_id, input.note_id, input.kind, input.body, now());
    return pendingOf(this.one('select * from pending where id = ?', id) as Row);
  }

  removePending(id: string): void {
    this.run('delete from pending where id = ?', id);
  }

  listPending(confirmationId: string): PendingRow[] {
    return this.many('select * from pending where confirmation_id = ? order by created_at, rowid', confirmationId).map(pendingOf);
  }

  /** Pending items of one reviewer session on one note. */
  pendingForNote(sessionId: string, noteId: string): PendingRow[] {
    return this.many(
      `select p.* from pending p join confirmations c on c.id = p.confirmation_id
       where c.session_id = ? and c.status = 'open' and p.note_id = ? order by p.created_at, p.rowid`,
      sessionId,
      noteId,
    ).map(pendingOf);
  }

  // --- events ---

  appendEvent(input: { site_id: string; type: EventRow['type']; reason: EventRow['reason']; note_id: string | null; round_id: string | null }): EventRow {
    const at = now();
    const result = this.sql('insert into events (site_id, type, reason, note_id, round_id, created_at) values (?, ?, ?, ?, ?, ?)').run(
      input.site_id,
      input.type,
      input.reason,
      input.note_id,
      input.round_id,
      at,
    );
    return { id: Number(result.lastInsertRowid), ...input, created_at: at };
  }

  /** Events after the cursor, oldest first. `siteId` null means every site. */
  eventsAfter(siteId: string | null, since: number, limit = 1000): EventRow[] {
    const rows = siteId
      ? this.many('select * from events where site_id = ? and id > ? order by id limit ?', siteId, since, limit)
      : this.many('select * from events where id > ? order by id limit ?', since, limit);
    return rows.map((row) => ({
      id: row.id as number,
      site_id: row.site_id as string,
      type: row.type as EventRow['type'],
      reason: row.reason as EventRow['reason'],
      note_id: text(row.note_id),
      round_id: text(row.round_id),
      created_at: row.created_at as string,
    }));
  }

  cursor(): number {
    return (this.one('select max(id) as id from events')?.id as number | null | undefined) ?? 0;
  }
}
