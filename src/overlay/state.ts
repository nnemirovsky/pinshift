// What the overlay knows, in one place. Parts subscribe and redraw themselves.

import { formatSession, parseSession } from '../shared/api.ts';
import type { BootstrapResponse } from '../shared/api.ts';
import type { Note, OpenThread, PageContext, SessionRef } from '../shared/types.ts';
import { BUILD_META_NAME } from '../shared/types.ts';

export type View = 'hidden' | 'puck' | 'open';
export type Mode = 'browse' | 'comment' | 'tweak' | 'move' | 'region' | 'screen';

export interface Config {
  /** Address of the pinshift service, or of the site's gateway to it. No trailing slash. */
  service: string;
  /** The overlay came from the site's own gateway: the browser's login is the access check, and there is no token. */
  login: boolean;
  site: string;
  /** For example `ctrl+shift+.`. */
  hotkey: string;
  /** `data-build` on the script tag. */
  build: string | null;
  shadow: 'open' | 'closed';
}

export interface State {
  view: View;
  mode: Mode;
  notesOpen: boolean;
  /** Note whose thread is open. */
  thread: string | null;
  boot: BootstrapResponse | null;
  notes: Map<string, Note>;
  /** pathname + search of the page as it is now. */
  path: string;
  /** `auto`, or `provider:id` the reviewer picked under "Deliver to". */
  target: string;
  /** Open T3 threads to pick from, null until they are listed. */
  threads: OpenThread[] | null;
  /** True once the token was refused. */
  expired: boolean;
  /** The login ended right after it was accepted, so another sign-in would end the same way. */
  loose: boolean;
  busy: boolean;
  touch: boolean;
}

type Listener = (state: State, changed: Set<keyof State>) => void;

export class Store {
  state: State;
  private listeners = new Set<Listener>();
  private pending: Set<keyof State> | null = null;

  constructor(initial: State) {
    this.state = initial;
  }

  on(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Changes are batched to one redraw per microtask. */
  set(patch: Partial<State>): void {
    const keys = Object.keys(patch) as Array<keyof State>;
    Object.assign(this.state, patch);
    if (!this.pending) {
      this.pending = new Set();
      queueMicrotask(() => {
        const changed = this.pending!;
        this.pending = null;
        for (const listener of [...this.listeners]) listener(this.state, changed);
      });
    }
    for (const key of keys) this.pending.add(key);
  }

  putNote(note: Note): void {
    if (note.status === 'dropped') this.state.notes.delete(note.id);
    else this.state.notes.set(note.id, note);
    this.set({ notes: this.state.notes });
  }

  removeNote(id: string): void {
    this.state.notes.delete(id);
    this.set({ notes: this.state.notes, thread: this.state.thread === id ? null : this.state.thread });
  }

  get live(): boolean {
    return this.state.boot?.site.mode === 'production';
  }

  /** Whether what is sent waits for a confirmation in a pinshift tab. */
  get confirms(): boolean {
    return this.state.boot?.confirm === true;
  }

  /** What "Deliver to" lists besides Automatic: the attached sessions, then the open T3 threads that are not among them. */
  choices(): Array<{ session: SessionRef; branch: string | null; waiting: boolean }> {
    const threads = this.state.threads ?? [];
    const same = (a: SessionRef, b: SessionRef) => a.provider === b.provider && a.id === b.id;
    const bound = (this.state.boot?.bindings ?? []).map((b) => {
      const thread = threads.find((t) => same(t.session, b.session));
      return { session: thread?.session ?? b.session, branch: b.branch, waiting: thread?.waiting ?? false };
    });
    return [...bound, ...threads.filter((t) => !bound.some((b) => same(b.session, t.session))).map((t) => ({ ...t, branch: null }))];
  }

  /** The picked session, null for Automatic. A pick that is not offered any more counts as Automatic, as the menu shows it. */
  picked(): SessionRef | null {
    const session = parseSession(this.state.target);
    if (!session) return null;
    const offered = this.choices().some((c) => formatSession(c.session) === this.state.target && !c.waiting);
    const unlisted = session.provider === 't3' && this.state.boot?.site.t3_threads === true && this.state.threads === null;
    return offered || unlisted ? session : null;
  }

  /** Notes on the page the reviewer is looking at, in pin order. */
  here(): Note[] {
    return this.all().filter((n) => n.page.path === this.state.path);
  }

  all(): Note[] {
    return [...this.state.notes.values()].sort((a, b) => a.seq - b.seq);
  }

  /** Drafts that a round would send: on a live site, the ones not already waiting for confirmation. */
  drafts(): Note[] {
    return this.all().filter((n) => n.status === 'draft');
  }

  toCheck(): Note[] {
    return this.all().filter((n) => n.status === 'fixed');
  }
}

export function currentPath(): string {
  return location.pathname + location.search;
}

export function readBuild(config: Config): string | null {
  const meta = document.querySelector(`meta[name="${BUILD_META_NAME}"]`)?.getAttribute('content');
  const global = (window as unknown as { __PINSHIFT_BUILD__?: unknown }).__PINSHIFT_BUILD__;
  const value = meta || (typeof global === 'string' ? global : '') || config.build || '';
  return /^[0-9a-f]{7,40}$/i.test(value.trim()) ? value.trim() : null;
}

export function pageContext(config: Config): PageContext {
  return {
    url: location.href.split('#')[0]!,
    path: currentPath(),
    title: document.title.slice(0, 300),
    viewport: { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 },
    scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
    user_agent: navigator.userAgent.slice(0, 400),
    build: readBuild(config),
  };
}

// ---------- what survives a reload ----------

const TOKEN_KEY = (site: string) => `pinshift:${site}:token`;
const UI_KEY = (site: string) => `pinshift:${site}:ui`;

function read(storage: Storage | null, key: string): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}
function write(storage: Storage | null, key: string, value: string | null): void {
  try {
    if (value === null) storage?.removeItem(key);
    else storage?.setItem(key, value);
  } catch {
    // Storage can be blocked. The overlay then works for this page load only.
  }
}
const local = () => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};
const session = () => {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
};

/** Stands in for a token when the browser's own login on the site is what the gateway checks. Never sent or stored. */
export const SITE_LOGIN = 'site-login';

export function loadToken(site: string): string | null {
  return read(session(), TOKEN_KEY(site)) ?? read(local(), TOKEN_KEY(site));
}

/** A live site keeps the token for the tab only. A staging site keeps it until it expires. */
export function saveToken(site: string, token: string | null, persist: boolean): void {
  write(session(), TOKEN_KEY(site), token);
  write(local(), TOKEN_KEY(site), persist ? token : null);
}

export interface SavedUi {
  view: View;
  /** Puck position as a share of the viewport, so it survives a resize. */
  x: number;
  y: number;
  target: string;
  renew: string | null;
  hinted: boolean;
}

export function loadUi(site: string): SavedUi | null {
  const raw = read(local(), UI_KEY(site));
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<SavedUi>;
    return {
      view: v.view === 'puck' || v.view === 'open' ? v.view : 'hidden',
      x: typeof v.x === 'number' ? v.x : 1,
      y: typeof v.y === 'number' ? v.y : 1,
      target: typeof v.target === 'string' ? v.target : 'auto',
      renew: typeof v.renew === 'string' ? v.renew : null,
      hinted: v.hinted === true,
    };
  } catch {
    return null;
  }
}

export function saveUi(site: string, ui: SavedUi): void {
  write(local(), UI_KEY(site), JSON.stringify(ui));
}
