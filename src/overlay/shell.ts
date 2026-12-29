// The puck, the dock it opens into, and the toasts. On a narrow screen the dock is a bottom sheet.

import { GATEWAY_PATH } from '../shared/api.ts';
import { ic, pullDown, type Ctx } from './ctx.ts';
import { clamp, h, viewport } from './dom.ts';
import type { IconName } from './icons.ts';
import type { Mode } from './state.ts';

const TOOLS: Array<[Mode, IconName, string, string]> = [
  ['comment', 'comment', 'Comment', 'C'],
  ['tweak', 'tweak', 'Tweak', 'T'],
  ['move', 'move', 'Move', 'M'],
  ['region', 'region', 'Region', 'R'],
  ['screen', 'screen', 'Screen', 'S'],
  ['browse', 'browse', 'Browse', 'B'],
];

export const TOOL_HINT: Record<Mode, string> = {
  browse: '',
  comment: 'Click what you want changed.',
  tweak: 'Click an element to change its spacing, type, colours or words.',
  move: 'Click an element, then drag it or pull a handle.',
  region: 'Drag a box around the area.',
  screen: '',
};

export interface Shell {
  redraw(): void;
  hotkeyLabel(): HTMLElement[];
}

export interface ShellHooks {
  toggleNotes(): void;
  hide(): void;
  /** Where the puck sits, as a share of the free viewport. Saved by the caller. */
  position: { x: number; y: number };
  moved(): void;
  /** Leads the reviewer to a new page token. */
  renew(): void;
}

/** Makes `grip` drag `box`. A press that does not travel is a click. */
function draggable(grip: HTMLElement, box: () => HTMLElement, hooks: ShellHooks, size: () => { w: number; h: number }, onClick: () => void): void {
  let start: { x: number; y: number; left: number; top: number; moved: boolean } | null = null;
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const r = box().getBoundingClientRect();
    start = { x: e.clientX, y: e.clientY, left: r.left, top: r.top, moved: false };
    grip.setPointerCapture(e.pointerId);
  });
  grip.addEventListener('pointermove', (e) => {
    if (!start) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (!start.moved && Math.hypot(dx, dy) < 6) return;
    start.moved = true;
    const { w, h: hgt } = size();
    const left = clamp(start.left + dx, 8, viewport().w - w - 8);
    const top = clamp(start.top + dy, 8, viewport().h - hgt - 8);
    // The saved position is that of the puck, which is the right end of the dock.
    hooks.position.x = clamp((left + w - 48 - 8) / Math.max(1, viewport().w - 48 - 16), 0, 1);
    hooks.position.y = clamp((top + (hgt - 48) / 2 - 8) / Math.max(1, viewport().h - 48 - 16), 0, 1);
    box().style.left = `${left}px`;
    box().style.top = `${top}px`;
  });
  // Opening happens on the click, not on the pointer going up: otherwise the click that follows a tap
  // lands on whatever just appeared under the finger, for example the sheet's Hide button.
  let dragged = false;
  grip.addEventListener('pointerdown', () => (dragged = false), true);
  const end = () => {
    if (!start) return;
    dragged = start.moved;
    start = null;
    if (dragged) hooks.moved();
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  grip.addEventListener('click', (e) => {
    e.stopPropagation();
    if (dragged) dragged = false;
    else onClick();
  });
}

export function createShell(ctx: Ctx, hooks: ShellHooks): Shell {
  const { store } = ctx;
  const holder = h('div', { class: 'layer' });
  ctx.ui.append(holder);

  const keys = (): HTMLElement[] =>
    ctx.config.hotkey.split('+').map((k) => h('kbd', null, k === 'ctrl' ? 'Control' : k === 'alt' ? 'Option' : k === 'meta' ? 'Command' : k === 'shift' ? 'Shift' : k.toUpperCase()));

  const puckXY = () => ({
    left: 8 + hooks.position.x * Math.max(0, viewport().w - 48 - 16),
    top: 8 + hooks.position.y * Math.max(0, viewport().h - 48 - 16),
  });

  const counts = () => {
    const drafts = store.drafts().filter((n) => !n.pending.some((p) => p.kind === 'send')).length;
    return { drafts, check: store.toCheck().length, all: store.all().length };
  };

  const sendText = (n: number, short: boolean) => {
    if (!n) return short ? 'Nothing to send' : 'No drafts to send';
    const what = `${n} ${n === 1 ? 'note' : 'notes'}`;
    return store.confirms ? `Review and send ${short ? n : what}` : `Send ${what}`;
  };

  const drawPuck = () => {
    const c = counts();
    const { state } = store;
    const { left, top } = puckXY();
    const label = state.expired
      ? state.loose ? 'Your sign-in on this site did not last.' : ctx.config.login ? 'Your sign-in on this site ended. Sign in again.' : 'Your pinshift session ended. Renew it.'
      : `Open pinshift, ${c.drafts} ${c.drafts === 1 ? 'note' : 'notes'} to send, ${c.check} ${c.check === 1 ? 'fix' : 'fixes'} to check`;
    const face: IconName = state.expired ? 'warn' : state.mode === 'browse' ? 'mark' : (TOOLS.find(([m]) => m === state.mode)?.[1] ?? 'mark');
    const btn = h('button', { type: 'button', class: 'puck-btn', 'aria-label': label, title: label }, ic(face, 22));
    const puck = h(
      'div',
      { class: `puck ${store.live ? 'live' : ''}`, style: `left:${left}px;top:${top}px` },
      btn,
      c.drafts ? h('span', { class: 'badge send' }, ic('pencil', 11), String(c.drafts)) : null,
      c.check ? h('span', { class: 'badge check' }, ic('check', 11), String(c.check)) : null,
    );
    draggable(btn, () => puck, hooks, () => ({ w: 48, h: 48 }), () => (state.expired ? hooks.renew() : store.set({ view: 'open' })));
    holder.replaceChildren(puck);
  };

  let shown: 'puck' | 'dock' | 'sheet' | null = null;

  const toolBtn = ([mode, name, text, key]: (typeof TOOLS)[number], tile: boolean) =>
    h(
      'button',
      { type: 'button', 'aria-pressed': String(store.state.mode === mode), 'aria-keyshortcuts': key, onclick: () => ctx.actions.setMode(mode) },
      ic(name, tile ? 20 : 18),
      h('span', null, text),
      tile ? null : h('span', { class: 'key', 'aria-hidden': 'true' }, key),
    );

  const drawDock = () => {
    const c = counts();
    const { state } = store;
    const handle = h('button', { type: 'button', class: 'handle', 'aria-label': 'Collapse to the puck. Drag to move.', title: 'Collapse. Drag to move.' }, ic('mark', 22));
    const dock = h(
      'div',
      { class: 'dock ink', role: 'toolbar', 'aria-label': 'pinshift' },
      store.live ? h('span', { class: 'livetag' }, ic('warn', 14), 'Live site') : null,
      TOOLS.map((t) => toolBtn(t, false)),
      h('span', { class: 'sep', 'aria-hidden': 'true' }),
      h('button', { type: 'button', 'aria-pressed': String(state.notesOpen), 'aria-keyshortcuts': 'N', onclick: hooks.toggleNotes }, ic('notes'), h('span', null, 'Notes'), h('span', { class: 'count' }, String(c.all))),
      h('button', { type: 'button', class: 'send', disabled: !c.drafts || state.busy, onclick: () => void ctx.actions.send() }, ic(store.confirms ? 'out' : 'send'), h('span', null, sendText(c.drafts, false))),
      h('span', { class: 'sep', 'aria-hidden': 'true' }),
      h('button', { type: 'button', class: 'icon', 'aria-label': 'Hide pinshift until the shortcut', title: `Hide (${ctx.config.hotkey})`, onclick: hooks.hide }, ic('hide')),
      handle,
    );
    holder.replaceChildren(dock);
    // The handle takes the puck's place, so collapsing and opening never makes the puck jump.
    const { left, top } = puckXY();
    const w = dock.offsetWidth;
    dock.style.left = `${clamp(left + 48 + 6 - w, 8, Math.max(8, viewport().w - w - 8))}px`;
    dock.style.top = `${clamp(top - 6, 8, Math.max(8, viewport().h - 60 - 8))}px`;
    draggable(handle, () => dock, hooks, () => ({ w: dock.offsetWidth, h: 60 }), () => store.set({ view: 'puck' }));
  };

  const drawSheet = () => {
    const c = counts();
    const { state } = store;
    const sheet = h(
      'div',
      { class: 'sheet ink', role: 'toolbar', 'aria-label': 'pinshift' },
      h('button', { type: 'button', class: 'grabber', 'aria-label': 'Collapse to the puck', onclick: () => store.set({ view: 'puck' }) }),
      store.live ? h('span', { class: 'livetag', style: 'align-self:flex-start;margin:0' }, ic('warn', 14), 'Live site') : null,
      h(
        'div',
        { class: 'tiles' },
        TOOLS.map((t) => toolBtn(t, true)),
        h('button', { type: 'button', 'aria-pressed': String(state.notesOpen), onclick: hooks.toggleNotes }, ic('notes', 20), h('span', null, `Notes, ${c.all}`)),
      ),
      h('button', { type: 'button', class: 'send', disabled: !c.drafts || state.busy, onclick: () => void ctx.actions.send() }, ic(store.confirms ? 'out' : 'send'), sendText(c.drafts, false)),
      h(
        'div',
        { class: 'foot' },
        h('span', null, `Hidden, it comes back with a two-finger double tap, or from ${ctx.config.login ? `${GATEWAY_PATH}/ on this site` : 'your review link'}.`),
        h('button', { type: 'button', onclick: hooks.hide }, ic('hide', 16), 'Hide'),
      ),
    );
    pullDown(sheet, () => store.set({ view: 'puck' }));
    holder.replaceChildren(sheet);
  };

  return {
    hotkeyLabel: keys,
    redraw() {
      const { view, notesOpen } = store.state;
      const kind = view === 'hidden' ? null : view === 'puck' || store.state.expired ? 'puck' : ctx.compact() ? (notesOpen ? null : 'sheet') : 'dock';
      if (kind === null) holder.replaceChildren();
      else if (kind === 'puck') drawPuck();
      else if (kind === 'sheet') drawSheet();
      else drawDock();
      // Only a change of shape comes in with the entry motion. A redraw of the same thing must not flicker.
      if (kind !== null && kind === shown) holder.firstElementChild?.classList.add('still');
      shown = kind;
    },
  };
}
