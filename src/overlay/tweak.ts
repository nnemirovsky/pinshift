// Tweak: change a few properties or the words of an element and watch the page follow.
// What comes out is a request with exact old and new values, not a patch.

import type { StyleEdit, TextEdit } from '../shared/types.ts';
import { LIMITS } from '../shared/api.ts';
import { cssPath, describe, editableAttrs, stableClasses, testIdOf, valueOf } from './anchor.ts';
import { captureElement } from './capture.ts';
import { openComposer, type Composer } from './composer.ts';
import { ic, mark, place, type Ctx, type ShotPlan } from './ctx.ts';
import { h } from './dom.ts';
import { computed, holdText, normalize, ruleFor, tryStyle, type Held } from './preview.ts';

const GROUPS: Array<[string, Array<[string, string]>]> = [
  ['Spacing', [['margin-top', 'Margin top'], ['margin-bottom', 'Margin bottom'], ['padding-top', 'Padding top'], ['padding-bottom', 'Padding bottom'], ['padding-left', 'Padding left'], ['padding-right', 'Padding right'], ['gap', 'Gap']]],
  ['Type', [['font-size', 'Size'], ['font-weight', 'Weight'], ['line-height', 'Line height'], ['letter-spacing', 'Letter spacing'], ['color', 'Colour']]],
  ['Box', [['width', 'Width'], ['height', 'Height'], ['background-color', 'Background'], ['border-radius', 'Radius'], ['opacity', 'Opacity']]],
];

/** rgb(31, 79, 216) reads better as #1F4FD8. Anything with alpha stays as it is. */
export function pretty(value: string): string {
  const m = value.match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/);
  if (m) return '#' + [m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, '0')).join('').toUpperCase();
  return value.replace(/(\.\d{2})\d+px/g, '$1px');
}

interface Row {
  property: string;
  from: string;
  input: HTMLInputElement;
  was: HTMLElement;
  to: HTMLElement;
  held: Held | null;
  value: string;
  computed: string | null;
  locked: boolean;
}

export interface TweakPanel {
  close(): void;
}

export function openTweak(ctx: Ctx, el: Element, onClose: () => void): TweakPanel {
  const rows: Row[] = [];
  let showAfter = true;
  let textHeld: Held | null = null;
  let closed = false;
  let composing = false;
  let nested: Composer | null = null;
  const unmark = mark(ctx, () => (el.isConnected ? el.getBoundingClientRect() : null));

  const count = h('span');
  const add = h('button', { type: 'button', class: 'btn ink grow2' }, count) as HTMLButtonElement;

  // ---------- text ----------
  const attrs = editableAttrs(el);
  const hasText = !!valueOf(el, null) && valueOf(el, null).length <= 2000 && el.querySelectorAll('*').length <= 12;
  const textChoices: Array<string | null> = [...(hasText ? [null] : []), ...attrs.filter((a) => a !== 'href')];
  let textAttr: string | null = textChoices[0] ?? null;
  let textFrom = textChoices.length ? valueOf(el, textAttr) : '';
  const textBox = h('textarea', { class: 'small', id: 'ps-text', maxlength: String(LIMITS.text_edit_chars) }) as HTMLTextAreaElement;
  textBox.value = textFrom;
  const textPick = h('select', { 'aria-label': 'Which text to retype', style: 'height:36px' }, textChoices.map((a) => h('option', { value: a ?? '' }, a ?? 'Text'))) as HTMLSelectElement;

  const applyText = () => {
    textHeld?.cancel();
    textHeld = null;
    if (showAfter && textChoices.length && textBox.value !== textFrom) textHeld = holdText(el, textAttr, textBox.value);
  };
  textBox.addEventListener('input', () => (applyText(), refresh()));
  textPick.addEventListener('change', () => {
    textHeld?.cancel();
    textHeld = null;
    textAttr = textPick.value || null;
    textFrom = valueOf(el, textAttr);
    textBox.value = textFrom;
    refresh();
  });

  // ---------- properties ----------
  const display = computed(el, 'display');
  const groups = GROUPS.map(([title, props]) => {
    const grid = h('div', { class: 'props' });
    for (const [property, name] of props) {
      if (property === 'gap' && !/flex|grid/.test(display)) continue;
      const from = computed(el, property);
      const id = `ps-${property}`;
      const input = h('input', { id, value: pretty(from), spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' }) as HTMLInputElement;
      const was = h('span', { class: 'was' });
      const to = h('span', { class: 'to' });
      const row: Row = { property, from, input, was, to, held: null, value: '', computed: null, locked: false };
      input.addEventListener('input', () => (applyRow(row), refresh()));
      rows.push(row);
      grid.append(h('label', { for: id }, name), was, to, input);
    }
    return h('div', { class: 'group' }, h('div', { class: 'hint' }, title), grid);
  });

  const applyRow = (row: Row) => {
    row.held?.cancel();
    row.held = null;
    row.locked = false;
    row.computed = null;
    const typed = row.input.value.trim();
    const changed = typed !== '' && normalize(row.property, typed) !== row.from && typed.toUpperCase() !== pretty(row.from).toUpperCase();
    row.value = changed ? normalize(row.property, typed) : '';
    row.input.classList.remove('changed', 'locked');
    row.input.removeAttribute('aria-invalid');
    row.input.title = '';
    row.was.textContent = changed ? pretty(row.from) : '';
    row.to.textContent = changed ? 'to' : '';
    if (!changed) return;
    const tried = tryStyle(el, row.property, row.value);
    if (!tried.valid) {
      row.value = '';
      row.input.setAttribute('aria-invalid', 'true');
      row.input.title = 'The browser does not accept this value.';
      row.was.textContent = '';
      row.to.textContent = '';
      return;
    }
    row.locked = tried.locked;
    row.computed = tried.computed !== row.value ? tried.computed : null;
    row.input.classList.add(tried.locked ? 'locked' : 'changed');
    if (tried.locked) row.input.title = 'An !important rule holds this property, so the preview cannot show it. The request is still recorded.';
    if (showAfter) row.held = tried.held;
    else tried.held.cancel();
  };

  const changedRows = () => rows.filter((r) => r.value);
  const textChanged = () => textChoices.length > 0 && textBox.value !== textFrom && textBox.value.trim() !== '';
  const refresh = () => {
    const n = changedRows().length + (textChanged() ? 1 : 0);
    count.textContent = n ? `Add ${n} ${n === 1 ? 'change' : 'changes'} as note` : 'Change something first';
    add.disabled = n === 0;
  };

  const setAfter = (after: boolean) => {
    showAfter = after;
    for (const row of rows) {
      row.held?.cancel();
      row.held = null;
      if (after && row.value && !row.locked) row.held = tryStyle(el, row.property, row.value).held;
    }
    applyText();
    drawSeg();
  };
  const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Preview' });
  const drawSeg = () =>
    seg.replaceChildren(
      h('button', { type: 'button', 'aria-pressed': String(!showAfter), onclick: () => setAfter(false) }, 'Before'),
      h('button', { type: 'button', 'aria-pressed': String(showAfter), onclick: () => setAfter(true) }, 'After'),
    );
  drawSeg();

  const reset = () => {
    for (const row of rows) {
      row.input.value = pretty(row.from);
      applyRow(row);
    }
    textBox.value = textFrom;
    applyText();
    refresh();
  };

  const collect = (): { style_edits: StyleEdit[]; text_edit: TextEdit | null } => {
    const target = cssPath(el);
    return {
      style_edits: changedRows()
        .slice(0, LIMITS.style_edits)
        .map((r) => ({ target, property: r.property, from: r.from, to: r.value, computed: r.computed, locked: r.locked, rule: ruleFor(el, r.property) })),
      text_edit: textChanged() ? { attr: textAttr, from: textFrom, to: textBox.value } : null,
    };
  };

  add.addEventListener('click', () => {
    const edits = collect();
    composing = true;
    slip.style.display = 'none';
    const shots = (): ShotPlan[] => [
      { role: 'element', take: async () => (setAfter(false), captureElement(el)) },
      { role: 'after', take: async () => (setAfter(true), captureElement(el)) },
    ];
    nested = openComposer(ctx, {
      el,
      region: null,
      kind: 'change',
      ...edits,
      shots,
      onClose(saved) {
        composing = false;
        nested = null;
        if (saved) api.close();
        else slip.style.display = '';
      },
    });
  });

  const tagLine = describe({ tag: el.tagName.toLowerCase(), classes: stableClasses(el), test_id: testIdOf(el)?.value ?? null });
  const slip = h(
    'div',
    { class: 'slip', role: 'dialog', 'aria-label': 'Tweak' },
    h('div', { class: 'head' }, h('span', { class: 'title' }, 'Tweak'), h('span', { class: 'anchor', style: 'margin-left:auto;text-align:right' }, tagLine), h('button', { type: 'button', class: 'x', 'aria-label': 'Close tweak', onclick: () => api.close() }, ic('close'))),
    h('div', { class: 'hint' }, 'A preview on your screen only. The site does not change until the agent ships it.'),
    seg,
    textChoices.length ? h('div', { class: 'field' }, h('div', { class: 'row' }, h('label', { for: 'ps-text', class: 'grow' }, 'Retype'), textChoices.length > 1 ? textPick : null), textBox) : null,
    groups,
    h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn grow', onclick: reset }, 'Reset'), add),
  );
  ctx.ui.append(slip);
  place(ctx, slip, el.getBoundingClientRect());
  refresh();

  const api: TweakPanel = {
    close() {
      // One level at a time: the note being written closes first, and the tweak comes back.
      if (nested) return nested.close();
      if (closed || composing) return;
      closed = true;
      for (const row of rows) row.held?.cancel();
      textHeld?.cancel();
      unmark();
      slip.remove();
      onClose();
    },
  };
  return api;
}
