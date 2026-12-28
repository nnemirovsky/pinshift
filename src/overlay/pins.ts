// The pins on the page: one per note of this page, glued to the element the note is about.

import type { Note } from '../shared/types.ts';
import { resolveAnchor } from './anchor.ts';
import { pinFace, statusText, type Ctx } from './ctx.ts';
import { h, viewport } from './dom.ts';
import { screenOf } from './picker.ts';

interface Placed {
  note: Note;
  node: HTMLElement;
  el: Element | null;
  /** When the anchor was last looked up, so a page that re-renders gets its pins back. */
  resolvedAt: number;
}

export interface Pins {
  redraw(): void;
  /** Ids of notes of this page whose element could not be found. */
  lost(): Set<string>;
  destroy(): void;
}

export function createPins(ctx: Ctx, layer: HTMLElement): Pins {
  const placed = new Map<string, Placed>();
  const lost = new Set<string>();

  const lookup = (p: Placed) => {
    p.resolvedAt = Date.now();
    p.el = p.note.anchor ? resolveAnchor(p.note.anchor).el : null;
    if (p.note.anchor && !p.el) lost.add(p.note.id);
    else lost.delete(p.note.id);
  };

  const redraw = () => {
    const notes = ctx.store.here();
    const keep = new Set(notes.map((n) => n.id));
    for (const [id, p] of placed) {
      if (keep.has(id)) continue;
      p.node.remove();
      placed.delete(id);
      lost.delete(id);
    }
    for (const note of notes) {
      const old = placed.get(note.id);
      const face = pinFace(note);
      face.style.position = 'static';
      const node = h('button', { type: 'button', style: 'all:unset;position:absolute;pointer-events:auto;cursor:pointer', 'aria-label': `Note ${note.seq}, ${statusText(note)}`, onclick: () => ctx.actions.openThread(note.id) }, face);
      if (old) {
        old.node.replaceWith(node);
        placed.set(note.id, { note, node, el: old.el, resolvedAt: old.note.updated_at === note.updated_at ? old.resolvedAt : 0 });
      } else {
        layer.append(node);
        placed.set(note.id, { note, node, el: null, resolvedAt: 0 });
      }
    }
  };

  const stop = ctx.tracker.add(() => {
    const now = Date.now();
    const taken: Array<[number, number]> = [];
    for (const p of placed.values()) {
      if (p.note.anchor && (!p.el?.isConnected ? now - p.resolvedAt > 700 : now - p.resolvedAt > 5000)) lookup(p);
      let x: number;
      let y: number;
      if (p.el?.isConnected) {
        const r = p.el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) {
          p.node.style.display = 'none';
          continue;
        }
        x = r.right - 12;
        y = r.top - 14;
      } else if (p.note.region) {
        x = p.note.region.x + p.note.region.w - 12 - window.scrollX;
        y = p.note.region.y - 14 - window.scrollY;
      } else if (p.note.anchor) {
        // The element is gone from this page: keep the pin where the element was, so the note stays reachable.
        x = p.note.anchor.rect.x + p.note.anchor.rect.w - 12 - window.scrollX;
        y = p.note.anchor.rect.y - 14 - window.scrollY;
      } else {
        // A note about a whole screen: its pin sits in the corner of that screen, inside it.
        const screen = screenOf(p.note);
        if (!screen) {
          p.node.style.display = 'none';
          continue;
        }
        x = Math.min(screen.x + screen.w - window.scrollX, viewport().w) - 44;
        y = screen.y + 14 - window.scrollY;
      }
      // Notes on the same element fan out to the left instead of covering each other.
      while (taken.some(([tx, ty]) => Math.abs(tx - x) < 30 && Math.abs(ty - y) < 20)) x -= 34;
      taken.push([x, y]);
      const off = y < -40 || y > viewport().h + 10 || x < -60 || x > viewport().w + 10;
      p.node.style.display = off ? 'none' : '';
      // A pin on something that reaches the edge of the window stays whole.
      p.node.style.left = `${Math.max(2, Math.min(x, viewport().w - (p.node.offsetWidth || 46) - 4))}px`;
      p.node.style.top = `${y}px`;
      p.node.firstElementChild?.classList.toggle('lost', !!p.note.anchor && !p.el?.isConnected);
    }
  });

  return {
    redraw,
    lost: () => lost,
    destroy() {
      stop();
      for (const p of placed.values()) p.node.remove();
      placed.clear();
    },
  };
}
