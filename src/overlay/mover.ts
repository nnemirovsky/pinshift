// Move: drag an element to nudge it, drop it on a sibling to ask for a new order, pull a handle to
// ask for a size. The page's own DOM is never rearranged: the drag is a held preview, the new order a line.

import type { LayoutEdit } from '../shared/types.ts';
import { cssPath, isOurs } from './anchor.ts';
import { openComposer, type Composer } from './composer.ts';
import { ic, mark, ordinal, type Ctx } from './ctx.ts';
import { h } from './dom.ts';
import { label } from './picker.ts';
import { hold, type Held } from './preview.ts';

export interface MovePanel {
  close(): void;
}

type Grip = 'body' | 'e' | 's' | 'se';

export function openMove(ctx: Ctx, el: Element, onClose: () => void): MovePanel {
  let edit: LayoutEdit | null = null;
  let held: Held | null = null;
  let closed = false;
  let composing = false;
  let nested: Composer | null = null;
  const origin = el.getBoundingClientRect();
  const siblings = el.parentElement ? [...el.parentElement.children].filter((c) => !isOurs(c) && c.getClientRects().length > 0) : [el];

  const catcher = h('div', { class: 'catch move' });
  const dropline = h('span', { class: 'dropline', 'aria-hidden': 'true', style: 'display:none' });
  const ghost = h('span', { class: 'outline ghost', 'aria-hidden': 'true', style: 'display:none' });
  const grips = (['e', 's', 'se'] as const).map((g) => h('span', { class: 'handle-box', 'data-grip': g, style: `cursor:${g === 'e' ? 'ew' : g === 's' ? 'ns' : 'nwse'}-resize` }));
  ctx.marks.append(catcher, ghost, dropline, ...grips);

  const describeEdit = () => {
    if (!edit) return label(el);
    if (edit.type === 'move') return `${edit.dx >= 0 ? 'right' : 'left'} ${Math.abs(edit.dx)}  ${edit.dy >= 0 ? 'down' : 'up'} ${Math.abs(edit.dy)}`;
    if (edit.type === 'resize') return `${edit.from.w} x ${edit.from.h} to ${edit.to.w} x ${edit.to.h}`;
    return `${ordinal(edit.from_index + 1)} to ${ordinal(edit.to_index + 1)}`;
  };
  const unmark = mark(ctx, () => (el.isConnected ? el.getBoundingClientRect() : null), '', describeEdit);
  const stopGrips = ctx.tracker.add(() => {
    const r = el.getBoundingClientRect();
    const at: Record<string, [number, number]> = { e: [r.right - 3, r.top + r.height / 2 - 7], s: [r.left + r.width / 2 - 7, r.bottom - 3], se: [r.right - 3, r.bottom - 3] };
    for (const g of grips) {
      const [x, y] = at[g.dataset.grip!]!;
      g.style.left = `${x}px`;
      g.style.top = `${y}px`;
    }
  });

  const preview = (keyframe: Record<string, string> | null) => {
    held?.cancel();
    held = keyframe ? hold(el, keyframe) : null;
  };

  /** Siblings laid out in a row drop before or after along x, stacked ones along y. */
  const horizontal = (() => {
    const others = siblings.filter((s) => s !== el).map((s) => s.getBoundingClientRect());
    return others.length > 0 && others.filter((r) => Math.abs(r.top - origin.top) < Math.max(8, origin.height / 2)).length >= others.length / 2;
  })();

  const siblingAt = (x: number, y: number): { target: Element; before: boolean } | null => {
    for (const s of siblings) {
      if (s === el) continue;
      const r = s.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return { target: s, before: horizontal ? x < r.left + r.width / 2 : y < r.top + r.height / 2 };
    }
    return null;
  };

  let drag: { grip: Grip; x: number; y: number; base: DOMRect; dx0: number; dy0: number } | null = null;
  const down = (grip: Grip) => (e: PointerEvent) => {
    if (grip === 'body') {
      const r = el.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
    }
    e.preventDefault();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    const moved = edit?.type === 'move' ? edit : null;
    if (grip !== 'body' || !moved) {
      preview(null);
      edit = null;
    }
    drag = { grip, x: e.clientX, y: e.clientY, base: grip === 'body' ? origin : el.getBoundingClientRect(), dx0: grip === 'body' && moved ? moved.dx : 0, dy0: grip === 'body' && moved ? moved.dy : 0 };
    ghost.style.cssText = `left:${origin.left}px;top:${origin.top}px;width:${origin.width}px;height:${origin.height}px`;
    catcher.style.cursor = grip === 'body' ? 'grabbing' : '';
  };
  const move = (e: PointerEvent) => {
    if (!drag) return;
    const dx = Math.round(e.clientX - drag.x);
    const dy = Math.round(e.clientY - drag.y);
    if (drag.grip === 'body') {
      const tx = drag.dx0 + dx;
      const ty = drag.dy0 + dy;
      preview({ translate: `${tx}px ${ty}px` });
      edit = tx || ty ? { type: 'move', dx: tx, dy: ty } : null;
      const over = siblingAt(e.clientX, e.clientY);
      if (over) {
        const r = over.target.getBoundingClientRect();
        dropline.style.cssText = horizontal
          ? `left:${(over.before ? r.left : r.right) - 2}px;top:${r.top - 6}px;width:4px;height:${r.height + 12}px`
          : `left:${r.left - 6}px;top:${(over.before ? r.top : r.bottom) - 2}px;width:${r.width + 12}px;height:4px`;
      } else dropline.style.display = 'none';
    } else {
      const w = Math.max(8, Math.round(drag.base.width + (drag.grip === 's' ? 0 : dx)));
      const hgt = Math.max(8, Math.round(drag.base.height + (drag.grip === 'e' ? 0 : dy)));
      const frame: Record<string, string> = { boxSizing: 'border-box' };
      if (drag.grip !== 's') frame.width = `${w}px`;
      if (drag.grip !== 'e') frame.height = `${hgt}px`;
      preview(frame);
      edit = { type: 'resize', from: { w: Math.round(drag.base.width), h: Math.round(drag.base.height) }, to: { w, h: hgt } };
    }
  };
  const up = (e: PointerEvent) => {
    if (!drag) return;
    const was = drag;
    drag = null;
    catcher.style.cursor = '';
    if (was.grip === 'body') {
      const over = siblingAt(e.clientX, e.clientY);
      const parent = el.parentElement;
      if (over && parent) {
        // Dropped on a sibling: that is a request for a new order, shown as a line, not as a shifted element.
        const all = [...parent.children].filter((c) => !isOurs(c));
        const from = all.indexOf(el);
        const rest = all.filter((c) => c !== el);
        const insert = rest.indexOf(over.target) + (over.before ? 0 : 1);
        preview(null);
        edit = insert === from ? null : { type: 'reorder', parent: cssPath(parent), from_index: from, to_index: insert, before: rest[insert] ? cssPath(rest[insert]!) : null };
        if (!edit) dropline.style.display = 'none';
      } else dropline.style.display = 'none';
    }
    ghost.style.display = edit && edit.type !== 'reorder' ? '' : 'none';
    refresh();
  };
  catcher.addEventListener('pointerdown', down('body'));
  for (const g of grips) g.addEventListener('pointerdown', down(g.dataset.grip as Grip));
  for (const t of [catcher, ...grips]) {
    t.addEventListener('pointermove', move);
    t.addEventListener('pointerup', up);
    t.addEventListener('pointercancel', up);
  }

  const add = h('button', { type: 'button', class: 'btn ink small' }, 'Add as note') as HTMLButtonElement;
  const bar = h(
    'div',
    { class: 'toast', role: 'group', 'aria-label': 'Move', style: 'pointer-events:auto' },
    h('span', null, 'Drag it, drop it on a sibling for a new order, or pull a handle for a size.'),
    add,
    h('button', { type: 'button', onclick: () => (preview(null), (edit = null), (dropline.style.display = 'none'), (ghost.style.display = 'none'), refresh()) }, 'Reset'),
    h('button', { type: 'button', 'aria-label': 'Close move', onclick: () => api.close() }, ic('close', 14)),
  );
  const holder = h('div', { class: 'toasts', style: 'top:auto;bottom:96px' }, bar);
  ctx.ui.append(holder);
  const refresh = () => (add.disabled = !edit);
  refresh();

  add.addEventListener('click', () => {
    if (!edit) return;
    composing = true;
    holder.style.display = 'none';
    catcher.style.display = 'none';
    nested = openComposer(ctx, {
      el,
      region: null,
      kind: 'change',
      layout_edit: edit,
      onClose(saved) {
        composing = false;
        nested = null;
        if (saved) api.close();
        else {
          holder.style.display = '';
          catcher.style.display = '';
        }
      },
    });
  });

  const api: MovePanel = {
    close() {
      if (nested) return nested.close();
      if (closed || composing) return;
      closed = true;
      held?.cancel();
      unmark();
      stopGrips();
      for (const n of [catcher, dropline, ghost, holder, ...grips]) n.remove();
      onClose();
    },
  };
  return api;
}
