// Checking a fix on the page the reviewer is looking at. An exact answer only where the note asked
// for something exact (a text, a property value). Anything else is for the reviewer's eyes.

import type { Note } from '../shared/types.ts';
import { deepQuery, resolveAnchor, valueOf } from './anchor.ts';
import { computed, normalize } from './preview.ts';

export interface Verdict {
  /** yes: the page has what was asked. no: it does not, here, yet. look: nothing exact to compare. */
  result: 'yes' | 'no' | 'look';
  text: string;
}

const same = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

export function verify(note: Note, onThisPage: boolean): Verdict {
  if (!onThisPage) return { result: 'look', text: 'Open the page this note is on to check it.' };
  const exact = note.text_edit || note.style_edits.length > 0;
  if (!exact) return { result: 'look', text: 'Nothing exact to compare. Look at the page and decide.' };

  const problems: string[] = [];
  let checked = 0;

  if (note.text_edit && note.anchor) {
    // The text route of the anchor points at the old words, so look the element up by its other routes first.
    const el = resolveAnchor({ ...note.anchor, text: note.text_edit.to }).el ?? resolveAnchor(note.anchor).el;
    if (!el) problems.push('the element is not on this page any more');
    else {
      checked++;
      const now = valueOf(el, note.text_edit.attr);
      if (!same(now, note.text_edit.to)) problems.push(same(now, note.text_edit.from) ? 'the text is still the old one' : `the text reads "${now.slice(0, 60)}"`);
    }
  }

  for (const edit of note.style_edits) {
    const el = deepQuery(edit.target);
    if (!el) {
      problems.push(`${edit.property}: its element is not on this page any more`);
      continue;
    }
    checked++;
    const now = computed(el, edit.property);
    const wanted = edit.computed ?? normalize(edit.property, edit.to);
    if (same(now, wanted) || same(now, edit.to)) continue;
    problems.push(same(now, edit.from) ? `${edit.property} is still ${edit.from}` : `${edit.property} is ${now}, asked for ${edit.to}`);
  }

  if (!problems.length && checked) return { result: 'yes', text: 'Checked on this page: it has what you asked for.' };
  const deploy = note.deployed === false ? ' This page is built from an older commit than the fix.' : '';
  return { result: 'no', text: `Not on this page yet: ${problems.slice(0, 3).join(', ')}.${deploy}` };
}
