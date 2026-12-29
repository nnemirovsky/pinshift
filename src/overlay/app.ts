// Wires the overlay together: the shadow root, the layers, the tools, and the talk with the service.

import { formatSession } from '../shared/api.ts';
import type { ServerEvent } from '../shared/api.ts';
import type { Note, NoteInput } from '../shared/types.ts';
import { HOST_ID, resolveAnchor } from './anchor.ts';
import { ApiFailure, createClient } from './client.ts';
import { openComposer, type Composer } from './composer.ts';
import { Tracker, type Actions, type Ctx, type ShotPlan } from './ctx.ts';
import { h, viewport } from './dom.ts';
import { openMove } from './mover.ts';
import { openPanel, type NotesPanel } from './panel.ts';
import { pickElement, pickRegion, type Tool } from './picker.ts';
import { createPins } from './pins.ts';
import { TOOL_HINT, createShell } from './shell.ts';
import { Store, currentPath, loadUi, readBuild, saveToken, saveUi, type Config, type Mode, type View } from './state.ts';
import { CSS } from './styles.ts';
import { openThread, type ThreadView } from './thread.ts';
import { openTweak } from './tweak.ts';

export interface Overlay {
  show(): void;
  /** The same as `show`. The bookmarklet calls it. */
  on(): void;
  hide(): void;
  toggle(): void;
}

export function startOverlay(config: Config, token: { value: string | null }, arrivedByLink: boolean): Overlay {
  const saved = loadUi(config.site);
  const store = new Store({
    view: 'hidden',
    mode: 'browse',
    notesOpen: false,
    thread: null,
    boot: null,
    notes: new Map(),
    path: currentPath(),
    target: saved?.target ?? 'auto',
    threads: null,
    expired: false,
    loose: false,
    busy: false,
    touch: matchMedia('(pointer: coarse)').matches,
  });
  const position = { x: saved?.x ?? 1, y: saved?.y ?? 1 };
  let renewUrl = config.login ? `${config.service}/` : (saved?.renew ?? null);
  let hinted = saved?.hinted ?? false;

  const ENDED = config.login ? 'Your sign-in on this site ended.' : 'Your pinshift session ended.';
  const RENEW = config.login ? 'Sign in' : 'Renew';
  const LOOSE = 'You signed in, but the sign-in did not last. Something on this site may be replacing its cookie. Whoever runs the site has to look at that.';
  /** The gateway sends a person back here only after it accepted their login. One that is refused this soon after did not run out. */
  const acceptedAt = config.login && arrivedByLink ? Date.now() : null;
  const LOOSE_MS = 60_000;

  // ---------- DOM ----------
  const host = document.createElement('div');
  host.id = HOST_ID;
  host.setAttribute('data-pinshift', '');
  host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647';
  const shadow = host.attachShadow({ mode: config.shadow });
  // A constructed stylesheet is not an inline style, so a strict style-src leaves it alone.
  let style: HTMLStyleElement | null = null;
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    shadow.adoptedStyleSheets = [sheet];
  } catch {
    style = document.createElement('style');
    style.textContent = CSS;
  }
  const pinLayer = h('div', { class: 'layer' });
  const marks = h('div', { class: 'layer' });
  const ui = h('div', { class: 'layer' });
  const toasts = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
  // Pins sit above the active tool's catcher: a click on a pin always opens its note.
  const root = h('div', { class: 'root', hidden: true }, marks, pinLayer, ui, toasts);
  if (style) shadow.append(style);
  shadow.append(root);
  // Typing in our fields must not trigger the page's own shortcuts.
  for (const type of ['keydown', 'keyup', 'keypress'] as const) root.addEventListener(type, (e) => e.stopPropagation());
  const mount = () => (document.body ?? document.documentElement).appendChild(host);

  const client = createClient(config.service, () => token.value, config.login);
  const persist = () => saveUi(config.site, { view: store.state.view, x: position.x, y: position.y, target: store.state.target, renew: renewUrl, hinted });

  // A toast never takes a click meant for the page: only its button does.
  const toast: Ctx['toast'] = (text, action, ms = 6000) => {
    const node = h('div', { class: 'toast' }, h('span', null, text));
    if (action?.href) node.append(h('a', { href: action.href, target: action.href.startsWith(config.service) ? '_blank' : '_self', rel: 'noopener' }, action.label));
    else if (action?.run) node.append(h('button', { type: 'button', onclick: () => (node.remove(), action.run!()) }, action.label));
    toasts.append(node);
    while (toasts.childElementCount > 3) toasts.firstElementChild!.remove();
    if (ms > 0) setTimeout(() => node.remove(), ms);
    return node;
  };
  let hint: HTMLElement | null = null;

  /** Fills the menu under "Deliver to" ahead of time: T3 takes a second or two to list its threads. */
  let listedAt = 0;
  const listThreads = () => {
    if (store.state.view !== 'open' || !store.state.boot?.site.t3_threads || Date.now() - listedAt < 30_000) return;
    listedAt = Date.now();
    client.threads(config.site).then(
      (threads) => {
        // A redraw closes a menu that is open, so only a change is worth one.
        if (JSON.stringify(threads) !== JSON.stringify(store.state.threads)) store.set({ threads });
      },
      () => (listedAt = 0),
    );
  };

  const expire = () => {
    token.value = null;
    if (!config.login) saveToken(config.site, null, false);
    stream?.abort();
    const loose = store.state.loose || (acceptedAt !== null && Date.now() - acceptedAt < LOOSE_MS);
    store.set({ expired: true, loose, mode: 'browse', notesOpen: false, thread: null });
  };
  const renew = () => {
    if (store.state.loose) return toast(LOOSE, undefined, 0);
    if (!renewUrl) return toast('Open your review link again to keep reviewing.');
    location.href = `${renewUrl}${renewUrl.includes('?') ? '&' : '?'}to=${encodeURIComponent(location.href.split('#')[0]!)}`;
  };

  const sayEnded = () => {
    if (store.state.loose) toast(LOOSE, undefined, 0);
    else toast(ENDED, renewUrl ? { label: RENEW, run: renew } : undefined, 0);
  };

  const fail = (error: unknown) => {
    if (error instanceof ApiFailure && error.status === 401) {
      expire();
      sayEnded();
      return;
    }
    toast(error instanceof ApiFailure ? error.message : 'pinshift hit an unexpected problem. Try that again.');
  };

  // ---------- actions ----------
  /** Where a round has to be confirmed, that happens in a tab of the service. It has to be opened inside the click. */
  const confirmTab = () => {
    if (!store.confirms) return null;
    try {
      return window.open('about:blank', '_blank');
    } catch {
      return null;
    }
  };
  const leadToConfirm = (tab: Window | null, url: string | null) => {
    if (!url) return tab?.close();
    if (store.state.boot) store.state.boot.confirm_url = url;
    if (tab && !tab.closed) {
      try {
        tab.opener = null;
      } catch {
        // Some browsers do not let the opener be cleared: the confirmation page severs it itself.
      }
      tab.location.replace(url);
    } else toast('Confirm it in a pinshift tab.', { label: 'Open', href: url }, 0);
  };

  const actions: Actions = {
    async createNote(input: NoteInput, shots: ShotPlan[]) {
      try {
        const { note } = await client.createNote(input);
        store.putNote(note);
        let latest = note;
        for (const plan of shots) {
          const shot = await plan.take();
          if (!shot) continue;
          try {
            latest = (await client.addScreenshot(note.id, shot.blob, plan.role, shot.w, shot.h)).note;
          } catch {
            // A note without its picture is still a note.
          }
        }
        if (latest !== note) store.putNote(keepPending(latest));
        return latest;
      } catch (error) {
        fail(error);
        return null;
      }
    },
    async updateNote(id, patch) {
      try {
        const { note } = await client.updateNote(id, patch);
        store.putNote(keepPending(note));
        return note;
      } catch (error) {
        fail(error);
        return null;
      }
    },
    async deleteNote(id) {
      try {
        await client.deleteNote(id);
        store.removeNote(id);
      } catch (error) {
        fail(error);
      }
    },
    async accept(id) {
      try {
        store.putNote((await client.accept(id)).note);
      } catch (error) {
        fail(error);
      }
    },
    async reopen(id, comment) {
      const tab = confirmTab();
      try {
        const res = await client.reopen(id, comment);
        store.putNote(res.note);
        leadToConfirm(tab, res.confirm_url);
      } catch (error) {
        tab?.close();
        fail(error);
      }
    },
    async message(id, body) {
      const tab = confirmTab();
      try {
        const res = await client.addMessage(id, body);
        store.putNote(res.note);
        leadToConfirm(tab, res.confirm_url);
        return true;
      } catch (error) {
        tab?.close();
        fail(error);
        return false;
      }
    },
    async send() {
      const drafts = store.drafts().filter((n) => !n.pending.some((p) => p.kind === 'send'));
      if (!drafts.length || store.state.busy) return;
      const tab = confirmTab();
      store.set({ busy: true });
      try {
        const picked = store.picked();
        const res = await client.sendRound({ site: config.site, note_ids: drafts.map((n) => n.id), ...(picked ? { target: picked } : {}) });
        for (const note of res.notes) store.putNote(note);
        if (res.confirm_url) leadToConfirm(tab, res.confirm_url);
        else {
          tab?.close();
          const d = res.round?.delivery;
          const who = res.round?.target ? formatSession(res.round.target) : null;
          toast(d?.status === 'sent' ? `Sent ${drafts.length} to ${res.round?.routed_by === 'site' ? 'a new T3 Code thread' : who}.` : `${drafts.length} saved for the agent. ${d?.detail ?? ''}`.trim());
        }
      } catch (error) {
        tab?.close();
        fail(error);
      } finally {
        store.set({ busy: false });
      }
    },
    openThread: (id) => store.set({ thread: id }),
    editDraft(note) {
      closeTool();
      store.set({ mode: 'browse' });
      const el = note.anchor && note.page.path === store.state.path ? resolveAnchor(note.anchor).el : null;
      composer = openComposer(ctx, { el, region: note.region, existing: note, onClose: () => (composer = null) });
    },
    setMode(mode) {
      store.set({ mode, thread: null, ...(compact() && mode !== 'browse' ? { view: 'puck' as View } : {}) });
      hint?.remove();
      hint = TOOL_HINT[mode] ? toast(TOOL_HINT[mode], undefined, 3500) : null;
    },
  };

  /** The service leaves a reviewer's unconfirmed items out of what it broadcasts. Keep the ones known here. */
  const keepPending = (note: Note): Note => {
    const old = store.state.notes.get(note.id);
    return old && old.pending.length && !note.pending.length && note.status === old.status ? { ...note, pending: old.pending } : note;
  };

  const compact = () => viewport().w <= 640;
  const tracker = new Tracker();
  const ctx: Ctx = { config, store, client, ui, marks, tracker, actions, toast, fail, compact };

  // ---------- tools ----------
  let tool: Tool | null = null;
  let toolPanel: { close(): void } | null = null;
  let composer: Composer | null = null;
  let panel: NotesPanel | null = null;
  let thread: ThreadView | null = null;

  const closeTool = () => {
    composer?.close();
    composer = null;
    toolPanel?.close();
    toolPanel = null;
    tool?.stop();
    tool = null;
  };

  const startTool = (mode: Mode) => {
    closeTool();
    if (mode === 'browse' || store.state.view === 'hidden' || store.state.expired) return;
    if (mode === 'comment') {
      tool = pickElement(ctx, (el, shift) => {
        if (composer && shift) return composer.toggleAlso(el);
        composer?.close();
        composer = openComposer(ctx, { el, region: null, onClose: () => (composer = null) });
      });
    } else if (mode === 'screen') {
      // Nothing to pick: the note is about what is in view. The page stays free to scroll while it is written.
      composer = openComposer(ctx, {
        el: null,
        region: null,
        screen: true,
        onClose: () => {
          composer = null;
          if (store.state.mode === 'screen') store.set({ mode: 'browse' });
        },
      });
    } else if (mode === 'region') {
      tool = pickRegion(ctx, (region) => {
        composer?.close();
        composer = openComposer(ctx, { el: null, region, onClose: () => (composer = null) });
      });
    } else {
      const pick = () => {
        tool = pickElement(ctx, (el) => {
          tool?.stop();
          tool = null;
          const reopen = () => {
            toolPanel = null;
            if (store.state.mode === mode && store.state.view !== 'hidden') pick();
          };
          toolPanel = mode === 'tweak' ? openTweak(ctx, el, reopen) : openMove(ctx, el, reopen);
        });
      };
      pick();
    }
  };

  // ---------- service ----------
  let stream: AbortController | null = null;
  let booting: Promise<void> | null = null;

  const onEvent = (event: ServerEvent) => {
    if (store.state.boot) store.state.boot.cursor = event.id;
    if (event.type === 'note.deleted') return store.removeNote(event.note_id);
    if (event.type !== 'note.created' && event.type !== 'note.updated') return;
    const before = store.state.notes.get(event.note.id);
    store.putNote(event.reason === 'sent' || event.reason === 'reopened' || event.reason === 'reviewer_message' ? event.note : keepPending(event.note));
    if (event.reason === 'fixed' && before?.status !== 'fixed') toast(`Note ${event.note.seq} is fixed. Check it.`, { label: 'Open', run: () => store.set({ thread: event.note.id, view: store.state.view === 'hidden' ? 'puck' : store.state.view }) }, 12000);
    else if (event.reason === 'reply') toast(`The agent replied on note ${event.note.seq}.`, { label: 'Open', run: () => store.set({ thread: event.note.id }) }, 10000);
  };

  const listen = async () => {
    stream?.abort();
    const mine = (stream = new AbortController());
    let wait = 1000;
    while (!mine.signal.aborted && token.value) {
      try {
        await client.events(config.site, store.state.boot?.cursor ?? 0, onEvent, mine.signal);
        wait = 1000;
      } catch (error) {
        if (mine.signal.aborted) return;
        if (error instanceof ApiFailure && error.status === 401) return expire();
        wait = Math.min(wait * 2, 30000);
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (mine.signal.aborted) return;
      // The stream ended or broke: fetch the whole picture again, so nothing that happened meanwhile is missed.
      await boot(true).catch(() => undefined);
    }
  };

  const boot = (again = false): Promise<void> => {
    if (booting && !again) return booting;
    const run = (async () => {
      const res = await client.bootstrap(config.site, readBuild(config));
      const notes = new Map<string, Note>();
      for (const note of res.notes) if (note.status !== 'dropped') notes.set(note.id, note);
      renewUrl = res.renew_url;
      if (!config.login) saveToken(config.site, token.value, res.site.mode === 'staging');
      store.set({ boot: res, notes, expired: false, loose: false });
      persist();
    })();
    if (!again) {
      booting = run.catch((error) => {
        booting = null;
        throw error;
      });
      return booting;
    }
    return run;
  };

  const activate = async () => {
    if (!token.value) return expire();
    const first = !store.state.boot;
    try {
      // Coming back from hidden: the stream was closed meanwhile, so fetch the whole picture again.
      if (first) await boot();
      else if (!stream || stream.signal.aborted) await boot(true);
      if (!stream || stream.signal.aborted) void listen();
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 401) {
        expire();
        if (renewUrl) sayEnded();
        else setView('hidden');
      } else fail(error);
    }
  };

  // ---------- drawing ----------
  const shell = createShell(ctx, {
    position,
    moved: persist,
    hide: () => setView('hidden'),
    toggleNotes: () => store.set({ notesOpen: !store.state.notesOpen, thread: null }),
    renew,
  });
  const pins = createPins(ctx, pinLayer);

  const setView = (view: View) => {
    store.set({ view, ...(view === 'hidden' ? { mode: 'browse' as Mode, notesOpen: false, thread: null } : {}) });
  };

  let lastView: View = 'hidden';
  store.on((state, changed) => {
    const shown = lastView === 'hidden' && state.view !== 'hidden';
    lastView = state.view;
    if (changed.has('view')) {
      root.hidden = state.view === 'hidden';
      if (state.view === 'hidden') {
        closeTool();
        stream?.abort();
      } else {
        if (!host.isConnected) mount();
        void activate();
      }
      persist();
    }
    if (changed.has('target')) persist();
    if (changed.has('notesOpen') || changed.has('boot') || changed.has('view')) listThreads();
    // Going between the puck and the dock must not close a note that is being written.
    if (changed.has('mode') || shown || changed.has('expired')) startTool(state.mode);
    if (changed.has('path')) {
      closeTool();
      startTool(store.state.mode);
    }
    if (changed.has('notesOpen') || changed.has('view')) {
      if (state.notesOpen && state.view === 'open' && !panel) panel = openPanel(ctx, () => ((panel = null), store.set({ notesOpen: false })));
      else if ((!state.notesOpen || state.view !== 'open') && panel) {
        const p = panel;
        panel = null;
        p.close();
      }
    }
    if (changed.has('thread')) {
      if (thread && thread.id !== state.thread) {
        const t = thread;
        thread = null;
        t.close();
      }
      if (state.thread && !thread) {
        const id = state.thread;
        thread = openThread(ctx, id, () => {
          thread = null;
          if (store.state.thread === id) store.set({ thread: null });
        });
        if (!thread) store.set({ thread: null });
      }
    }
    if (state.view === 'hidden') return;
    if (changed.has('notes') || changed.has('path') || changed.has('boot') || shown) {
      pins.redraw();
      panel?.redraw();
      thread?.redraw();
    }
    if (changed.has('busy') || changed.has('target') || changed.has('threads')) panel?.redraw();
    shell.redraw();
  });

  // ---------- input ----------
  const wanted = config.hotkey.split('+');
  const isHotkey = (e: KeyboardEvent) =>
    e.ctrlKey === wanted.includes('ctrl') &&
    e.shiftKey === wanted.includes('shift') &&
    e.altKey === wanted.includes('alt') &&
    e.metaKey === wanted.includes('meta') &&
    (e.key.toLowerCase() === wanted[wanted.length - 1] || e.code.toLowerCase() === codeOf(wanted[wanted.length - 1]!));

  const typing = (e: KeyboardEvent) => {
    const t = e.target as Element | null;
    if (shadow.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(shadow.activeElement.tagName)) return true;
    return !!t && t !== host && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || (t as HTMLElement).isContentEditable);
  };

  const api: Overlay = {
    show: () => store.state.view === 'hidden' && setView('puck'),
    on: () => store.state.view === 'hidden' && setView('puck'),
    hide: () => setView('hidden'),
    toggle: () => setView(store.state.view === 'hidden' ? 'puck' : 'hidden'),
  };

  window.addEventListener(
    'keydown',
    (e) => {
      if (isHotkey(e)) {
        e.preventDefault();
        e.stopPropagation();
        return api.toggle();
      }
      const { state } = store;
      if (state.view === 'hidden') return;
      if (e.key === 'Escape') {
        // One level at a time: a slip, the thread, the notes, the tool, then the dock.
        if (composer) composer.close();
        else if (toolPanel) toolPanel.close();
        else if (state.thread) store.set({ thread: null });
        else if (state.notesOpen) store.set({ notesOpen: false });
        else if (state.mode !== 'browse') store.set({ mode: 'browse' });
        else if (state.view === 'open') store.set({ view: 'puck' });
        else return;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (state.view !== 'open' || typing(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      const mode = ({ c: 'comment', t: 'tweak', m: 'move', r: 'region', s: 'screen', b: 'browse' } as Record<string, Mode>)[e.key.toLowerCase()];
      if (mode) actions.setMode(mode);
      else if (e.key.toLowerCase() === 'n') store.set({ notesOpen: !state.notesOpen, thread: null });
      else return;
      e.preventDefault();
      e.stopPropagation();
    },
    true,
  );

  // Two fingers, tapped twice: the way back on a phone, where there is no keyboard.
  let lastTwo = 0;
  window.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length !== 2) return;
      const now = Date.now();
      if (now - lastTwo < 450) {
        lastTwo = 0;
        api.toggle();
      } else lastTwo = now;
    },
    { passive: true, capture: true },
  );

  // Single-page apps change the address without a load.
  const checkPath = () => {
    const path = currentPath();
    if (path !== store.state.path) store.set({ path, thread: null });
  };
  window.addEventListener('popstate', checkPath);
  window.addEventListener('hashchange', checkPath);
  setInterval(() => store.state.view !== 'hidden' && checkPath(), 600);
  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => store.state.view !== 'hidden' && (shell.redraw(), panel?.redraw()), 120);
  });

  // ---------- first paint ----------
  // An ended session never announces itself: the reviewer finds out when they call the overlay.
  // Someone signed in through the site's gateway gets the handle on every page, until they hide it.
  const firstView: View = arrivedByLink ? 'puck' : token.value ? (saved?.view ?? (config.login ? 'puck' : 'hidden')) : 'hidden';
  if (firstView !== 'hidden') {
    setView(firstView);
    if (arrivedByLink && !hinted) {
      hinted = true;
      const node = h('span', null, 'pinshift is here. Drag it anywhere. ', ...shell.hotkeyLabel(), ' hides it and brings it back.');
      const t = h('div', { class: 'toast' }, node);
      toasts.append(t);
      setTimeout(() => t.remove(), 9000);
    }
  }
  return api;
}

function codeOf(key: string): string {
  if (key === '.') return 'period';
  if (key === ',') return 'comma';
  if (key === '/') return 'slash';
  if (/^[a-z]$/.test(key)) return `key${key}`;
  if (/^[0-9]$/.test(key)) return `digit${key}`;
  return key;
}
