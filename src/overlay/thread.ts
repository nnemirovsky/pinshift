// One note up close: what was asked, what the agent answered, and what the reviewer can do next.
// Everything an agent wrote is put on the page as text, never as markup.

import { LIMITS } from '../shared/api.ts';
import type { Message, Note } from '../shared/types.ts';
import { describe, resolveAnchor } from './anchor.ts';
import { KIND_LABEL, clock, editLines, ic, mark, pinFace, place, sessionLabel, statusText, type Ctx } from './ctx.ts';
import { h } from './dom.ts';
import { inset, regionRect, screenOf } from './picker.ts';
import { verify } from './verify.ts';

export interface ThreadView {
  id: string;
  close(): void;
  redraw(): void;
}

export function openThread(ctx: Ctx, id: string, onClose: () => void): ThreadView | null {
  const { store } = ctx;
  const first = store.state.notes.get(id);
  if (!first) return null;
  let draftReply = '';
  let el: Element | null = null;

  const rectOf = () => {
    const note = store.state.notes.get(id);
    if (!note || note.page.path !== store.state.path) return null;
    if (el?.isConnected) return el.getBoundingClientRect();
    if (note.region) return regionRect(note.region);
    const screen = screenOf(note);
    return screen ? inset(regionRect(screen)) : null;
  };
  const firstScreen = first.page.path === store.state.path ? screenOf(first) : null;
  // A note about a whole screen: bring that screen back when the page has moved on.
  if (firstScreen && Math.abs(window.scrollY - firstScreen.y) + Math.abs(window.scrollX - firstScreen.x) > 40) window.scrollTo(firstScreen.x, firstScreen.y);
  if (first.anchor && first.page.path === store.state.path) {
    el = resolveAnchor(first.anchor).el;
    if (el) {
      const r = el.getBoundingClientRect();
      if (r.bottom < 0 || r.top > window.innerHeight) el.scrollIntoView({ block: 'center', behavior: 'auto' });
    }
  }
  const unmark = mark(ctx, rectOf);
  const slip = h('div', { class: 'slip', role: 'dialog', style: 'width:348px' });
  ctx.ui.append(slip);

  const who = (m: Message) => (m.author.kind === 'reviewer' ? (m.author.name === store.state.boot?.reviewer.name ? 'You' : m.author.name) : m.author.kind === 'agent' ? 'Agent' : 'pinshift');
  const message = (m: Message) =>
    h(
      'div',
      { class: `msg ${m.author.kind === 'agent' ? 'agent' : ''}` },
      h('div', { class: 'who' }, h('b', null, who(m)), m.author.session ? `, ${sessionLabel(m.author.session)}` : '', `, ${clock(m.created_at)}`),
      m.body,
    );

  const act = async (run: () => Promise<unknown>) => {
    for (const b of slip.querySelectorAll('button')) b.disabled = true;
    try {
      await run();
    } finally {
      redraw();
    }
  };

  const redraw = () => {
    const note = store.state.notes.get(id);
    if (!note) return api.close();
    const here = note.page.path === store.state.path;
    const reply = h('textarea', { class: 'small', id: 'ps-reply', maxlength: String(LIMITS.message_chars) }) as HTMLTextAreaElement;
    reply.value = draftReply;
    reply.addEventListener('input', () => (draftReply = reply.value));
    const said = () => reply.value.trim();
    const clearReply = () => (draftReply = '');
    const shot = note.attachments.find((a) => a.role === 'element') ?? note.attachments[0];
    const pendingText = note.pending.length
      ? `Waiting for you to confirm: ${note.pending.map((p) => (p.kind === 'send' ? 'sending it' : p.kind === 'reopen' ? 'sending it back' : 'a message')).join(', ')}.`
      : null;

    const parts: Array<Node | null> = [
      h(
        'div',
        { class: 'head' },
        pinFace(note, 'static'),
        h('span', { class: 'title', style: 'font-size:14px' }, KIND_LABEL[note.kind]),
        h('span', { class: 'anchor' }, note.anchor ? describe(note.anchor) : note.region ? 'area' : 'screen'),
        h('button', { type: 'button', class: 'x', 'aria-label': 'Close note', onclick: () => api.close() }, ic('close')),
      ),
      h('div', { class: 'hint' }, statusText(note) + (note.target ? `. Goes to ${sessionLabel(note.target)}` : '') + (here ? '' : `. On ${note.page.path}`)),
      h('div', { class: 'msg' }, h('div', { class: 'who' }, h('b', null, note.author === store.state.boot?.reviewer.name ? 'You' : note.author), `, ${clock(note.created_at)}`), note.comment),
      editLines(note),
      shot ? h('img', { class: 'shot', src: shot.url, alt: 'Screenshot taken with the note', loading: 'lazy', referrerpolicy: 'no-referrer' }) : null,
      ...note.thread.map(message),
    ];

    if (note.fix && note.status === 'fixed') {
      const verdict = verify(note, here);
      parts.push(
        h(
          'div',
          { class: 'msg agent' },
          h('div', { class: 'who' }, h('b', null, 'Fixed'), note.fix.by ? `, ${sessionLabel(note.fix.by)}` : '', `, ${clock(note.fix.at)}`, note.fix.commit ? `, ${note.fix.commit.slice(0, 7)}` : ''),
          note.fix.summary,
        ),
        h('div', { class: `verdict ${verdict.result === 'yes' ? 'ok' : verdict.result === 'no' ? 'no' : ''}` }, ic(verdict.result === 'yes' ? 'check' : verdict.result === 'no' ? 'warn' : 'dot', 16), h('span', null, verdict.text)),
        note.deployed === false ? h('button', { type: 'button', class: 'btn small', onclick: () => location.reload() }, ic('reload', 14), 'Reload the page') : null,
      );
    }
    if (pendingText) parts.push(h('div', { class: 'livestrip' }, ic('warn', 15), h('span', null, pendingText)));

    const dropBtn = (text: string) =>
      h('button', { type: 'button', class: 'btn', 'aria-label': text, title: text, onclick: () => act(async () => (await ctx.actions.deleteNote(note.id), api.close())) }, ic('trash', 16));

    if (note.status === 'draft') {
      parts.push(
        h(
          'div',
          { class: 'row' },
          dropBtn('Delete this draft'),
          h('button', { type: 'button', class: 'btn grow', onclick: () => (api.close(), ctx.actions.editDraft(note)) }, 'Edit'),
          h('button', { type: 'button', class: 'btn pink grow2', disabled: note.pending.some((p) => p.kind === 'send'), onclick: () => act(() => ctx.actions.send()) }, store.confirms ? 'Review and send' : 'Send drafts'),
        ),
      );
    } else if (note.status === 'fixed') {
      parts.push(
        h('div', { class: 'field' }, h('label', { for: 'ps-reply' }, 'Still wrong? Say what, then reopen.'), reply),
        h(
          'div',
          { class: 'row' },
          h('button', { type: 'button', class: 'btn grow', onclick: () => (said() ? act(async () => (await ctx.actions.reopen(note.id, said()), clearReply())) : (reply.focus(), ctx.toast('Say what is still wrong, so the agent knows what to do.'))) }, 'Reopen'),
          h('button', { type: 'button', class: 'btn green grow2', onclick: () => act(() => ctx.actions.accept(note.id)) }, ic('check', 16), 'Accept'),
        ),
      );
    } else if (note.status === 'accepted') {
      parts.push(
        h('div', { class: 'field' }, h('label', { for: 'ps-reply' }, 'Broke again? Say what, then reopen.'), reply),
        h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn grow', onclick: () => (said() ? act(async () => (await ctx.actions.reopen(note.id, said()), clearReply())) : reply.focus()) }, 'Reopen')),
      );
    } else {
      parts.push(
        h('div', { class: 'field' }, h('label', { for: 'ps-reply' }, 'Add a message for the agent'), reply),
        h(
          'div',
          { class: 'row' },
          dropBtn('Drop this note'),
          h('button', { type: 'button', class: 'btn ink grow', onclick: () => (said() ? act(async () => ((await ctx.actions.message(note.id, said())) ? clearReply() : undefined)) : reply.focus()) }, 'Send message'),
        ),
      );
    }

    const scroll = slip.scrollTop;
    // A redraw can land while the reviewer is typing a reply: keep the caret where it was.
    const typing = (slip.getRootNode() as ShadowRoot).activeElement?.id === 'ps-reply';
    slip.setAttribute('aria-label', `Note ${note.seq}`);
    slip.replaceChildren(...parts.filter((p): p is Node => p !== null));
    place(ctx, slip, rectOf());
    slip.scrollTop = scroll;
    if (typing && reply.isConnected) {
      reply.focus();
      reply.setSelectionRange(reply.value.length, reply.value.length);
    }
  };

  const api: ThreadView = {
    id,
    close() {
      if (!slip.isConnected) return;
      unmark();
      slip.remove();
      onClose();
    },
    redraw,
  };
  redraw();
  return api;
}
