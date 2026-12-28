// Choosing things on the page. While a tool is active a transparent catcher takes the pointer, so a
// click never reaches the site's own buttons and links.

import type { Note, Rect } from '../shared/types.ts';
import { describe, isOurs, stableClasses, testIdOf } from './anchor.ts';
import { mark, type Ctx } from './ctx.ts';
import { h } from './dom.ts';

/** The page element under a viewport point, looking through our own layers and into open shadow roots. */
export function elementAt(x: number, y: number): Element | null {
  let el: Element | null = null;
  for (const candidate of document.elementsFromPoint(x, y)) {
    if (!isOurs(candidate)) {
      el = candidate;
      break;
    }
  }
  for (let depth = 0; el?.shadowRoot && depth < 8; depth++) {
    const inner: Element | null = el.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === el) break;
    el = inner;
  }
  if (!el || el === document.documentElement || el === document.body) return null;
  return el;
}

export function label(el: Element): string {
  const r = el.getBoundingClientRect();
  return `${describe({ tag: el.tagName.toLowerCase(), classes: stableClasses(el), test_id: testIdOf(el)?.value ?? null })}  ${Math.round(r.width)} x ${Math.round(r.height)}`;
}

export interface Tool {
  stop(): void;
}

/** Hover to see, click or tap to choose. Arrow up walks to the parent before choosing. */
export function pickElement(ctx: Ctx, onPick: (el: Element, shift: boolean) => void, opts: { cls?: string } = {}): Tool {
  const catcher = h('div', { class: `catch ${opts.cls ?? ''}`, style: 'touch-action:pan-x pan-y' });
  ctx.marks.append(catcher);
  let hovered: Element | null = null;
  const unmark = mark(ctx, () => (hovered?.isConnected ? hovered.getBoundingClientRect() : null), 'dashed', () => (hovered ? label(hovered) : ''));

  const move = (e: PointerEvent) => {
    if (e.pointerType === 'touch') return;
    hovered = elementAt(e.clientX, e.clientY);
  };
  const click = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const el = elementAt(e.clientX, e.clientY);
    if (el) onPick(el, e.shiftKey);
  };
  const key = (e: KeyboardEvent) => {
    if (!hovered || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'ArrowUp' && hovered.parentElement && hovered.parentElement !== document.body) {
      hovered = hovered.parentElement;
      e.preventDefault();
    } else if (e.key === 'Enter') {
      onPick(hovered, e.shiftKey);
      e.preventDefault();
    }
  };
  catcher.addEventListener('pointermove', move);
  catcher.addEventListener('pointerleave', () => (hovered = null));
  catcher.addEventListener('click', click);
  window.addEventListener('keydown', key, true);
  return {
    stop() {
      window.removeEventListener('keydown', key, true);
      unmark();
      catcher.remove();
    },
  };
}

/** Drag a box. Reports it in page coordinates. */
export function pickRegion(ctx: Ctx, onDone: (region: Rect) => void): Tool {
  const catcher = h('div', { class: 'catch' });
  const box = h('span', { class: 'outline dashed', 'aria-hidden': 'true', style: 'display:none' });
  ctx.marks.append(catcher, box);
  let start: { x: number; y: number } | null = null;

  const draw = (e: PointerEvent) => {
    if (!start) return null;
    const x = Math.min(start.x, e.clientX);
    const y = Math.min(start.y, e.clientY);
    const w = Math.abs(e.clientX - start.x);
    const hgt = Math.abs(e.clientY - start.y);
    box.style.cssText = `left:${x}px;top:${y}px;width:${w}px;height:${hgt}px`;
    return { x, y, w, h: hgt };
  };
  catcher.addEventListener('pointerdown', (e) => {
    start = { x: e.clientX, y: e.clientY };
    catcher.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  catcher.addEventListener('pointermove', draw);
  catcher.addEventListener('pointerup', (e) => {
    const r = draw(e);
    start = null;
    box.style.display = 'none';
    if (r && r.w >= 8 && r.h >= 8) onDone({ x: Math.round(r.x + window.scrollX), y: Math.round(r.y + window.scrollY), w: Math.round(r.w), h: Math.round(r.h) });
  });
  catcher.addEventListener('pointercancel', () => {
    start = null;
    box.style.display = 'none';
  });
  return {
    stop() {
      catcher.remove();
      box.remove();
    },
  };
}

/** A page-coordinate rect as the viewport sees it now. */
export function regionRect(region: Rect): DOMRect {
  return new DOMRect(region.x - window.scrollX, region.y - window.scrollY, region.w, region.h);
}

/** The part of the page a note about the whole screen covers, in page coordinates. Null for any other note. */
export function screenOf(note: Pick<Note, 'anchor' | 'region' | 'page'>): Rect | null {
  if (note.anchor || note.region) return null;
  const { scroll, viewport } = note.page;
  return viewport.w > 0 && viewport.h > 0 ? { x: scroll?.x ?? 0, y: scroll?.y ?? 0, w: viewport.w, h: viewport.h } : null;
}

/** A frame just inside `rect`, so the outline of a whole screen is not drawn off its edges. */
export function inset(rect: DOMRect, by = 8): DOMRect {
  return new DOMRect(rect.x + by, rect.y + by, Math.max(0, rect.width - 2 * by), Math.max(0, rect.height - 2 * by));
}
