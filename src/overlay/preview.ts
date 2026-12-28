// Showing a change on the page without changing the page.
// A paused Web Animation holds the new value: it leaves no inline style behind, a framework re-render
// does not wipe it, and cancelling it restores the element exactly. The technique is Tack's
// (github.com/Dkibkalo/tack, MIT). An `!important` author rule still wins over it, which is how a
// locked property is detected.

import { cssPath } from './anchor.ts';

export interface Held {
  cancel(): void;
}

export function hold(el: Element, keyframe: Record<string, string>): Held {
  try {
    const animation = el.animate([keyframe as Keyframe], { duration: 1, fill: 'both' });
    animation.pause();
    animation.currentTime = 1;
    return { cancel: () => animation.cancel() };
  } catch {
    return { cancel() {} };
  }
}

const camel = (property: string) => property.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

export function computed(el: Element, property: string): string {
  return getComputedStyle(el).getPropertyValue(property).trim();
}

/** Bare numbers get `px` where the property takes a length. */
export function normalize(property: string, value: string): string {
  const v = value.trim();
  if (/^-?\d*\.?\d+$/.test(v) && !/^(font-weight|opacity|line-height|z-index|flex-grow|flex-shrink|order)$/.test(property)) return v + 'px';
  return v;
}

export interface Tried {
  held: Held;
  /** What the browser made of the value. */
  computed: string;
  /** True when the preview did not take, because an `!important` rule holds the property. */
  locked: boolean;
  /** False when the browser does not accept the value at all. */
  valid: boolean;
}

let previewSheet: CSSStyleSheet | null = null;

/**
 * The second way to hold a value: a rule in a stylesheet of our own, adopted by the document.
 * Still no inline style on the element. Needed because WebKit drops an animated margin while the
 * same element's font size is animated (seen in WebKit 27.2), and possibly in cases like it.
 */
function holdBySheet(el: Element, property: string, value: string): Held | null {
  const selector = cssPath(el);
  if (selector.includes(' >>> ') || typeof CSSStyleSheet !== 'function' || !('adoptedStyleSheets' in document)) return null;
  try {
    if (!previewSheet) {
      previewSheet = new CSSStyleSheet();
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, previewSheet];
    }
    const sheet = previewSheet;
    const rule = sheet.cssRules[sheet.insertRule(`${selector}{${property}:${value}!important}`, sheet.cssRules.length)];
    return {
      cancel() {
        const at = [...sheet.cssRules].indexOf(rule!);
        if (at >= 0) sheet.deleteRule(at);
      },
    };
  } catch {
    return null;
  }
}

export function tryStyle(el: Element, property: string, value: string): Tried {
  const before = computed(el, property);
  const to = normalize(property, value);
  if (typeof CSS !== 'undefined' && CSS.supports && !CSS.supports(property, to)) return { held: { cancel() {} }, computed: before, locked: false, valid: false };
  let held = hold(el, { [camel(property)]: to });
  let after = computed(el, property);
  if (/^(width|height)$/.test(property)) return { held, computed: after, locked: false, valid: true };
  // What the value would compute to with nothing in its way: ask a probe that inherits from the same parent.
  let expected = after;
  const probe = document.createElement(el.tagName === 'BODY' || el.tagName === 'HTML' ? 'div' : el.tagName);
  try {
    probe.style.cssText = 'position:absolute!important;visibility:hidden!important;pointer-events:none!important';
    probe.style.setProperty(property, to, 'important');
    (el.parentElement ?? document.body).appendChild(probe);
    expected = computed(probe, property);
  } catch {
    // No probe, no lock detection.
  } finally {
    probe.remove();
  }
  let locked = false;
  if (after === before && expected !== before) {
    // The animation did not take. An author's !important explains it. Otherwise it is the engine, and the sheet shows it.
    if (importantRule(el, property)) locked = true;
    else {
      const bySheet = holdBySheet(el, property, to);
      if (bySheet) {
        held.cancel();
        held = bySheet;
        after = computed(el, property);
      }
      locked = after === before;
    }
  }
  return { held, computed: after, locked, valid: true };
}

function eachRule(el: Element, property: string, visit: (rule: CSSStyleRule) => void): void {
  let budget = 4000;
  const walk = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (budget-- <= 0) return;
      if (rule instanceof CSSStyleRule) {
        if (!rule.style.getPropertyValue(property) && !shorthandOf(rule.style, property)) continue;
        try {
          if (el.matches(rule.selectorText)) visit(rule);
        } catch {
          // Selectors this browser cannot parse.
        }
      } else if ('cssRules' in rule) {
        if (rule instanceof CSSMediaRule && !window.matchMedia(rule.conditionText).matches) continue;
        walk((rule as CSSGroupingRule).cssRules);
      }
    }
  };
  for (const sheet of document.styleSheets) {
    try {
      walk(sheet.cssRules);
    } catch {
      // A cross-origin sheet without CORS cannot be read.
    }
  }
}

function importantRule(el: Element, property: string): boolean {
  let found = false;
  eachRule(el, property, (rule) => {
    const short = shorthandOf(rule.style, property);
    if (rule.style.getPropertyPriority(property) === 'important' || (short && rule.style.getPropertyPriority(short) === 'important')) found = true;
  });
  return found;
}

/** Selector of the last author rule that sets `property` on `el`, when the sheets can be read. */
export function ruleFor(el: Element, property: string): string | null {
  let found: string | null = null;
  eachRule(el, property, (rule) => (found = rule.selectorText));
  return found && (found as string).length <= 300 ? found : null;
}

function shorthandOf(style: CSSStyleDeclaration, property: string): string | null {
  const short = property.match(/^(margin|padding|border-radius|font|background|gap)/)?.[1];
  return short && short !== property && style.getPropertyValue(short) ? short : null;
}

/** A previewed text change, put back by `cancel`. */
export function holdText(el: Element, attr: string | null, to: string): Held {
  if (attr) {
    const had = el.hasAttribute(attr);
    const before = attr === 'value' && 'value' in el ? String((el as HTMLInputElement).value) : el.getAttribute(attr);
    if (attr === 'value' && 'value' in el) (el as HTMLInputElement).value = to;
    else el.setAttribute(attr, to);
    return {
      cancel() {
        if (attr === 'value' && 'value' in el) (el as HTMLInputElement).value = before ?? '';
        else if (had && before !== null) el.setAttribute(attr, before);
        else el.removeAttribute(attr);
      },
    };
  }
  // Only the text nodes change: child elements, listeners and framework bookkeeping stay as they are.
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if ((n.nodeValue ?? '').trim()) nodes.push(n as Text);
  if (!nodes.length) return { cancel() {} };
  const before = nodes.map((n) => n.nodeValue);
  const lead = before[0]!.match(/^\s*/)![0];
  const trail = before[before.length - 1]!.match(/\s*$/)![0];
  nodes[0]!.nodeValue = lead + to + (nodes.length === 1 ? trail : '');
  for (let i = 1; i < nodes.length; i++) nodes[i]!.nodeValue = i === nodes.length - 1 ? trail : '';
  return {
    cancel() {
      nodes.forEach((n, i) => {
        n.nodeValue = before[i] ?? '';
      });
    },
  };
}
