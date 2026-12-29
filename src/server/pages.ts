// The few HTML pages the service shows a person itself: review link errors, the confirmation page and its result.
// No scripts anywhere. Every value that came from a reviewer or a page goes through esc().

import { formatSession } from '../shared/api.ts';
import type { Note } from '../shared/types.ts';
import type { ConfirmItem, ConfirmResult, ConfirmView } from './core.ts';

export function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const STYLE = `
:root { color-scheme: light dark; --ink: #17181C; --paper: #FAF9F7; --line: #E3E0DA; --soft: #6B6D76; --accent: #FF7A3D; --card: #FFFFFF; }
@media (prefers-color-scheme: dark) { :root { --ink: #F1EFEA; --paper: #17181C; --line: #33353D; --soft: #A0A2AB; --card: #1F2026; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 720px; margin: 0 auto; padding: 40px 20px 64px; }
.brand { font-weight: 700; letter-spacing: 0.02em; color: var(--accent); margin: 0 0 24px; }
h1 { font-size: 26px; line-height: 1.25; margin: 0 0 8px; }
h2 { font-size: 16px; margin: 32px 0 12px; }
p { margin: 0 0 12px; }
.soft { color: var(--soft); }
.item { display: block; background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; margin: 0 0 12px; }
.item-head { display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap; font-weight: 600; }
.tag { font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--soft); border: 1px solid var(--line); border-radius: 999px; padding: 1px 8px; }
.quote { white-space: pre-wrap; overflow-wrap: anywhere; margin: 8px 0 0; }
.detail { margin: 8px 0 0; padding: 0; list-style: none; font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; }
.detail li { margin: 0 0 2px; }
.minus { color: #B4281E; }
.plus { color: #1F7A3A; }
@media (prefers-color-scheme: dark) { .minus { color: #FF8A7E; } .plus { color: #7FD79A; } }
.shot { display: block; max-width: 100%; max-height: 220px; margin: 10px 0 0; border: 1px solid var(--line); border-radius: 6px; }
.choice { display: flex; gap: 10px; align-items: baseline; padding: 8px 0; }
input[type=checkbox], input[type=radio] { accent-color: var(--accent); }
button { margin-top: 24px; font: inherit; font-weight: 600; color: #17181C; background: var(--accent); border: 0; border-radius: 8px; padding: 12px 22px; cursor: pointer; }
button:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="same-origin">
<title>${esc(title)} · pinshift</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<p class="brand">pinshift</p>
${body}
</main>
</body>
</html>
`;
}

export function messagePage(title: string, message: string): string {
  return page(title, `<h1>${esc(title)}</h1>\n<p>${esc(message)}</p>`);
}

function pagePath(note: Note): string {
  return note.page.path || '/';
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function noteDetail(note: Note): string {
  const lines: string[] = [];
  if (note.text_edit) {
    const what = note.text_edit.attr ? `attribute ${note.text_edit.attr}` : 'text';
    lines.push(`<li class="soft">${esc(what)}</li>`);
    lines.push(`<li class="minus">- ${esc(clip(note.text_edit.from, 2000))}</li>`);
    lines.push(`<li class="plus">+ ${esc(clip(note.text_edit.to, 2000))}</li>`);
  }
  for (const edit of note.style_edits) {
    lines.push(`<li class="minus">- ${esc(edit.property)}: ${esc(edit.from)}</li>`);
    lines.push(`<li class="plus">+ ${esc(edit.property)}: ${esc(edit.to)}</li>`);
  }
  const layout = note.layout_edit;
  if (layout?.type === 'move') lines.push(`<li>move by ${esc(layout.dx)} px, ${esc(layout.dy)} px</li>`);
  else if (layout?.type === 'reorder') lines.push(`<li>move from position ${esc(layout.from_index + 1)} to ${esc(layout.to_index + 1)}</li>`);
  else if (layout?.type === 'resize') lines.push(`<li>resize from ${esc(layout.from.w)} x ${esc(layout.from.h)} to ${esc(layout.to.w)} x ${esc(layout.to.h)}</li>`);
  const anchor = note.anchor;
  if (anchor) {
    const where = anchor.source ?? (anchor.test_id ? `test id ${anchor.test_id}` : anchor.css);
    if (where) lines.push(`<li class="soft">on ${esc(clip(where, 300))}</li>`);
    if (anchor.text) lines.push(`<li class="soft">element text: ${esc(clip(anchor.text, 200))}</li>`);
  }
  return lines.length > 0 ? `<ul class="detail">${lines.join('')}</ul>` : '';
}

function itemBlock(item: ConfirmItem, publicUrl: string): string {
  const { note, pending } = item;
  const label = pending.kind === 'send' ? note.kind : pending.kind === 'message' ? 'message' : 'send back';
  const text = pending.kind === 'send' ? note.comment : (pending.body ?? '');
  const shots =
    pending.kind === 'send'
      ? note.attachments
          .filter((a) => a.url.startsWith(`${publicUrl}/files/`))
          .map((a) => `<img class="shot" alt="Screenshot attached to note ${esc(note.seq)}" src="${esc(a.url.slice(publicUrl.length))}">`)
          .join('')
      : '';
  return `<label class="item">
<span class="item-head"><input type="checkbox" name="item" value="${esc(pending.id)}" checked> <span>Note #${esc(note.seq)}</span> <span class="tag">${esc(label)}</span> <span class="soft">${esc(pagePath(note))}</span></span>
${text ? `<p class="quote">${esc(text)}</p>` : ''}
${pending.kind === 'send' ? noteDetail(note) : ''}
${shots}
</label>`;
}

export function confirmPage(view: ConfirmView, publicUrl: string): string {
  if (view.items.length === 0) {
    return messagePage('Nothing to confirm', view.confirmation.status === 'done' ? 'This was already sent. You can close this tab.' : 'There is nothing waiting to be sent. You can close this tab.');
  }
  const target = view.default_target;
  const sessions = view.bindings
    .map((binding) => {
      const checked = target && target.provider === binding.session.provider && target.id === binding.session.id;
      const extra = [binding.branch ? `branch ${binding.branch}` : '', binding.commit ? `commit ${binding.commit.slice(0, 10)}` : ''].filter(Boolean).join(', ');
      return `<label class="choice"><input type="radio" name="target" value="${esc(binding.id)}"${checked ? ' checked' : ''}> <span>${esc(binding.session.label ?? formatSession(binding.session))} <span class="soft">${esc(formatSession(binding.session))}${extra ? ` · ${esc(extra)}` : ''}</span></span></label>`;
    })
    .join('\n');
  const threads = view.threads
    .map((thread) => {
      const checked = target && target.provider === thread.session.provider && target.id === thread.session.id;
      return `<label class="choice"><input type="radio" name="target" value="${esc(formatSession(thread.session))}"${checked ? ' checked' : ''}${thread.waiting ? ' disabled' : ''}> <span>${esc(thread.session.label ?? thread.session.id)} <span class="soft">T3 Code${thread.waiting ? ', waits for an answer' : ''}</span></span></label>`;
    })
    .join('\n');
  const fresh = view.new_thread ? `<label class="choice"><input type="radio" name="target" value="new"${view.new_thread.picked ? ' checked' : ''}> <span>A new T3 Code thread</span></label>` : '';
  const none = `<label class="choice"><input type="radio" name="target" value="none"${target || view.new_thread?.picked ? '' : ' checked'}> <span>No session, leave in the inbox</span></label>`;
  const count = view.items.length;
  return page(
    'Confirm what you send',
    `<h1>Confirm what you send</h1>
<p class="soft">${esc(view.site.name)} · reviewing as ${esc(view.reviewer)}. Nothing below has reached a coding agent yet. Untick anything you do not want to send. Unticked items are discarded.</p>
<form method="post" action="/confirm/${esc(view.confirmation.id)}">
<input type="hidden" name="csrf" value="${esc(view.csrf)}">
<input type="hidden" name="state" value="${esc(view.state)}">
<h2>${count === 1 ? 'One item' : `${count} items`}</h2>
${view.items.map((item) => itemBlock(item, publicUrl)).join('\n')}
<h2>Send to</h2>
${[fresh, sessions, threads].filter(Boolean).join('\n')}
${none}
${view.items.some((item) => item.pending.kind !== 'send') ? '<p class="soft">This choice is for new notes. A message or a note sent back goes to the session that already has that note.</p>' : ''}
<button type="submit">Send</button>
</form>`,
  );
}

export function sentPage(result: ConfirmResult): string {
  const parts: string[] = [];
  if (result.sent_notes > 0) parts.push(result.sent_notes === 1 ? 'one note' : `${result.sent_notes} notes`);
  if (result.messages > 0) parts.push(result.messages === 1 ? 'one message' : `${result.messages} messages`);
  if (result.reopens > 0) parts.push(result.reopens === 1 ? 'one note sent back' : `${result.reopens} notes sent back`);
  const what = parts.length > 0 ? `Sent: ${parts.join(', ')}.` : 'Nothing was sent.';
  const where = result.round?.routed_by === 'site'
    ? ` ${result.round.delivery.status === 'sent' ? 'A new T3 Code thread has them.' : result.round.delivery.detail}`
    : result.round?.target
    ? ` ${result.round.delivery.status === 'sent' ? 'The session was told.' : 'The session could not be woken, so it sees them the next time it looks.'}`
    : result.sent_notes > 0
      ? ' They wait in the inbox.'
      : '';
  const discarded = result.discarded > 0 ? `<p class="soft">${result.discarded === 1 ? 'One unticked item was discarded.' : `${result.discarded} unticked items were discarded.`}</p>` : '';
  const skipped = result.skipped.map((line) => `<p class="soft">${esc(line)}</p>`).join('');
  return page('Sent', `<h1>${parts.length > 0 ? 'Sent' : 'Nothing sent'}</h1>\n<p>${esc(what + where)}</p>\n${discarded}${skipped}\n<p>You can close this tab.</p>`);
}
