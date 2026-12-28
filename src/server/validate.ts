// Turns request bodies into the contract's types. Text copied from a page is clipped, text a person typed is refused
// when it is too long, and anything of the wrong shape is refused with the name of the field.

import { LIMITS } from '../shared/api.ts';
import type {
  Anchor,
  LayoutEdit,
  NoteInput,
  NoteKind,
  PageContext,
  Rect,
  SessionProvider,
  SessionRef,
  StyleEdit,
  TextEdit,
} from '../shared/types.ts';
import { badRequest } from './errors.ts';

type Dict = Record<string, unknown>;

export function isDict(value: unknown): value is Dict {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function dict(value: unknown, field: string): Dict {
  if (!isDict(value)) throw badRequest(`${field} must be an object.`);
  return value;
}

/** A string a person typed: refused when it is longer than `max`. */
function typed(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw badRequest(`${field} must be a string.`);
  if (value.length > max) throw badRequest(`${field} is ${value.length} characters long, and the limit is ${max}. Shorten it.`);
  return value;
}

/** A string copied from the page: cut to `max`. */
function copied(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw badRequest(`${field} must be a string.`);
  return value.length > max ? value.slice(0, max) : value;
}

function copiedOrNull(value: unknown, field: string, max: number): string | null {
  if (value === null || value === undefined) return null;
  return copied(value, field, max);
}

function finite(value: unknown, field: string, min = -1e7, max = 1e7): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw badRequest(`${field} must be a number.`);
  if (value < min || value > max) throw badRequest(`${field} is out of range.`);
  return value;
}

function parseRect(value: unknown, field: string): Rect {
  const r = dict(value, field);
  return {
    x: finite(r.x, `${field}.x`),
    y: finite(r.y, `${field}.y`),
    w: finite(r.w, `${field}.w`, 0),
    h: finite(r.h, `${field}.h`, 0),
  };
}

function parseAnchor(value: unknown, field: string): Anchor {
  const a = dict(value, field);
  const classesRaw = a.classes === undefined ? [] : a.classes;
  if (!Array.isArray(classesRaw)) throw badRequest(`${field}.classes must be a list of strings.`);
  const css = copied(a.css, `${field}.css`, 2000);
  if (!css) throw badRequest(`${field}.css is empty. Every anchor needs a CSS path.`);
  return {
    test_id: copiedOrNull(a.test_id, `${field}.test_id`, 200),
    css,
    xpath: copied(a.xpath ?? '', `${field}.xpath`, 2000),
    text: copied(a.text ?? '', `${field}.text`, 200),
    heading: copied(a.heading ?? '', `${field}.heading`, 200),
    tag: copied(a.tag ?? '', `${field}.tag`, 40),
    classes: classesRaw.slice(0, 40).map((c, i) => copied(c, `${field}.classes[${i}]`, 100)),
    role: copiedOrNull(a.role, `${field}.role`, 60),
    label: copiedOrNull(a.label, `${field}.label`, 200),
    source: copiedOrNull(a.source, `${field}.source`, 500),
    rect: parseRect(a.rect, `${field}.rect`),
  };
}

function parseTextEdit(value: unknown): TextEdit {
  const t = dict(value, 'text_edit');
  const attr = t.attr === null || t.attr === undefined ? null : copied(t.attr, 'text_edit.attr', 60);
  if (attr !== null && !/^[a-zA-Z][a-zA-Z0-9_:-]*$/.test(attr)) throw badRequest('text_edit.attr is not an attribute name.');
  return {
    attr,
    from: copied(t.from ?? '', 'text_edit.from', LIMITS.text_edit_chars),
    to: typed(t.to, 'text_edit.to', LIMITS.text_edit_chars),
  };
}

function parseStyleEdit(value: unknown, index: number): StyleEdit {
  const field = `style_edits[${index}]`;
  const s = dict(value, field);
  const property = copied(s.property, `${field}.property`, 80);
  if (!/^(--[A-Za-z0-9_-]+|-?[a-z][a-z0-9-]*)$/.test(property)) throw badRequest(`${field}.property is not a CSS property name.`);
  const target = copied(s.target, `${field}.target`, 2000);
  if (!target) throw badRequest(`${field}.target is empty.`);
  return {
    target,
    property,
    from: copied(s.from ?? '', `${field}.from`, 500),
    to: typed(s.to, `${field}.to`, 500),
    computed: copiedOrNull(s.computed, `${field}.computed`, 500),
    locked: s.locked === true,
    rule: copiedOrNull(s.rule, `${field}.rule`, 500),
  };
}

function parseSize(value: unknown, field: string): { w: number; h: number } {
  const s = dict(value, field);
  return { w: finite(s.w, `${field}.w`, 0), h: finite(s.h, `${field}.h`, 0) };
}

function parseLayoutEdit(value: unknown): LayoutEdit {
  const l = dict(value, 'layout_edit');
  if (l.type === 'move') return { type: 'move', dx: finite(l.dx, 'layout_edit.dx'), dy: finite(l.dy, 'layout_edit.dy') };
  if (l.type === 'reorder') {
    return {
      type: 'reorder',
      parent: copied(l.parent, 'layout_edit.parent', 2000),
      from_index: finite(l.from_index, 'layout_edit.from_index', 0, 100000),
      to_index: finite(l.to_index, 'layout_edit.to_index', 0, 100000),
      before: copiedOrNull(l.before, 'layout_edit.before', 2000),
    };
  }
  if (l.type === 'resize') return { type: 'resize', from: parseSize(l.from, 'layout_edit.from'), to: parseSize(l.to, 'layout_edit.to') };
  throw badRequest('layout_edit.type must be move, reorder or resize.');
}

function parseScroll(value: unknown): PageContext['scroll'] {
  if (value === null || value === undefined) return { x: 0, y: 0 };
  const s = dict(value, 'page.scroll');
  return { x: finite(s.x ?? 0, 'page.scroll.x'), y: finite(s.y ?? 0, 'page.scroll.y') };
}

function parsePage(value: unknown): PageContext {
  const p = dict(value, 'page');
  const url = copied(p.url, 'page.url', 2000);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw badRequest('page.url is not an address.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw badRequest('page.url must be an http or https address.');
  const v = dict(p.viewport, 'page.viewport');
  const build = p.build === null || p.build === undefined || p.build === '' ? null : copied(p.build, 'page.build', 80);
  if (build !== null && !/^[0-9A-Za-z._-]+$/.test(build)) throw badRequest('page.build must be a commit id or a tag made of letters, digits, dots, dashes and underscores.');
  const path = typeof p.path === 'string' && p.path ? copied(p.path, 'page.path', 2000) : parsed.pathname + parsed.search;
  return {
    url,
    path,
    title: copied(p.title ?? '', 'page.title', 300),
    viewport: {
      w: finite(v.w, 'page.viewport.w', 0, 100000),
      h: finite(v.h, 'page.viewport.h', 0, 100000),
      dpr: finite(v.dpr ?? 1, 'page.viewport.dpr', 0, 16),
    },
    scroll: parseScroll(p.scroll),
    user_agent: copied(p.user_agent ?? '', 'page.user_agent', 400),
    build,
  };
}

const KINDS: readonly NoteKind[] = ['fix', 'change', 'question'];

function parseKind(value: unknown): NoteKind {
  if (typeof value !== 'string' || !KINDS.includes(value as NoteKind)) throw badRequest('kind must be fix, change or question.');
  return value as NoteKind;
}

function parseAlso(value: unknown): Anchor[] {
  if (!Array.isArray(value)) throw badRequest('also must be a list of anchors.');
  if (value.length > LIMITS.also) throw badRequest(`A note can name at most ${LIMITS.also} further elements, and this one names ${value.length}.`);
  return value.map((a, i) => parseAnchor(a, `also[${i}]`));
}

function parseStyleEdits(value: unknown): StyleEdit[] {
  if (!Array.isArray(value)) throw badRequest('style_edits must be a list.');
  if (value.length > LIMITS.style_edits) throw badRequest(`A note can carry at most ${LIMITS.style_edits} style changes, and this one has ${value.length}.`);
  return value.map(parseStyleEdit);
}

/** Checks a whole note: it has to ask for something. With no anchor and no region it is about the whole screen. */
export function checkNoteContent(note: NoteInput): void {
  if (!note.anchor && !note.region) {
    if (note.also.length || note.text_edit || note.style_edits.length || note.layout_edit) {
      throw badRequest('A note with no anchor and no region is about the whole screen, so it cannot carry element changes or further elements. Send an anchor, or leave those out.');
    }
    if (note.page.viewport.w < 1 || note.page.viewport.h < 1) throw badRequest('A note about the whole screen needs page.viewport, the size of that screen.');
    if (note.comment.trim() === '') throw badRequest('A note about the whole screen needs a comment.');
  }
  const asks = note.comment.trim() !== '' || note.text_edit !== null || note.style_edits.length > 0 || note.layout_edit !== null;
  if (!asks) throw badRequest('A note needs a comment, a text change, a style change or a layout change. Send at least one.');
}

export function parseNoteInput(body: unknown): NoteInput {
  const b = dict(body, 'The request body');
  const note: NoteInput = {
    kind: parseKind(b.kind ?? 'fix'),
    comment: typed(b.comment ?? '', 'comment', LIMITS.comment_chars),
    page: parsePage(b.page),
    anchor: b.anchor === null || b.anchor === undefined ? null : parseAnchor(b.anchor, 'anchor'),
    also: b.also === undefined || b.also === null ? [] : parseAlso(b.also),
    region: b.region === null || b.region === undefined ? null : parseRect(b.region, 'region'),
    text_edit: b.text_edit === null || b.text_edit === undefined ? null : parseTextEdit(b.text_edit),
    style_edits: b.style_edits === undefined || b.style_edits === null ? [] : parseStyleEdits(b.style_edits),
    layout_edit: b.layout_edit === null || b.layout_edit === undefined ? null : parseLayoutEdit(b.layout_edit),
  };
  checkNoteContent(note);
  return note;
}

/** Only the fields that are present. The caller merges and runs checkNoteContent on the result. */
export function parseNotePatch(body: unknown): Partial<NoteInput> {
  const b = dict(body, 'The request body');
  const patch: Partial<NoteInput> = {};
  if ('kind' in b) patch.kind = parseKind(b.kind);
  if ('comment' in b) patch.comment = typed(b.comment, 'comment', LIMITS.comment_chars);
  if ('page' in b) patch.page = parsePage(b.page);
  if ('anchor' in b) patch.anchor = b.anchor === null ? null : parseAnchor(b.anchor, 'anchor');
  if ('also' in b) patch.also = b.also === null ? [] : parseAlso(b.also);
  if ('region' in b) patch.region = b.region === null ? null : parseRect(b.region, 'region');
  if ('text_edit' in b) patch.text_edit = b.text_edit === null ? null : parseTextEdit(b.text_edit);
  if ('style_edits' in b) patch.style_edits = b.style_edits === null ? [] : parseStyleEdits(b.style_edits);
  if ('layout_edit' in b) patch.layout_edit = b.layout_edit === null ? null : parseLayoutEdit(b.layout_edit);
  return patch;
}

const PROVIDERS: readonly SessionProvider[] = ['codecast', 't3', 'claude', 'other'];

/** A SessionRef sent as an object. Null and undefined pass through as null. */
export function parseSessionObject(value: unknown, field = 'session'): SessionRef | null {
  if (value === null || value === undefined) return null;
  const s = dict(value, field);
  if (typeof s.provider !== 'string' || !PROVIDERS.includes(s.provider as SessionProvider)) {
    throw badRequest(`${field}.provider must be codecast, t3 or other.`);
  }
  if (typeof s.id !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(s.id)) {
    throw badRequest(`${field}.id must be 1 to 200 printable characters with no spaces.`);
  }
  const label = s.label === null || s.label === undefined ? null : copied(s.label, `${field}.label`, 120);
  return { provider: s.provider as SessionProvider, id: s.id, label };
}

export function requireString(value: unknown, field: string, max: number): string {
  const text = typed(value, field, max);
  if (text.trim() === '') throw badRequest(`${field} is empty. Say something.`);
  return text;
}

export function optionalString(value: unknown, field: string, max: number): string | null {
  if (value === null || value === undefined || value === '') return null;
  return typed(value, field, max);
}

/**
 * An origin a site may be reviewed from: `https://staging.example.com`, with an optional port.
 * One `*` may stand for one DNS label, for preview deployments: `https://*.example.pages.dev`.
 */
export function parseOrigin(value: unknown, field: string): string {
  const text = typed(value, field, 300).trim().replace(/\/+$/, '');
  const match = /^(https?):\/\/([A-Za-z0-9.*-]+|\[[0-9A-Fa-f:]+\])(:\d{1,5})?$/.exec(text);
  if (!match) throw badRequest(`${field} must be an origin such as https://staging.example.com, with no path. Got "${text}".`);
  const host = match[2] as string;
  const stars = host.split('*').length - 1;
  if (stars > 1 || (stars === 1 && !host.startsWith('*.'))) {
    throw badRequest(`${field} may use one * and only as the first label, for example https://*.example.com.`);
  }
  if (stars === 1 && host.split('.').length < 3) throw badRequest(`${field} is too wide. A * needs at least two labels after it.`);
  return `${match[1]}://${host.toLowerCase()}${match[3] ?? ''}`;
}

export function originMatches(pattern: string, origin: string): boolean {
  const candidate = origin.toLowerCase();
  if (!pattern.includes('*')) return pattern === candidate;
  const [head, tail] = pattern.split('*') as [string, string];
  if (!candidate.startsWith(head) || !candidate.endsWith(tail)) return false;
  const middle = candidate.slice(head.length, candidate.length - tail.length);
  return /^[a-z0-9-]+$/.test(middle);
}
