// The data contract shared by the overlay, the service, the MCP tools and the adapters.
// Almost all types: the overlay imports it without pulling more than two constants into its bundle.

/**
 * draft    written in the overlay, not yet handed over
 * open     sent in a round, waiting for an agent
 * claimed  an agent session said it is working on it
 * fixed    the agent resolved it; the reviewer has not looked yet
 * accepted the reviewer confirmed the fix
 * dropped  the reviewer withdrew it
 * A reopened note goes back to `open` and counts the reopen in `reopened`.
 */
export type NoteStatus = 'draft' | 'open' | 'claimed' | 'fixed' | 'accepted' | 'dropped';

/** fix: something is wrong. change: a request. question: answer, do not edit. */
export type NoteKind = 'fix' | 'change' | 'question';

/** Page coordinates in CSS pixels (viewport rect plus scroll offset at review time). */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * How to find the element again, by more than one route, because any single one goes stale.
 * Agents should try them in this order: source, test_id, text + heading, css, xpath, rect.
 */
export interface Anchor {
  /** Value of data-testid, data-test-id, data-test or data-cy, when the element or a close ancestor has one. */
  test_id: string | null;
  /** Unique CSS path at review time. ` >>> ` marks an open shadow root boundary. */
  css: string;
  xpath: string;
  /** Element text at review time: whitespace collapsed, cut to 200 characters. */
  text: string;
  /** Nearest preceding heading, to tell repeated text apart. */
  heading: string;
  tag: string;
  classes: string[];
  role: string | null;
  /** Accessible name (aria-label, alt, title, label text), when there is one. */
  label: string | null;
  /** `file:line:col` when the dev server stamps the source onto the DOM. A hint read off the page. */
  source: string | null;
  rect: Rect;
}

/** An exact replacement the reviewer typed. `attr` is null for the element's text. */
export interface TextEdit {
  attr: string | null;
  from: string;
  to: string;
}

/**
 * One property the reviewer changed on the page and watched update.
 * A request, not a patch: the agent maps it to the project's own tokens and classes.
 */
export interface StyleEdit {
  /** CSS path of the element the property was changed on (the anchor or one of its descendants). */
  target: string;
  property: string;
  /** Computed value before. */
  from: string;
  /** Value the reviewer asked for. */
  to: string;
  /** What the browser resolved `to` into, when it differs (for example a keyword or rem turned into px). */
  computed: string | null;
  /** True when an `!important` rule kept the preview from applying. */
  locked: boolean;
  /** Selector text of the author rule the old value comes from, when it could be read. */
  rule: string | null;
}

export type LayoutEdit =
  /** Nudge by this many pixels from where it sits now. */
  | { type: 'move'; dx: number; dy: number }
  /** Move among its siblings. `before` is the CSS path of the sibling it should sit in front of, null for last. */
  | { type: 'reorder'; parent: string; from_index: number; to_index: number; before: string | null }
  /** Resize the box. */
  | { type: 'resize'; from: { w: number; h: number }; to: { w: number; h: number } };

export interface Attachment {
  id: string;
  /** element: the anchor before any change. after: the same with the preview applied. viewport: what the reviewer saw. */
  role: 'element' | 'after' | 'viewport';
  /** Absolute URL of the file on the service. */
  url: string;
  mime: string;
  w: number;
  h: number;
  bytes: number;
  created_at: string;
}

/**
 * codecast, t3: the app around the agent delivers the wake-up (see the adapters).
 * claude: a plain Claude Code session. Nothing can push into it from outside, so it picks its notes up
 *         itself: through the channel of the stdio stand-in, a `pinshift watch` monitor, or `pinshift wait`.
 * other: anything else that only pulls.
 */
export type SessionProvider = 'codecast' | 't3' | 'claude' | 'other';

/** A coding agent session that notes can be delivered to. */
export interface SessionRef {
  provider: SessionProvider;
  id: string;
  label: string | null;
}

export interface Actor {
  kind: 'reviewer' | 'agent' | 'system';
  name: string;
  session: SessionRef | null;
}

export interface Message {
  id: string;
  note_id: string;
  author: Actor;
  body: string;
  created_at: string;
}

export interface Fix {
  /** Commit that carries the fix, when the agent gave one. */
  commit: string | null;
  summary: string;
  by: SessionRef | null;
  at: string;
}

export interface PageContext {
  url: string;
  /** pathname + search, the key pins are grouped by. */
  path: string;
  title: string;
  viewport: { w: number; h: number; dpr: number };
  /** How far the page was scrolled. With `viewport` it says which part of the page was on screen. */
  scroll: { x: number; y: number };
  user_agent: string;
  /** Commit the page was built from, read from the page (see BUILD_META_NAME), null when it has no stamp. */
  build: string | null;
}

export interface Note {
  id: string;
  /** Number shown on the pin, counted per site. */
  seq: number;
  site_id: string;
  round_id: string | null;
  status: NoteStatus;
  kind: NoteKind;
  comment: string;
  page: PageContext;
  /**
   * Null for a note about no one element. With `region` null as well, the note is about the whole screen
   * the reviewer had in front of them: `page.scroll` and `page.viewport` say which part of the page that was.
   */
  anchor: Anchor | null;
  /** Further elements the same note applies to. */
  also: Anchor[];
  /** The box the reviewer drew, for a note about an area. Page coordinates. */
  region: Rect | null;
  text_edit: TextEdit | null;
  style_edits: StyleEdit[];
  layout_edit: LayoutEdit | null;
  attachments: Attachment[];
  thread: Message[];
  /** Reviewer name. */
  author: string;
  /** Session the note is routed to, decided when its round is sent. */
  target: SessionRef | null;
  claimed_by: SessionRef | null;
  claimed_at: string | null;
  fix: Fix | null;
  /** How many times the reviewer sent it back. */
  reopened: number;
  /**
   * What this reviewer did on a production site that still waits for their confirmation on the service
   * (see `Site.mode`). Empty on staging sites. Agents never see pending items.
   */
  pending: PendingItem[];
  /**
   * For a fixed note: whether the page build the caller named already contains the fix commit.
   * Null when that cannot be told (no build stamp, no commit, no repo configured).
   */
  deployed: boolean | null;
  created_at: string;
  updated_at: string;
}

/** What the overlay sends to create or change a draft. */
export interface NoteInput {
  kind: NoteKind;
  comment: string;
  page: PageContext;
  anchor: Anchor | null;
  also: Anchor[];
  region: Rect | null;
  text_edit: TextEdit | null;
  style_edits: StyleEdit[];
  layout_edit: LayoutEdit | null;
}

/**
 * staging     the page keeps a long-lived reviewer token and a round goes straight to the agent.
 * production  scripts on the page are not trusted with that. The page holds only a short-lived
 *             drafting token, and everything that reaches an agent (a round, a message, a reopen)
 *             waits until the reviewer confirms it on a page served by the service itself, where
 *             a cookie the reviewed page cannot read says who they are.
 */
export type SiteMode = 'staging' | 'production';

/** element: element screenshots are taken with each note. off: none unless the reviewer adds one. */
export type CaptureMode = 'element' | 'off';

/** Something a reviewer did on a production site that is not confirmed yet. */
export interface PendingItem {
  id: string;
  kind: 'send' | 'message' | 'reopen';
  /** The message or reopen comment, null for a send. */
  body: string | null;
  created_at: string;
}

export interface Site {
  id: string;
  name: string;
  mode: SiteMode;
  /** Default `element` on staging, `off` on production, where pages show real user data. */
  capture: CaptureMode;
  /** Origins the overlay may call from, for example `https://staging.example.com`. */
  origins: string[];
  /** Local path of the repository the site is built from, for commit lookups. */
  repo: string | null;
  /** How a reviewer gets in: `login` behind the site's own gateway, `link` with a secret review link. */
  access: SiteAccess;
  deliver: SiteDelivery;
  /** Branch, tag or commit the worktree of a new T3 thread starts from, for example `origin/main`. Set when `deliver` is `t3`. */
  t3_base: string | null;
  /** Whether reviewers can also pick any open T3 thread of the project in `repo`. Off by default: it shows them the thread titles. */
  t3_threads: boolean;
  created_at: string;
}

/**
 * Where a round goes when the reviewer picks nothing.
 * session  to a session that is there already: the one with the page's commit, else the one heard from last.
 * t3       to a new T3 Code thread, one per round, in a worktree of its own in the T3 project of `repo`.
 */
export type SiteDelivery = 'session' | 't3';

/** An open T3 thread a reviewer can pick. */
export interface OpenThread {
  /** The label is the thread's title. */
  session: SessionRef;
  /** It waits for an answer from its user, and would take a round as that answer, so it cannot be picked now. */
  waiting: boolean;
}

/**
 * `login`: the site puts the overlay on its pages for people who are signed in (Cloudflare Access, or its own login) and
 * passes their calls on through `/_pinshift/`. `link`: the page loads the overlay from the service and a review link
 * hands it a token.
 */
export type SiteAccess = 'login' | 'link';

/** A session that attached itself to a site, and the review link it was given. */
export interface Binding {
  id: string;
  site_id: string;
  session: SessionRef;
  branch: string | null;
  commit: string | null;
  created_at: string;
  last_seen_at: string;
}

export interface Round {
  id: string;
  site_id: string;
  note_ids: string[];
  sent_by: string;
  sent_at: string;
  target: SessionRef | null;
  /** How the target was chosen. `site`: the site starts a new T3 thread for each round. The target is null when that failed. */
  routed_by: 'reviewer' | 'link' | 'site' | 'commit' | 'latest' | 'none';
  delivery: { status: 'sent' | 'failed' | 'none'; detail: string };
}

/** `gateway` is held by a site's gateway, which vouches for the reviewer it signed in. It can do what a reviewer can, nothing else. */
export type TokenKind = 'reviewer' | 'agent' | 'admin' | 'gateway';

export interface TokenInfo {
  id: string;
  kind: TokenKind;
  name: string;
  /** A reviewer token belongs to one site. */
  site_id: string | null;
  /** A reviewer token from a review link is tied to the session that asked for the link. */
  binding_id: string | null;
  created_at: string;
  /** Page tokens expire: 30 days on a staging site, 8 hours on a production site. Null never expires. */
  expires_at: string | null;
}

/** `<meta name="pinshift-build" content="<commit>">`, or `window.__PINSHIFT_BUILD__`, or `data-build` on the script tag. */
export const BUILD_META_NAME = 'pinshift-build';

/** Statuses an agent still has work on. */
export const ACTIVE_STATUSES: readonly NoteStatus[] = ['open', 'claimed'];
