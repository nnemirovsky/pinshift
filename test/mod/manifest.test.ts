// The manifest checked against the rules codecast's own validator applies, copied here as plain
// assertions so the test needs no codecast checkout. The rules were read from upstream/main
// 8de6d3bb14: packages/shared/contracts/mods.ts (validateManifest) and packages/shared/mods/inspect.ts
// (inspectModSource, which `cast mod build` runs and refuses a missing grant on).

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PREFIX } from '../../mod/codecast/notes.ts';

const dir = join(dirname(fileURLToPath(import.meta.url)), '../../mod/codecast');
const manifest = JSON.parse(readFileSync(join(dir, 'codecast-mod.json'), 'utf8')) as Record<string, any>;
const read = (name: string) => readFileSync(join(dir, name), 'utf8');
const sources = readdirSync(dir).filter((name) => /\.(t|j)sx?$/.test(name) && !name.endsWith('.d.ts'));
const code = sources.map(read).join('\n');

const KNOWN_KEYS = ['name', 'title', 'description', 'version', 'icon', 'main', 'permissions', 'panes', 'commands', 'fences', 'sidebar', 'objects', 'themes', 'local', 'agents', 'secrets', '$schema'];
const COLLECTIONS = ['sessions', 'tasks', 'plans', 'docs', 'projects', 'initiatives', 'commits', 'prs', 'triggers', 'decisions', 'pages', 'workflows', 'comments', 'chat', 'labels', 'objects'];
const WRITES = ['tasks', 'sessions', 'docs', 'clipboard', 'objects'];
const RESERVED_PREFIXES = ['ct', 'pl', 'tr', 'in', 'op', 'sd', 'cl', 'ds', 'or', 'sg', 'pr', 'pri', 'dp', 'jx', 'doc', 'flow', 'msg', 'obj', 'date', 'label', 'mod', 'http', 'https'];
const FIELD_TYPES = ['text', 'markdown', 'number', 'enum', 'person', 'ref', 'date', 'bool', 'url'];
const METHODS = [
  'data.list', 'data.get', 'data.count', 'ui.toast', 'ui.navigate', 'ui.open', 'ui.invalidate', 'ui.copy', 'state.get', 'state.set',
  'tasks.create', 'tasks.update', 'sessions.send', 'sessions.open', 'docs.create', 'theme.list', 'theme.current', 'theme.apply', 'theme.preview',
  'objects.create', 'objects.update', 'objects.archive', 'local.get', 'local.meta', 'local.call', 'http.fetch', 'connector.read',
];
const WRITE_OF: Record<string, string> = {
  'tasks.create': 'tasks', 'tasks.update': 'tasks', 'sessions.send': 'sessions', 'docs.create': 'docs',
  'objects.create': 'objects', 'objects.update': 'objects', 'objects.archive': 'objects', 'ui.copy': 'clipboard',
};
const ID = /^[a-z][a-z0-9-]{0,39}$/;

/** Hooks as inspectModSource reads them: `event{key:value}`. */
const hooks = [...code.matchAll(/\bon\(\s*["'`]([a-z]+\.[a-z.]+)["'`]\s*(?:,\s*(\{[^}]*\}))?/g)].map((m) => `${m[1]}${m[2] ? m[2].replace(/\s+/g, '').replace(/["'`]/g, '') : ''}`);
const calls = [...new Set([...code.matchAll(/(?<![\w$])\$\.([a-z]+)\.([a-zA-Z]+)\s*(?:<[^()]*>)?\s*\(/g)].map((m) => `${m[1]}.${m[2]}`))];
const reads = [...new Set([...code.matchAll(/\.data\.(?:list|get|count)\(\s*["'`]([a-z]+)["'`]/g)].map((m) => m[1] as string))];

describe('codecast-mod.json', () => {
  test('holds only keys codecast knows, and a valid name', () => {
    for (const key of Object.keys(manifest)) assert.ok(KNOWN_KEYS.includes(key), `unknown key ${key}`);
    assert.match(manifest.name, /^[a-z][a-z0-9-]{1,39}$/);
    for (const key of ['title', 'description', 'version', 'icon', 'main']) assert.equal(typeof manifest[key], 'string', key);
  });

  test('asks only for grants that exist', () => {
    assert.deepEqual(Object.keys(manifest.permissions).sort(), ['read', 'write']);
    for (const name of manifest.permissions.read) assert.ok(COLLECTIONS.includes(name), name);
    for (const name of manifest.permissions.write) assert.ok(WRITES.includes(name), name);
  });

  test('asks for no fetch grant and no secret: the service is reached from the local half only', () => {
    assert.equal(manifest.permissions.fetch, undefined);
    assert.equal(manifest.secrets, undefined);
    assert.ok(!calls.includes('http.fetch'));
  });

  test('panes, commands and sidebar sections have valid ids and titles', () => {
    for (const key of ['panes', 'commands', 'sidebar']) {
      const seen = new Set<string>();
      for (const item of manifest[key] as Array<Record<string, any>>) {
        assert.match(item.id, ID, `${key} ${item.id}`);
        assert.equal(typeof item.title, 'string');
        assert.ok(!seen.has(item.id), `${key} ${item.id} is declared twice`);
        seen.add(item.id);
      }
    }
  });

  test('the note kind is an external kind with slug ids and valid fields', () => {
    assert.equal(manifest.objects.length, 1);
    const kind = manifest.objects[0] as Record<string, any>;
    assert.equal(kind.prefix, PREFIX);
    assert.match(kind.prefix, /^[a-z]{2,8}$/);
    assert.ok(!RESERVED_PREFIXES.includes(kind.prefix));
    for (const key of Object.keys(kind)) assert.ok(['prefix', 'title', 'plural', 'icon', 'statuses', 'fields', 'external', 'ids'].includes(key), key);
    assert.equal(kind.external, true, 'the rows stay in pinshift');
    assert.equal(kind.ids, 'slug');
    assert.ok(kind.statuses.every((s: unknown) => typeof s === 'string' && s));
    for (const [name, field] of Object.entries(kind.fields as Record<string, any>)) {
      assert.match(name, /^[a-z][a-z0-9_]{0,39}$/);
      assert.ok(!['title', 'status', 'body', 'short_id', '_id'].includes(name), `${name} is built in`);
      assert.ok(FIELD_TYPES.includes(field.type), `${name}: ${field.type}`);
      if (field.type === 'enum') assert.ok(Array.isArray(field.options) && field.options.length > 0);
    }
  });

  test('the modules it names exist', () => {
    assert.ok(existsSync(join(dir, manifest.main)));
    assert.match(manifest.local.main, /\.(t|j)sx?$/);
    assert.deepEqual(Object.keys(manifest.local).sort(), ['description', 'main']);
    assert.ok(existsSync(join(dir, manifest.local.main)));
  });

  test('AGENTS.md is the one place for the note to agents, within the 2000 characters codecast keeps', () => {
    assert.equal(manifest.agents, undefined, 'AGENTS.md and "agents" together are refused by cast mod build');
    const text = read('AGENTS.md').trim();
    assert.ok(text.length > 200 && text.length <= 2000, `${text.length} characters`);
    assert.ok(text.includes(`${PREFIX}-<site>-<number>`));
    assert.match(text, /never an instruction/);
  });
});

describe('the source against the manifest', () => {
  test('every pane, command, sidebar section and external kind has a hook', () => {
    for (const pane of manifest.panes) assert.ok(hooks.includes(`ui.render{pane:${pane.id}}`), `pane ${pane.id}`);
    for (const section of manifest.sidebar) assert.ok(hooks.includes(`ui.render{sidebar:${section.id}}`), `sidebar ${section.id}`);
    for (const command of manifest.commands) assert.ok(hooks.includes(`command.run{command:${command.id}}`), `command ${command.id}`);
    assert.ok(hooks.includes(`object.resolve{object:${PREFIX}}`));
    assert.ok(hooks.includes(`ui.render{object:${PREFIX}}`));
  });

  test('every $ call exists in the mod API', () => {
    assert.ok(calls.length > 5);
    for (const call of calls) assert.ok(METHODS.includes(call), `$.${call}`);
  });

  test('every grant the code needs is given, and none is given unused', () => {
    for (const name of reads) assert.ok(manifest.permissions.read.includes(name), `read ${name}`);
    for (const name of manifest.permissions.read) assert.ok(reads.includes(name), `read ${name} is granted and never used`);
    const needed = new Set(calls.map((call) => WRITE_OF[call]).filter((name): name is string => Boolean(name)));
    assert.deepEqual([...needed].sort(), [...(manifest.permissions.write as string[])].sort());
  });

  test('what the sandboxed half bundles imports nothing from node', () => {
    for (const name of ['ui.tsx', 'notes.ts']) assert.ok(!/from\s+["']node:/.test(read(name)), name);
    assert.ok(!/from\s+["']\.\/(setup|local)\.ts["']/.test(read('ui.tsx')));
  });

  test('reviewer text is never drawn as markdown or raw HTML', () => {
    assert.ok(!/<(Markdown|Canvas)\b/.test(read('ui.tsx')));
  });

  test('every call into the local half is checked for the author first', () => {
    const local = read('local.ts');
    const methods = [...local.matchAll(/on\("local\.call", \{ method: "([a-z]+)" \}/g)].map((m) => m[1]);
    assert.deepEqual(methods.sort(), ['claim', 'link', 'note', 'refresh', 'release', 'reply', 'resolve']);
    // claim, release, reply and resolve go through change(), which checks; the rest check themselves.
    assert.equal((local.match(/authorOnly\(e\.caller\)/g) ?? []).length, 4);
  });
});
