// The notes panel: every note with its status, what needs the reviewer, and where a round goes.

import { formatSession } from '../shared/api.ts';
import type { Note } from '../shared/types.ts';
import { describe } from './anchor.ts';
import { KIND_LABEL, editLines, ic, pullDown, pinFace, sessionLabel, statusText, type Ctx } from './ctx.ts';
import { clear, h } from './dom.ts';

type Scope = 'page' | 'site';
type Filter = 'all' | 'send' | 'check';

export interface NotesPanel {
  close(): void;
  redraw(): void;
}

export function openPanel(ctx: Ctx, onClose: () => void): NotesPanel {
  const { store } = ctx;
  let scope: Scope = 'page';
  let filter: Filter = 'all';

  const panel = h('aside', { class: 'panel', 'aria-label': 'Notes' });
  ctx.ui.append(panel);

  const row = (note: Note): HTMLElement => {
    const here = note.page.path === store.state.path;
    const where = note.anchor ? describe(note.anchor) : note.region ? 'area' : 'screen';
    return h(
      'button',
      {
        type: 'button',
        class: 'note',
        onclick: () => {
          if (here) ctx.actions.openThread(note.id);
          else ctx.toast(`Note ${note.seq} is on ${note.page.path}.`, { label: 'Open that page', href: note.page.url });
        },
      },
      h('span', { class: 'pincol' }, pinFace(note, 'static')),
      h(
        'span',
        { class: 'body' },
        h('span', { class: 'top' }, h('span', { class: 'kind' }, KIND_LABEL[note.kind]), h('span', { class: `status ${note.status}` }, statusText(note))),
        h('span', { class: 'anchor' }, here || scope === 'page' ? where : `${note.page.path}  ${where}`),
        note.comment ? h('span', { class: 'text' }, note.comment.length > 160 ? note.comment.slice(0, 159) + '\u2026' : note.comment) : null,
        editLines(note),
      ),
    );
  };

  const redraw = () => {
    const boot = store.state.boot;
    const here = store.here();
    const all = store.all();
    if (!here.length && all.length && scope === 'page' && filter === 'all') scope = 'site';
    const pool = scope === 'page' ? here : all;
    const drafts = store.drafts();
    const waiting = drafts.filter((n) => n.pending.some((p) => p.kind === 'send'));
    const sendable = drafts.filter((n) => !waiting.includes(n));
    const shown = pool.filter((n) => (filter === 'send' ? n.status === 'draft' : filter === 'check' ? n.status === 'fixed' : true));
    const live = store.live;
    const compact = ctx.compact();
    panel.className = `panel ${compact ? 'sheetform paper' : ''}`;

    const seg = (items: Array<[string, string, number]>, current: string, set: (v: string) => void, cls: string) =>
      h('div', { class: cls, role: 'group' }, items.map(([value, text, n]) => h('button', { type: 'button', 'aria-pressed': String(value === current), onclick: () => (set(value), redraw()) }, text, cls === 'filters' ? h('b', null, String(n)) : ` ${n}`)));

    const picked = store.picked();
    const select = h(
      'select',
      { id: 'ps-deliver', onchange: (e: Event) => store.set({ target: (e.target as HTMLSelectElement).value }) },
      h('option', { value: 'auto' }, boot?.default_target ? `Automatic: ${sessionLabel(boot.default_target)}` : boot?.new_thread ? 'Automatic: a new T3 Code thread' : 'Automatic: whoever picks them up'),
      store.choices().map((c) => h('option', { value: formatSession(c.session), disabled: c.waiting }, sessionLabel(c.session) + (c.branch ? `, ${c.branch}` : '') + (c.waiting ? ' (waits for an answer)' : ''))),
      // Picked earlier, and the list of threads is still on its way.
      picked && !store.choices().some((c) => formatSession(c.session) === formatSession(picked)) ? h('option', { value: formatSession(picked) }, sessionLabel(picked)) : null,
    ) as HTMLSelectElement;
    select.value = picked ? formatSession(picked) : 'auto';

    const sendLabel = sendable.length
      ? store.confirms
        ? `Review and send ${sendable.length} ${sendable.length === 1 ? 'note' : 'notes'}`
        : `Send ${sendable.length} ${sendable.length === 1 ? 'note' : 'notes'}`
      : 'No drafts to send';

    clear(panel);
    const parts: Array<Node | null> = [
      compact ? h('button', { type: 'button', class: 'grabber', 'aria-label': 'Close notes', onclick: () => api.close() }) : null,
      h(
        'div',
        { class: 'head', style: 'align-items:flex-start' },
        h('div', { style: 'min-width:0' }, h('h2', null, 'Notes'), h('div', { class: 'sub' }, `${boot?.site.name ?? ''}${live ? ', live site' : ''}`)),
        h('button', { type: 'button', class: 'x', style: 'margin-top:-10px', 'aria-label': 'Close notes', onclick: () => api.close() }, ic('close')),
      ),
      h('div', { style: 'margin-top:12px' }, seg([['page', 'This page', here.length], ['site', 'All pages', all.length]], scope, (v) => (scope = v as Scope), 'seg')),
      seg([['all', 'All', pool.length], ['send', 'To send', pool.filter((n) => n.status === 'draft').length], ['check', 'To check', pool.filter((n) => n.status === 'fixed').length]], filter, (v) => (filter = v as Filter), 'filters'),
      h('div', { class: 'list' }, shown.length ? shown.map(row) : h('div', { class: 'empty' }, all.length ? 'Nothing here with this filter.' : 'No notes yet. Pick Comment, then click what you want changed.')),
      h(
        'div',
        { class: 'deliver' },
        waiting.length && boot?.confirm_url
          ? h('a', { class: 'btn', href: boot.confirm_url, target: '_blank', rel: 'noopener', style: 'text-decoration:none;color:inherit' }, ic('out', 16), `${waiting.length} waiting for you to confirm`)
          : null,
        h('label', { for: 'ps-deliver' }, 'Deliver to'),
        select,
        h('button', { type: 'button', class: 'btn pink', disabled: !sendable.length || store.state.busy, onclick: () => void ctx.actions.send() }, ic(store.confirms ? 'out' : 'send'), sendLabel),
      ),
    ];
    panel.append(...parts.filter((part): part is Node => part !== null));
  };

  const api: NotesPanel = {
    close() {
      panel.remove();
      onClose();
    },
    redraw,
  };
  pullDown(panel, () => api.close(), '.sheetform > .grabber, .sheetform > .head');
  redraw();
  return api;
}
