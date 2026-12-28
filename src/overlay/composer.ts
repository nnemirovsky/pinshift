// The slip a note is written on.

import type { Anchor, LayoutEdit, Note, NoteInput, NoteKind, Rect, StyleEdit, TextEdit } from '../shared/types.ts';
import { LIMITS } from '../shared/api.ts';
import { buildAnchor, describe } from './anchor.ts';
import { canCaptureScreen, captureElement, captureScreen, type Shot } from './capture.ts';
import { KIND_LABEL, editLines, ic, mark, place, type Ctx, type ShotPlan } from './ctx.ts';
import { h, viewport } from './dom.ts';
import { inset, regionRect, screenOf } from './picker.ts';
import { pageContext } from './state.ts';

export interface ComposerTarget {
  el: Element | null;
  region: Rect | null;
  /** A note about everything in view, with no element and no box. */
  screen?: boolean;
  /** Edits a tool already collected (Tweak, Move). */
  text_edit?: TextEdit | null;
  style_edits?: StyleEdit[];
  layout_edit?: LayoutEdit | null;
  kind?: NoteKind;
  /** Editing this draft instead of writing a new note. */
  existing?: Note;
  /** Runs when the slip closes, saved or not. */
  onClose?: (saved: boolean) => void;
  /** Pictures a tool wants instead of the plain one of the element: before and after its preview. */
  shots?: () => ShotPlan[];
}

export interface Composer {
  close(): void;
  /** Adds or removes a further element the note applies to. */
  toggleAlso(el: Element): void;
  retarget(el: Element): void;
}

export function openComposer(ctx: Ctx, target: ComposerTarget): Composer {
  const { store } = ctx;
  const existing = target.existing;
  let el = target.el;
  let kind: NoteKind = existing?.kind ?? target.kind ?? 'fix';
  const also = new Map<Element, () => void>();
  const live = store.live;
  let wantShot = !!el && store.state.boot?.site.capture === 'element';
  let closed = false;

  // A new note about the screen covers whatever is in view when it is added. A saved one keeps the screen it had.
  const savedScreen = existing ? screenOf(existing) : null;
  const screen = !!target.screen || !!savedScreen;
  let screenShot: { shot: Shot; page: ReturnType<typeof pageContext> } | null = null;

  const rectOf = () => {
    if (el?.isConnected) return el.getBoundingClientRect();
    if (target.region) return regionRect(target.region);
    if (savedScreen) return inset(regionRect(savedScreen));
    return screen ? inset(new DOMRect(0, 0, viewport().w, viewport().h)) : null;
  };
  let unmark = mark(ctx, rectOf);

  const anchorLine = h('span', { class: 'anchor' });
  const alsoLine = h('div', { class: 'hint', style: 'display:none' });
  const describeTarget = () => {
    const a: Pick<Anchor, 'tag' | 'classes' | 'test_id'> | null = el ? buildAnchor(el) : (existing?.anchor ?? null);
    anchorLine.textContent = a ? describe(a) : target.region ? `area ${target.region.w} x ${target.region.h}` : 'this screen';
  };
  describeTarget();

  const text = h('textarea', { id: 'ps-note', maxlength: String(LIMITS.comment_chars), placeholder: target.style_edits?.length || target.layout_edit || target.text_edit ? 'Why, if it is not obvious' : screen ? 'About everything on this screen' : '' }) as HTMLTextAreaElement;
  text.value = existing?.comment ?? '';

  const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Kind of note' });
  const drawSeg = () => {
    seg.replaceChildren(
      ...(['fix', 'change', 'question'] as const).map((k) =>
        h('button', { type: 'button', 'aria-pressed': String(k === kind), onclick: () => ((kind = k), drawSeg()) }, KIND_LABEL[k]),
      ),
    );
  };
  drawSeg();

  const shotBtn = h('button', { type: 'button', class: 'toggle', 'aria-pressed': String(wantShot), onclick: () => ((wantShot = !wantShot), shotBtn.setAttribute('aria-pressed', String(wantShot))) }, ic('camera', 14), 'Element screenshot');
  const parentBtn = h('button', { type: 'button', class: 'btn small', onclick: () => el?.parentElement && el.parentElement !== document.body && api.retarget(el.parentElement) }, ic('up', 14), 'Parent');

  // The real pixels of the tab, taken on the click, with pinshift out of the picture.
  const screenBtn = h('button', { type: 'button', class: 'toggle', 'aria-pressed': 'false' }, ic('camera', 14), 'Screenshot of this screen');
  screenBtn.addEventListener('click', async () => {
    if (screenShot) {
      screenShot = null;
      screenBtn.setAttribute('aria-pressed', 'false');
      return;
    }
    const root = ctx.ui.getRootNode();
    const host = root instanceof ShadowRoot && root.host instanceof HTMLElement ? root.host : null;
    const page = pageContext(ctx.config);
    const shot = await captureScreen(null, () => {
      if (host) host.style.visibility = 'hidden';
      return () => {
        if (host) host.style.visibility = '';
      };
    });
    if (closed) return;
    if (!shot) return void ctx.toast('No screenshot. The browser has to share this tab, not a window or a whole display.');
    screenShot = { shot, page };
    screenBtn.setAttribute('aria-pressed', 'true');
  });

  const add = h('button', { type: 'button', class: 'btn ink grow2' }, existing ? 'Save note' : 'Add note') as HTMLButtonElement;
  const edits = editLines({ text_edit: target.text_edit ?? existing?.text_edit ?? null, style_edits: target.style_edits ?? existing?.style_edits ?? [], layout_edit: target.layout_edit ?? existing?.layout_edit ?? null });

  const slip = h(
    'div',
    { class: 'slip', role: 'dialog', 'aria-label': existing ? `Edit note ${existing.seq}` : 'New note' },
    h('div', { class: 'head' }, ic('pencil', 16), anchorLine, el && !existing ? parentBtn : null),
    live && store.confirms ? h('div', { class: 'livestrip' }, ic('warn', 15), h('span', null, h('b', null, 'Live site. '), 'Nothing reaches an agent until you confirm it in a pinshift tab.')) : null,
    seg,
    edits,
    h('div', { class: 'field' }, h('label', { for: 'ps-note' }, kind === 'question' ? 'What do you want to know?' : 'What should the agent do?'), text),
    alsoLine,
    el && !existing
      ? h(
          'div',
          { class: 'row', style: 'flex-wrap:wrap' },
          shotBtn,
          live && !wantShot ? h('span', { class: 'hint' }, 'Screenshots are off on the live site.') : null,
          !ctx.compact() ? h('span', { class: 'hint' }, 'Shift-click adds elements.') : null,
        )
      : null,
    screen && !existing
      ? h(
          'div',
          { class: 'row', style: 'flex-wrap:wrap' },
          canCaptureScreen() && !ctx.compact() ? screenBtn : null,
          h('span', { class: 'hint' }, live && canCaptureScreen() && !ctx.compact() ? 'Covers what is in view when you add it. A screenshot shows all of it, private data too.' : 'Covers what is in view when you add it. Scroll first if you need to.'),
        )
      : null,
    h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn grow', onclick: () => api.close() }, 'Cancel'), add),
  );
  ctx.ui.append(slip);
  place(ctx, slip, screen ? null : rectOf());
  if (!ctx.compact()) text.focus();

  const drawAlso = () => {
    alsoLine.style.display = also.size ? '' : 'none';
    alsoLine.replaceChildren(`Also applies to ${also.size} more ${also.size === 1 ? 'element' : 'elements'}. `, h('button', { type: 'button', class: 'btn small', style: 'display:inline-flex', onclick: () => (also.forEach((stop) => stop()), also.clear(), drawAlso()) }, 'Clear'));
  };

  const save = async () => {
    const comment = text.value.trim();
    const hasEdits = !!edits;
    if (!comment && !hasEdits) {
      text.focus();
      ctx.toast('Write what should change first.');
      return;
    }
    add.disabled = true;
    try {
      if (existing) {
        const saved = await ctx.actions.updateNote(existing.id, { kind, comment });
        if (saved) finish(true);
        return;
      }
      const input: NoteInput = {
        kind,
        comment: comment || defaultComment(target),
        // With a screenshot, the screen is the one in the picture, wherever the page is by now.
        page: screenShot?.page ?? pageContext(ctx.config),
        anchor: el ? buildAnchor(el) : null,
        also: [...also.keys()].filter((e) => e.isConnected).slice(0, LIMITS.also).map(buildAnchor),
        region: target.region,
        text_edit: target.text_edit ?? null,
        style_edits: target.style_edits ?? [],
        layout_edit: target.layout_edit ?? null,
      };
      const subject = el;
      const picture = screenShot?.shot;
      const shots: ShotPlan[] = picture
        ? [{ role: 'viewport', take: async () => picture }]
        : subject && wantShot
          ? (target.shots?.() ?? [{ role: 'element', take: () => captureElement(subject) }])
          : [];
      const saved = await ctx.actions.createNote(input, shots);
      if (saved) finish(true);
    } finally {
      add.disabled = false;
    }
  };
  add.addEventListener('click', save);
  text.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void save();
    }
  });

  const finish = (saved: boolean) => {
    if (closed) return;
    closed = true;
    unmark();
    also.forEach((stop) => stop());
    slip.remove();
    target.onClose?.(saved);
  };

  const api: Composer = {
    close: () => {
      if (!add.disabled) finish(false);
    },
    toggleAlso(other) {
      if (existing || !el || other === el) return;
      const stop = also.get(other);
      if (stop) {
        stop();
        also.delete(other);
      } else if (also.size < LIMITS.also) {
        also.set(other, mark(ctx, () => (other.isConnected ? other.getBoundingClientRect() : null), 'dashed'));
      }
      drawAlso();
    },
    retarget(next) {
      if (existing) return;
      el = next;
      unmark();
      unmark = mark(ctx, rectOf);
      describeTarget();
      place(ctx, slip, rectOf());
    },
  };
  return api;
}

function defaultComment(target: ComposerTarget): string {
  if (target.layout_edit?.type === 'reorder') return 'Change the order as shown.';
  if (target.layout_edit) return 'Change the position or size as shown.';
  if (target.text_edit && !target.style_edits?.length) return 'Change the text as shown.';
  return 'Apply these changes.';
}
