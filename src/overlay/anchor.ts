// Turning an element into an Anchor, and an Anchor back into an element.
// Every route goes stale in its own way (a refactor breaks the path, a copy change breaks the text),
// so an anchor carries several and resolving tries them from the most stable to the least.
// The order, and telling the agent about it, follows Tack (github.com/Dkibkalo/tack, MIT).

import type { Anchor, Rect } from '../shared/types.ts';
import { cssEscape, squash } from './dom.ts';

export const HOST_ID = 'pinshift-host';
const TEST_ATTRS = ['data-testid', 'data-test-id', 'data-test', 'data-cy'];
const SHADOW_SEP = ' >>> ';

export function isOurs(node: Node | null): boolean {
  for (let n: Node | null = node; n; n = n.parentNode ?? (n as ShadowRoot).host ?? null) {
    if ((n as Element).id === HOST_ID) return true;
  }
  return false;
}

export function pageRect(el: Element): Rect {
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left + window.scrollX), y: Math.round(r.top + window.scrollY), w: Math.round(r.width), h: Math.round(r.height) };
}

export function testIdOf(el: Element): { attr: string; value: string } | null {
  for (const attr of TEST_ATTRS) {
    const value = el.getAttribute(attr);
    if (value) return { attr, value };
  }
  return null;
}

/** Classes worth showing and matching on: not generated hashes, not state toggles. */
export function stableClasses(el: Element): string[] {
  return [...el.classList].filter(
    (c) =>
      c.length < 40 &&
      !/^(css|sc|jsx|svelte|emotion|chakra|mui|tw)-[a-z0-9]{4,}$/i.test(c) &&
      !/[0-9a-f]{6,}/i.test(c) &&
      !/^(is-|has-)?(active|hover|focus|open|selected|visible|hidden|disabled|loading)$/i.test(c) &&
      !/[:[\]/]/.test(c),
  );
}

function rootOf(el: Element): Document | ShadowRoot {
  const root = el.getRootNode();
  return root instanceof ShadowRoot ? root : document;
}

function unique(root: Document | ShadowRoot, selector: string, el: Element): boolean {
  try {
    const found = root.querySelectorAll(selector);
    return found.length === 1 && found[0] === el;
  } catch {
    return false;
  }
}

/** One step of the path for `el` among its siblings. */
function step(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const parent = el.parentElement;
  let part = tag;
  const classes = stableClasses(el).slice(0, 2);
  if (classes.length) part += classes.map((c) => '.' + cssEscape(c)).join('');
  if (!parent) return part;
  const same = [...parent.children].filter((c) => c.tagName === el.tagName);
  if (same.length > 1) {
    const matching = classes.length ? [...parent.children].filter((c) => c.matches(part)) : same;
    if (matching.length > 1) part = `${tag}:nth-of-type(${same.indexOf(el) + 1})`;
  }
  return part;
}

/** Only what would end the quoted value is escaped, so that an ordinary test id stays readable for the agent. */
const byTestId = (attr: string, value: string): string => `[${attr}="${value.replace(/["\\]/g, '\\$&').replace(/[\n\r\f]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `)}"]`;

/** Shortest path inside one tree (document or one shadow root) that selects only `el`. */
function pathInRoot(el: Element): string {
  const root = rootOf(el);
  const parts: string[] = [];
  for (let node: Element | null = el; node && node.nodeType === 1; node = node.parentElement) {
    const id = node.getAttribute('id');
    const test = testIdOf(node);
    let anchorPart: string | null = null;
    if (id && /^[A-Za-z][\w-]*$/.test(id) && !/\d{4,}|[0-9a-f]{8,}/i.test(id) && unique(root, '#' + cssEscape(id), node)) anchorPart = '#' + cssEscape(id);
    else if (test && unique(root, byTestId(test.attr, test.value), node)) anchorPart = byTestId(test.attr, test.value);
    if (anchorPart) {
      parts.unshift(anchorPart);
      break;
    }
    parts.unshift(step(node));
    if (node !== el && parts.length >= 2 && unique(root, parts.join(' > '), el)) break;
    if (node.tagName === 'BODY' || node.tagName === 'HTML') break;
  }
  // Drop leading steps that are not needed.
  while (parts.length > 1 && unique(root, parts.slice(1).join(' > '), el)) parts.shift();
  return parts.join(' > ');
}

export function cssPath(el: Element): string {
  const segments: string[] = [];
  let node: Element | null = el;
  while (node) {
    segments.unshift(pathInRoot(node));
    const root: Node = node.getRootNode();
    node = root instanceof ShadowRoot ? root.host : null;
  }
  return segments.join(SHADOW_SEP);
}

export function xpath(el: Element): string {
  const parts: string[] = [];
  for (let node: Element | null = el; node && node.nodeType === 1; node = node.parentElement) {
    const id = node.getAttribute('id');
    if (id && /^[A-Za-z][\w-]*$/.test(id) && document.querySelectorAll('#' + cssEscape(id)).length === 1) {
      parts.unshift(`//*[@id="${id}"]`);
      return parts.join('/');
    }
    const tag = node.tagName.toLowerCase();
    const same = node.parentElement ? [...node.parentElement.children].filter((c) => c.tagName === node!.tagName) : [node];
    parts.unshift(same.length > 1 ? `${tag}[${same.indexOf(node) + 1}]` : tag);
  }
  return '/' + parts.join('/');
}

/** Nearest heading before `el` in document order. */
export function headingOf(el: Element): string {
  const isHeading = (n: Element) => /^H[1-6]$/.test(n.tagName) || n.getAttribute('role') === 'heading';
  for (let node: Element | null = el; node && node !== document.documentElement; node = node.parentElement) {
    if (node !== el && isHeading(node)) return squash(node.textContent, 120);
    for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) {
      if (isOurs(prev)) continue;
      if (isHeading(prev)) return squash(prev.textContent, 120);
      const inner = prev.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]');
      if (inner.length) return squash(inner[inner.length - 1]!.textContent, 120);
    }
  }
  return '';
}

export function textOf(el: Element): string {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return squash(el.type === 'password' ? '' : el.placeholder || '', 200);
  return squash((el as HTMLElement).innerText ?? el.textContent, 200);
}

export function labelOf(el: Element): string | null {
  const direct = el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title');
  if (direct) return squash(direct, 120);
  const by = el.getAttribute('aria-labelledby');
  if (by) {
    const text = by
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');
    if (text.trim()) return squash(text, 120);
  }
  const labels = (el as HTMLInputElement).labels;
  if (labels && labels.length) return squash(labels[0]!.textContent, 120);
  return null;
}

/** `file:line:col` when a dev server stamped it on the element or a near ancestor. */
export function sourceOf(el: Element): string | null {
  let depth = 0;
  for (let node: Element | null = el; node && depth < 8; node = node.parentElement, depth++) {
    const get = (name: string) => node!.getAttribute(name);
    const astro = get('data-astro-source-file');
    if (astro) return astro + (get('data-astro-source-loc') ? ':' + get('data-astro-source-loc') : '');
    const inspector = get('data-inspector-relative-path');
    if (inspector) return [inspector, get('data-inspector-line'), get('data-inspector-column')].filter(Boolean).join(':');
    const plain = get('data-v-inspector') || get('data-source') || get('data-source-loc') || get('data-sentry-source-file') || get('data-component-file') || get('data-loc');
    if (plain) return plain;
    // React development builds keep the JSX location on the fiber.
    for (const key in node) {
      if (!key.startsWith('__reactFiber$')) continue;
      const src = (node as unknown as Record<string, { _debugSource?: { fileName?: string; lineNumber?: number; columnNumber?: number } }>)[key]?._debugSource;
      if (src?.fileName) return [src.fileName, src.lineNumber, src.columnNumber].filter((v) => v !== undefined).join(':');
      break;
    }
  }
  return null;
}

export function buildAnchor(el: Element): Anchor {
  return {
    test_id: testIdOf(el)?.value ?? null,
    css: cssPath(el),
    xpath: xpath(el),
    text: textOf(el),
    heading: headingOf(el),
    tag: el.tagName.toLowerCase(),
    classes: stableClasses(el).slice(0, 6),
    role: el.getAttribute('role'),
    label: labelOf(el),
    source: sourceOf(el),
    rect: pageRect(el),
  };
}

/** Short human label for chips and lists: `button.btn-primary`. */
export function describe(anchor: Pick<Anchor, 'tag' | 'classes' | 'test_id'>): string {
  if (anchor.test_id) return `${anchor.tag}[${anchor.test_id}]`;
  return anchor.tag + (anchor.classes[0] ? '.' + anchor.classes[0] : '');
}

/** querySelector that follows ` >>> ` into open shadow roots. */
export function deepQuery(selector: string): Element | null {
  let scope: Document | ShadowRoot = document;
  let found: Element | null = null;
  for (const part of selector.split(SHADOW_SEP)) {
    try {
      found = scope.querySelector(part);
    } catch {
      return null;
    }
    if (!found) return null;
    if (found.shadowRoot) scope = found.shadowRoot;
  }
  return found;
}

export type ResolvedBy = 'test_id' | 'css' | 'text' | 'xpath';

export interface Resolved {
  el: Element | null;
  by: ResolvedBy | null;
}

/** Finds the element an anchor meant on the page as it is now. Null when nothing matches well enough. */
export function resolveAnchor(anchor: Anchor): Resolved {
  if (anchor.test_id) {
    for (const attr of TEST_ATTRS) {
      const hits = document.querySelectorAll(byTestId(attr, anchor.test_id));
      if (hits.length === 1 && !isOurs(hits[0]!)) return { el: hits[0]!, by: 'test_id' };
    }
  }
  const byCss = deepQuery(anchor.css);
  if (byCss && !isOurs(byCss) && byCss.tagName.toLowerCase() === anchor.tag) return { el: byCss, by: 'css' };

  if (anchor.text) {
    const same: Element[] = [];
    for (const candidate of document.getElementsByTagName(anchor.tag)) {
      if (!isOurs(candidate) && textOf(candidate) === anchor.text) same.push(candidate);
      if (same.length > 50) break;
    }
    if (same.length === 1) return { el: same[0]!, by: 'text' };
    if (same.length > 1) {
      const underHeading = same.filter((c) => headingOf(c) === anchor.heading);
      if (underHeading.length === 1) return { el: underHeading[0]!, by: 'text' };
      // Several identical elements: the one closest to where it was.
      const near = (underHeading.length ? underHeading : same)
        .map((c) => ({ c, r: pageRect(c) }))
        .sort((a, b) => Math.hypot(a.r.x - anchor.rect.x, a.r.y - anchor.rect.y) - Math.hypot(b.r.x - anchor.rect.x, b.r.y - anchor.rect.y))[0];
      if (near) return { el: near.c, by: 'text' };
    }
  }
  try {
    const node = document.evaluate(anchor.xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
    if (node instanceof Element && !isOurs(node) && node.tagName.toLowerCase() === anchor.tag) return { el: node, by: 'xpath' };
  } catch {
    // A stale or odd expression is simply no match.
  }
  return { el: null, by: null };
}

/** The value a text edit is about: the element's text, or one attribute. */
export function valueOf(el: Element, attr: string | null): string {
  if (attr) return attr === 'value' && 'value' in el ? String((el as HTMLInputElement).value) : (el.getAttribute(attr) ?? '');
  return ((el as HTMLElement).innerText ?? el.textContent ?? '').replace(/\u00a0/g, ' ').trim();
}

/** Attributes on this element whose text a reviewer may want to retype. */
export function editableAttrs(el: Element): string[] {
  return ['alt', 'placeholder', 'title', 'aria-label', 'href', 'value'].filter((a) => (a === 'value' ? el instanceof HTMLInputElement && /^(button|submit|reset)$/.test(el.type) : el.hasAttribute(a)));
}
