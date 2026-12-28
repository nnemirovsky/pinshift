// Small DOM helpers. The overlay has no framework: components build nodes with `h` and replace them on change.

export type Child = Node | string | number | false | null | undefined | Child[];

export interface Props {
  class?: string;
  style?: string;
  text?: string;
  title?: string;
  [key: string]: unknown;
}

function append(parent: Node, child: Child): void {
  if (child === null || child === undefined || child === false) return;
  if (Array.isArray(child)) {
    for (const c of child) append(parent, c);
    return;
  }
  parent.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
}

/**
 * `h('button', { class: 'x', onclick: fn, 'aria-label': 'Close', disabled: true }, 'Text')`.
 * `on*` keys are listeners, `data` keys go through setAttribute, booleans add or leave out the attribute.
 */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Props | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') el.className = String(value);
      else if (key === 'style') el.style.cssText = String(value);
      else if (key === 'text') el.textContent = String(value);
      else if (key === 'value') (el as unknown as HTMLInputElement).value = String(value);
      else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value as EventListener);
      else if (value === true) el.setAttribute(key, '');
      else el.setAttribute(key, String(value));
    }
  }
  append(el, children);
  return el;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON_TAG = /<(\w+)((?:\s+[\w-]+="[^"]*")*)\s*\/>/g;
const ICON_ATTR = /([\w-]+)="([^"]*)"/g;

/**
 * An inline stroke icon. `body` is markup from icons.ts, never page or user text. It is read tag by tag
 * and built with DOM calls, because a site that enforces Trusted Types refuses innerHTML.
 */
export function icon(body: string, size = 18): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const tag of body.matchAll(ICON_TAG)) {
    const shape = document.createElementNS(SVG_NS, tag[1]!);
    for (const attr of (tag[2] ?? '').matchAll(ICON_ATTR)) shape.setAttribute(attr[1]!, attr[2]!);
    svg.appendChild(shape);
  }
  return svg;
}

/**
 * The layout viewport, which fixed layers are laid out in. On a phone page zoomed out to fit,
 * window.innerWidth is the larger visual viewport and would put things outside the layer.
 */
export function viewport(): { w: number; h: number } {
  const el = document.documentElement;
  return { w: el.clientWidth || window.innerWidth, h: el.clientHeight || window.innerHeight };
}

export function clear(node: Node): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** Whitespace collapsed and cut, the way anchors and labels store text. */
export function squash(text: string | null | undefined, max = 200): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '\u2026' : flat;
}

export function cssEscape(value: string): string {
  return typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(value) : value.replace(/[^a-zA-Z0-9_-]/g, (c) => '\\' + c);
}
