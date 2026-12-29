// What every part of the overlay is handed: the service client, the state, the layers it may draw in,
// and the few helpers they all need.

import type { Note, NoteInput, NoteStatus, SessionRef } from '../shared/types.ts';
import type { Shot } from './capture.ts';
import type { Client } from './client.ts';
import { h, icon, clamp, viewport } from './dom.ts';
import { pulledAway } from './pull.ts';
import { ICONS, type IconName } from './icons.ts';
import type { Config, Store } from './state.ts';

/** A picture to take once the note exists. `take` runs in order, so a tool can switch its preview off and on between them. */
export interface ShotPlan {
  role: 'element' | 'after' | 'viewport';
  take: () => Promise<Shot | null>;
}

export interface Actions {
  createNote(input: NoteInput, shots: ShotPlan[]): Promise<Note | null>;
  updateNote(id: string, patch: Partial<NoteInput>): Promise<Note | null>;
  deleteNote(id: string): Promise<void>;
  accept(id: string): Promise<void>;
  reopen(id: string, comment: string): Promise<void>;
  message(id: string, body: string): Promise<boolean>;
  send(): Promise<void>;
  openThread(id: string | null): void;
  editDraft(note: Note): void;
  setMode(mode: Store['state']['mode']): void;
}

export interface Ctx {
  config: Config;
  store: Store;
  client: Client;
  /** Panels, slips, dock. Children take pointer input. */
  ui: HTMLElement;
  /** Outlines, chips, the input catcher of the active tool. Sits under `ui`. */
  marks: HTMLElement;
  tracker: Tracker;
  actions: Actions;
  toast(text: string, action?: { label: string; run?: () => void; href?: string }, ms?: number): HTMLElement;
  fail(error: unknown): void;
  /** True on a narrow or touch-first screen, where slips become bottom sheets. */
  compact(): boolean;
}

export const ic = (name: IconName, size = 18) => icon(ICONS[name], size);

/** Keeps drawn marks glued to page elements while the page scrolls, resizes or re-renders. */
export class Tracker {
  private items = new Set<() => void>();
  private frame = 0;

  add(update: () => void): () => void {
    this.items.add(update);
    update();
    if (!this.frame) this.frame = requestAnimationFrame(this.tick);
    return () => {
      this.items.delete(update);
    };
  }

  private tick = () => {
    this.frame = 0;
    if (!this.items.size) return;
    for (const update of [...this.items]) {
      try {
        update();
      } catch {
        // One mark that cannot be placed must not stop the others.
      }
    }
    this.frame = requestAnimationFrame(this.tick);
  };
}

/** An outline that follows `rectOf`. Returns its remover. */
export function mark(ctx: Ctx, rectOf: () => DOMRect | null, cls = '', label?: () => string): () => void {
  const box = h('span', { class: `outline ${cls}`, 'aria-hidden': 'true' });
  const chip = label ? h('span', { class: 'chip', 'aria-hidden': 'true' }) : null;
  ctx.marks.append(box);
  if (chip) ctx.marks.append(chip);
  const stop = ctx.tracker.add(() => {
    const r = rectOf();
    if (!r || (r.width === 0 && r.height === 0)) {
      box.style.display = 'none';
      if (chip) chip.style.display = 'none';
      return;
    }
    box.style.cssText = `left:${r.left - 4}px;top:${r.top - 4}px;width:${r.width + 8}px;height:${r.height + 8}px`;
    if (chip && label) {
      chip.textContent = label();
      const above = r.top - 30;
      chip.style.cssText = `left:${clamp(r.left - 4, 8, viewport().w - 60)}px;top:${above >= 4 ? above : Math.min(r.bottom + 8, viewport().h - 28)}px`;
    }
  });
  return () => {
    stop();
    box.remove();
    chip?.remove();
  };
}

/** Puts a slip next to `near` without covering it when there is room: right, left, below, above. */
export function place(ctx: Ctx, slip: HTMLElement, near: DOMRect | null): void {
  if (ctx.compact()) {
    slip.classList.add('sheetform', 'paper');
    slip.style.left = slip.style.top = '';
    return;
  }
  slip.classList.remove('sheetform');
  const vw = viewport().w;
  const vh = viewport().h;
  const w = slip.offsetWidth || 328;
  const hgt = slip.offsetHeight || 320;
  let x = vw - w - 24;
  let y = 96;
  if (near) {
    const gap = 16;
    if (near.right + gap + w <= vw - 8) x = near.right + gap;
    else if (near.left - gap - w >= 8) x = near.left - gap - w;
    // No room beside it. Under a wide element the far end is the quiet one: its text starts at the near end.
    else x = near.width > vw * 0.6 ? vw - w - 24 : clamp(near.left, 8, vw - w - 8);
    y = near.top - 24;
    if (x < near.right + gap && x + w > near.left - gap) y = near.bottom + gap + hgt <= vh - 8 ? near.bottom + gap : near.top - gap - hgt;
  }
  slip.style.left = `${clamp(x, 8, vw - w - 8)}px`;
  slip.style.top = `${clamp(y, 8, Math.max(8, vh - hgt - 84))}px`;
}

/**
 * Lets a finger pull a bottom sheet down to close it. `zone` limits where the pull may start, for a sheet with a list to scroll.
 * The styles give that place `touch-action:none`: otherwise the browser takes the touch and scrolls the page behind.
 */
export function pullDown(sheet: HTMLElement, close: () => void, zone?: string): void {
  let pull: { id: number; y: number; moved: boolean; trail: Array<{ by: number; at: number }> } | null = null;
  let pulled = false;
  sheet.addEventListener('pointerdown', (e) => {
    pulled = false;
    if (!e.isPrimary || e.button !== 0 || (zone && !(e.target as Element).closest(zone))) return;
    pull = { id: e.pointerId, y: e.clientY, moved: false, trail: [{ by: 0, at: e.timeStamp }] };
  });
  sheet.addEventListener('pointermove', (e) => {
    if (!pull || e.pointerId !== pull.id) return;
    const by = Math.max(0, e.clientY - pull.y);
    if (!pull.moved) {
      if (by < 10) return;
      pull.moved = true;
      sheet.setPointerCapture(e.pointerId);
      sheet.classList.remove('back');
      sheet.classList.add('still');
    }
    pull.trail.push({ by, at: e.timeStamp });
    sheet.style.transform = `translateY(${by}px)`;
  });
  const end = (e: PointerEvent) => {
    if (!pull || e.pointerId !== pull.id) return;
    const { trail, moved } = pull;
    pull = null;
    if (!moved) return;
    pulled = true;
    if (e.type === 'pointerup' && pulledAway(trail, e.timeStamp, sheet.offsetHeight)) return close();
    sheet.classList.add('back');
    sheet.style.transform = '';
  };
  sheet.addEventListener('pointerup', end);
  sheet.addEventListener('pointercancel', end);
  // A pull that began on a button must not press it.
  sheet.addEventListener('click', (e) => {
    if (!pulled) return;
    pulled = false;
    e.stopPropagation();
    e.preventDefault();
  }, true);
}

const GLYPH: Record<Exclude<NoteStatus, 'dropped'>, IconName> = { draft: 'pencil', open: 'dot', claimed: 'hourglass', fixed: 'check', accepted: 'checks' };

/** The pin for a note: its number and a glyph for its status, so status never rests on colour alone. */
export function pinFace(note: Pick<Note, 'seq' | 'status'>, extra = ''): HTMLElement {
  const status = note.status === 'dropped' ? 'accepted' : note.status;
  return h('span', { class: `pin ${status} ${extra}` }, ic(GLYPH[status], 13), status === 'accepted' ? null : String(note.seq));
}

export function statusText(note: Note): string {
  if (note.pending.some((p) => p.kind === 'send')) return 'Waiting for you to confirm';
  switch (note.status) {
    case 'draft':
      return 'Draft';
    case 'open':
      return note.reopened ? 'Sent back, waiting' : 'Sent, waiting';
    case 'claimed':
      return 'Agent is on it';
    case 'fixed':
      return 'Fixed, check it';
    case 'accepted':
      return 'Accepted';
    default:
      return 'Dropped';
  }
}

export const KIND_LABEL = { fix: 'Fix', change: 'Change', question: 'Question' } as const;

export function sessionLabel(session: SessionRef | null): string {
  if (!session) return 'no session';
  const app = session.provider === 't3' ? 'T3 Code' : session.provider === 'claude' ? 'Claude Code' : session.provider === 'codecast' ? 'codecast' : 'agent';
  return `${app}, ${session.label || session.id.slice(0, 8)}`;
}

/** The exact edits of a note, one per line, for lists and threads. */
export function editLines(note: Pick<Note, 'text_edit' | 'style_edits' | 'layout_edit'>): HTMLElement | null {
  const lines: Array<[string, string]> = [];
  if (note.text_edit) lines.push([note.text_edit.attr ?? 'text', `"${note.text_edit.from}" to "${note.text_edit.to}"`]);
  for (const e of note.style_edits) lines.push([e.property, `${e.from} to ${e.to}${e.locked ? ' (locked by !important)' : ''}`]);
  const l = note.layout_edit;
  if (l?.type === 'move') lines.push(['move', `${l.dx >= 0 ? 'right' : 'left'} ${Math.abs(l.dx)}px, ${l.dy >= 0 ? 'down' : 'up'} ${Math.abs(l.dy)}px`]);
  if (l?.type === 'resize') lines.push(['size', `${l.from.w} x ${l.from.h} to ${l.to.w} x ${l.to.h}`]);
  if (l?.type === 'reorder') lines.push(['order', `${ordinal(l.from_index + 1)} to ${ordinal(l.to_index + 1)}`]);
  if (!lines.length) return null;
  return h('div', { class: 'edits' }, lines.map(([k, v]) => h('div', null, h('span', null, k + ' '), v)));
}

export function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] ?? s[v] ?? s[0]!);
}

export function clock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const today = new Date().toDateString() === d.toDateString();
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return today ? time : `${d.getDate()} ${d.toLocaleString('en', { month: 'short' })}, ${time}`;
}
