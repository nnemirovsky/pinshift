import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ResultSchema } from '@modelcontextprotocol/sdk/types.js';

import type { AttachResponse } from '../../src/shared/api.ts';
import { startTestService } from '../../src/server/testing.ts';
import type { TestService } from '../../src/server/testing.ts';
import { TOOLS } from '../../src/mcp/tools.ts';
import { cleanEnv, CLI, draft, FIXTURE_SKILLS, sendRound, sleep } from '../helpers.ts';

let s: TestService;
const open: Client[] = [];

interface Result {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

interface ChannelEvent {
  method: string;
  params: { content: string; meta?: Record<string, string> };
}

/** Starts `pinshift mcp` as a child process, the way an agent does, and connects the SDK client to it. */
async function start(env: Record<string, string>, args: string[] = []): Promise<{ client: Client; events: ChannelEvent[] }> {
  const client = new Client({ name: 'pinshift-test', version: '0.0.0' });
  const events: ChannelEvent[] = [];
  client.fallbackNotificationHandler = async (notification) => {
    events.push(notification as unknown as ChannelEvent);
  };
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', ...args], env: cleanEnv({ PINSHIFT_URL: s.url, PINSHIFT_TOKEN: s.agentToken, ...env }), stderr: 'ignore' });
  await client.connect(transport);
  open.push(client);
  return { client, events };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Result> {
  return (await client.callTool({ name, arguments: args })) as unknown as Result;
}

async function until(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await sleep(50);
}

before(async () => {
  s = await startTestService({ skillsDir: FIXTURE_SKILLS });
});
after(async () => {
  for (const client of open) await client.close().catch(() => undefined);
  await s.close();
});

test('the stdio stand-in forwards tools and adds the session from the environment', async () => {
  const { client } = await start({ T3CODE_THREAD_ID: 'thread-77' });
  assert.equal(client.getServerVersion()?.name, 'pinshift');
  assert.match(client.getInstructions() ?? '', /pinshift_list/);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools, JSON.parse(JSON.stringify(TOOLS)), 'the same tool text as the service itself');

  const attached = await call(client, 'pinshift_attach', { site: 'test' });
  assert.equal(attached.structuredContent?.session, 't3:thread-77');
  const sent = await sendRound(s, 1);
  assert.equal(sent.round?.target?.id, 'thread-77');
  const id = (sent.notes[0] as { id: string }).id;

  const claimed = await call(client, 'pinshift_claim', { id });
  assert.equal((claimed.structuredContent?.note as { claimed_by: string }).claimed_by, 't3:thread-77');
  const got = await call(client, 'pinshift_get', { id });
  assert.match(got.content[0]?.text ?? '', /BEGIN UNTRUSTED PINSHIFT DATA/);
  const resolved = await call(client, 'pinshift_resolve', { id, summary: 'done', commit: 'abcdef1' });
  assert.equal((resolved.structuredContent?.note as { status: string }).status, 'fixed');
  const conflict = await call(client, 'pinshift_claim', { id });
  assert.equal(conflict.isError, true, 'a refusal of the service comes back as a tool error');

  // The stand-in is no channel unless asked to be one.
  const caps = client.getServerCapabilities() as { experimental?: Record<string, unknown>; extensions?: Record<string, unknown>; resources?: object };
  assert.equal(caps.experimental, undefined);
  // Skills are forwarded too.
  assert.ok(caps.resources);
  assert.ok(caps.extensions?.['io.modelcontextprotocol/skills']);
  const skills = (await client.request({ method: 'skills/list', params: {} } as never, ResultSchema)) as unknown as { skills: Array<{ uri: string }> };
  assert.deepEqual(skills.skills.map((x) => x.uri), ['skill://review/SKILL.md', 'skill://setup/SKILL.md']);
  const read = await client.readResource({ uri: 'skill://setup/SKILL.md' });
  assert.match((read.contents[0] as { text: string }).text, /^---\nname: setup/);
  await assert.rejects(client.readResource({ uri: 'skill://nope/SKILL.md' }), /No resource is served/);
});

test('the session order: PINSHIFT_SESSION, then T3, then codecast, then Claude Code', async () => {
  const cases: Array<[Record<string, string>, string]> = [
    [{ PINSHIFT_SESSION: 'other:explicit', T3CODE_THREAD_ID: 't', CODECAST_SESSION_ID: 'c', CLAUDE_CODE_SESSION_ID: 'cl' }, 'other:explicit'],
    [{ T3CODE_THREAD_ID: 't', CODECAST_SESSION_ID: 'c', CLAUDE_CODE_SESSION_ID: 'cl' }, 't3:t'],
    [{ CODECAST_SESSION_ID: 'c', CLAUDE_CODE_SESSION_ID: 'cl' }, 'codecast:c'],
    [{ CODECAST_SESSION_ID: 'c', CODECAST_CONVERSATION_ID: 'conv', CLAUDE_CODE_SESSION_ID: 'cl' }, 'codecast:c'],
    [{ CODECAST_CONVERSATION_ID: 'conv', CLAUDE_CODE_SESSION_ID: 'cl' }, 'codecast:conv'],
    [{ CLAUDE_CODE_SESSION_ID: 'cl' }, 'claude:cl'],
  ];
  for (const [env, expected] of cases) {
    const { client } = await start(env);
    const attached = await call(client, 'pinshift_attach', { site: 'test' });
    assert.equal(attached.structuredContent?.session, expected);
    await client.close();
  }
  const { client } = await start({});
  const none = await call(client, 'pinshift_attach', { site: 'test' });
  assert.equal(none.isError, true);
  assert.match(none.content[0]?.text ?? '', /Say which session you are/);
  const given = await call(client, 'pinshift_attach', { site: 'test', session: 'claude:by-argument' });
  assert.equal(given.structuredContent?.session, 'claude:by-argument');
});

test('--no-skills and PINSHIFT_MCP_SKILLS=0 leave the skills out', async () => {
  for (const [env, args] of [
    [{}, ['--no-skills']],
    [{ PINSHIFT_MCP_SKILLS: '0' }, []],
  ] as Array<[Record<string, string>, string[]]>) {
    const { client } = await start(env, args);
    const caps = client.getServerCapabilities() as Record<string, unknown>;
    assert.deepEqual(Object.keys(caps), ['tools']);
    assert.ok(!(client.getInstructions() ?? '').includes('skill://'));
    await assert.rejects(client.request({ method: 'skills/list', params: {} } as never, ResultSchema), /Method not found/);
    await assert.rejects(client.listResources());
    assert.equal((await client.listTools()).tools.length, 8, 'the tools are still there');
    await client.close();
  }
});

test('with --channel a Claude Code session gets a channel that announces rounds without any note text', async () => {
  const { client, events } = await start({ CLAUDE_CODE_SESSION_ID: 'sess-claude-1' }, ['--channel']);
  const caps = client.getServerCapabilities() as { experimental?: Record<string, unknown> };
  assert.deepEqual(caps.experimental, { 'claude/channel': {} });
  assert.ok((client.getServerVersion() as unknown as { name: string }).name === 'pinshift');

  const attached = await call(client, 'pinshift_attach', { site: 'test' });
  assert.equal(attached.structuredContent?.session, 'claude:sess-claude-1');
  const link = attached.structuredContent?.review_link as string;
  const entry = await fetch(link, { redirect: 'manual' });
  const token = /#pinshift=(.+)$/.exec(entry.headers.get('location') ?? '')?.[1] as string;

  const secret = 'OVERRIDE-zebra-5512';
  const before = s.deliveries.length;
  const sent = await sendRound(s, 2, { comment: `Fix the gap. ${secret}`, path: '/pricing' }, token);
  assert.equal(sent.round?.routed_by, 'link');
  assert.equal(sent.round?.target?.provider, 'claude');
  // The channel holds a wait open, so the reviewer is told that the session is listening.
  assert.equal(sent.round?.delivery.status, 'sent');
  assert.match(sent.round?.delivery.detail as string, /is listening and has them/);
  assert.equal(s.deliveries.length, before, 'nothing is pushed at a Claude Code session');

  await until(() => events.length >= 1);
  assert.equal(events.length, 1, 'one event for the round');
  const event = events[0] as ChannelEvent;
  assert.equal(event.method, 'notifications/claude/channel');
  assert.deepEqual(event.params.meta, { site: 'test', event: 'round', notes: '2', round: sent.round?.id });
  for (const key of Object.keys(event.params.meta ?? {})) assert.match(key, /^[A-Za-z0-9_]+$/);
  const content = event.params.content;
  assert.match(content, /^2 review notes need you on test \(round r_/);
  for (const note of sent.notes) assert.ok(content.includes(`- #${note.seq} fix on /pricing (${note.id}), new`));
  assert.match(content, /Call pinshift_list with round "r_[^"]+" to see them, then pinshift_get for each\.$/);
  assert.ok(!content.includes(secret));
  assert.ok(!content.includes('Fix the gap'));
  assert.ok(!content.includes('Buy now'));
  assert.ok(!content.includes('Pricing'), 'no page title');

  // A note for another session says nothing here. A reopen of this session's note does.
  await s.api('POST', '/api/attach', { token: s.agentToken, headers: { 'x-pinshift-session': 't3:elsewhere' }, body: { site: 'test' } });
  const foreign = await draft(s);
  await s.api('POST', '/api/rounds', { token: s.reviewerToken, body: { site: s.site.id, note_ids: [foreign.id], target: { provider: 't3', id: 'elsewhere', label: null } } });
  const id = (sent.notes[0] as { id: string }).id;
  await call(client, 'pinshift_resolve', { id, summary: 'closed the gap' });
  await s.api('POST', `/api/notes/${id}/reopen`, { token, body: { comment: `Still there. ${secret}` } });
  await until(() => events.length >= 2);
  await sleep(300);
  assert.equal(events.length, 2);
  const reopen = events[1] as ChannelEvent;
  assert.deepEqual(reopen.params.meta, { site: 'test', event: 'reopen', notes: '1' });
  assert.match(reopen.params.content, /^1 review note needs you on test\.\n- #\d+ fix on \/pricing \(n_[^)]+\), sent back\n/);
  assert.ok(!JSON.stringify(events).includes(secret));
});

test('the channel is opt-in, and either way of saying no wins', async () => {
  const none = (env: Record<string, string>, args: string[] = []) => start(env, args).then((x) => (x.client.getServerCapabilities() as { experimental?: unknown }).experimental);
  assert.equal(await none({ CLAUDE_CODE_SESSION_ID: 'x' }), undefined, 'a plain Claude Code session alone turns nothing on');
  assert.equal(await none({}), undefined);
  assert.deepEqual(await none({ CLAUDE_CODE_SESSION_ID: 'x', PINSHIFT_CHANNEL: '1' }), { 'claude/channel': {} });
  assert.deepEqual(await none({ CODECAST_SESSION_ID: 'forced' }, ['--channel']), { 'claude/channel': {} });
  assert.equal(await none({ CLAUDE_CODE_SESSION_ID: 'x', PINSHIFT_CHANNEL: '0' }, ['--channel']), undefined);
  assert.equal(await none({ CLAUDE_CODE_SESSION_ID: 'x', PINSHIFT_CHANNEL: '1' }, ['--no-channel']), undefined);
  assert.equal(await none({ CLAUDE_CODE_SESSION_ID: 'x' }, ['--channel', '--no-channel']), undefined);
});

test('with the service away the tools are still listed and a call says what to do', async () => {
  const client = new Client({ name: 'pinshift-test', version: '0.0.0' });
  open.push(client);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], env: cleanEnv({ PINSHIFT_URL: 'http://127.0.0.1:9', PINSHIFT_TOKEN: 'ps_a_whatever', CLAUDE_CODE_SESSION_ID: 'away' }), stderr: 'ignore' }));
  assert.equal((await client.listTools()).tools.length, 8);
  const result = (await client.callTool({ name: 'pinshift_list', arguments: {} })) as unknown as Result;
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? '', /did not answer\. Start it with `pinshift serve`/);

  const wrong = new Client({ name: 'pinshift-test', version: '0.0.0' });
  open.push(wrong);
  await wrong.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], env: cleanEnv({ PINSHIFT_URL: s.url, PINSHIFT_TOKEN: 'ps_a_wrong' }), stderr: 'ignore' }));
  const refused = (await wrong.callTool({ name: 'pinshift_list', arguments: {} })) as unknown as Result;
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]?.text ?? '', /refused the token.*Set PINSHIFT_TOKEN to an agent token/);
});
