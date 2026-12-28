import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { describeInit, initSkills, MARKER, renameSkill } from '../../src/cli/init.ts';
import type { InitResult } from '../../src/cli/init.ts';
import { parseFrontmatter } from '../../src/mcp/skills.ts';
import { cli, FIXTURE_SKILLS } from '../helpers.ts';

const temps: string[] = [];
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const read = (...parts: string[]): string => readFileSync(join(...parts), 'utf8');
const statuses = (results: InitResult[]): string[] => results.map((r) => `${r.agent}/${r.skill}:${r.status}`);

/** Every file under a directory with its text, to prove that a run changed nothing. */
function snapshot(root: string, rel = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(join(root, rel))) return out;
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(out, snapshot(root, path));
    else out[path] = read(root, path);
  }
  return out;
}

test('init writes a renamed copy for each agent, with a marker that records version and hash', () => {
  const root = temp('pinshift-init-');
  const results = initSkills({ root, source: FIXTURE_SKILLS, agents: ['claude', 'codex'], dryRun: false, version: '9.9.9' });
  assert.deepEqual(statuses(results), ['claude/pinshift-review:created', 'claude/pinshift-setup:created', 'codex/pinshift-review:created', 'codex/pinshift-setup:created']);
  for (const base of ['.claude/skills', '.agents/skills']) {
    for (const name of ['review', 'setup']) {
      const dir = join(root, base, `pinshift-${name}`);
      const text = read(dir, 'SKILL.md');
      assert.match(text, new RegExp(`^---\\nname: pinshift-${name}\\n`), 'the name is the directory it sits in');
      const source = read(FIXTURE_SKILLS, name, 'SKILL.md');
      assert.equal(text, source.replace(`name: ${name}`, `name: pinshift-${name}`), 'nothing else changes');
      const marker = JSON.parse(read(dir, MARKER)) as { pinshift: string; hash: string; files: string[] };
      assert.equal(marker.pinshift, '9.9.9');
      assert.match(marker.hash, /^sha256:[0-9a-f]{64}$/);
      assert.ok(marker.files.includes('SKILL.md'));
    }
    assert.equal(read(root, base, 'pinshift-review', 'references', 'loop.md'), read(FIXTURE_SKILLS, 'review', 'references', 'loop.md'), 'the other files are copied as they are');
  }
  assert.deepEqual(readdirSync(root).sort(), ['.agents', '.claude']);

  const again = initSkills({ root, source: FIXTURE_SKILLS, agents: ['claude', 'codex'], dryRun: false, version: '9.9.9' });
  assert.ok(again.every((r) => r.status === 'current'));
});

test('renaming touches only the name line, and adds one where there is none', () => {
  const renamed = renameSkill('---\nname: review\ndescription: Names: one, two\n---\n\nname: review stays in the body\n', 'pinshift-review');
  assert.equal(renamed, '---\nname: pinshift-review\ndescription: Names: one, two\n---\n\nname: review stays in the body\n');
  const added = renameSkill('---\ndescription: No name\n---\nBody\n', 'pinshift-x');
  assert.equal(parseFrontmatter(added)?.data.name, 'pinshift-x');
  assert.equal(renameSkill('No frontmatter\n', 'pinshift-x'), 'No frontmatter\n');
});

test('only an untouched own copy is updated: edited copies and foreign directories are left alone', () => {
  const root = temp('pinshift-init-');
  const source = temp('pinshift-skills-');
  cpSync(FIXTURE_SKILLS, source, { recursive: true });
  const options = { root, source, agents: ['claude', 'codex'] as Array<'claude' | 'codex'>, dryRun: false, version: '1.0.0' };
  initSkills(options);

  // Someone edits one copy, and a directory of the same name that pinshift never wrote sits in the way of another.
  const edited = join(root, '.claude/skills/pinshift-review/SKILL.md');
  writeFileSync(edited, `${read(edited)}\nMy own note.\n`);
  const foreign = join(root, '.agents/skills/pinshift-setup');
  rmSync(foreign, { recursive: true });
  mkdirSync(foreign, { recursive: true });
  writeFileSync(join(foreign, 'SKILL.md'), '---\nname: pinshift-setup\ndescription: Mine\n---\nMine.\n');
  const added = join(root, '.agents/skills/pinshift-review/notes.txt');
  writeFileSync(added, 'a file added by hand counts as an edit\n');
  const other = join(root, '.claude/skills/someone-else');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'SKILL.md'), 'not ours\n');

  // A new version of the skills: one file changes, one goes away, one arrives.
  writeFileSync(join(source, 'setup/SKILL.md'), `${read(source, 'setup/SKILL.md')}\nA new paragraph.\n`);
  rmSync(join(source, 'review/references/loop.md'));
  writeFileSync(join(source, 'review/references/next.md'), 'next\n');

  const dry = snapshot(root);
  const planned = initSkills({ ...options, dryRun: true, version: '2.0.0' });
  assert.deepEqual(snapshot(root), dry, 'a dry run writes nothing');
  const results = initSkills({ ...options, version: '2.0.0' });
  assert.deepEqual(statuses(results), statuses(planned), 'a dry run says what the real run does');
  assert.deepEqual(statuses(results), ['claude/pinshift-review:edited', 'claude/pinshift-setup:updated', 'codex/pinshift-review:edited', 'codex/pinshift-setup:foreign']);

  assert.match(read(edited), /My own note\./);
  assert.ok(existsSync(join(root, '.claude/skills/pinshift-review/references/loop.md')), 'an edited copy keeps its old files');
  assert.equal(read(added), 'a file added by hand counts as an edit\n');
  assert.equal(read(foreign, 'SKILL.md'), '---\nname: pinshift-setup\ndescription: Mine\n---\nMine.\n');
  assert.ok(!existsSync(join(foreign, MARKER)));
  assert.equal(read(other, 'SKILL.md'), 'not ours\n');
  const updated = join(root, '.claude/skills/pinshift-setup');
  assert.match(read(updated, 'SKILL.md'), /A new paragraph\./);
  assert.equal((JSON.parse(read(updated, MARKER)) as { pinshift: string }).pinshift, '2.0.0');

  const lines = describeInit(results, false);
  assert.match(lines[0] as string, /pinshift-review was changed by hand, left alone$/);
  assert.match(lines[1] as string, /^updated .*pinshift-setup$/);
  assert.match(lines[3] as string, /pinshift-setup was not written by pinshift, left alone$/);
  assert.match(describeInit(planned, true)[1] as string, /^would update /);

  // Putting the edit back makes the copy pinshift's own again, and then it follows the new version, dropping the file that went away.
  writeFileSync(edited, read(edited).replace('\nMy own note.\n', ''));
  const healed = initSkills({ ...options, agents: ['claude'], version: '2.0.0' });
  assert.deepEqual(statuses(healed), ['claude/pinshift-review:updated', 'claude/pinshift-setup:current']);
  assert.ok(!existsSync(join(root, '.claude/skills/pinshift-review/references/loop.md')));
  assert.equal(read(root, '.claude/skills/pinshift-review/references/next.md'), 'next\n');
});

test('an empty skills directory is an error, not an empty install', () => {
  assert.throws(() => initSkills({ root: temp('pinshift-init-'), source: temp('pinshift-empty-'), agents: ['claude'], dryRun: false, version: '1.0.0' }), /There are no skills in/);
});

test('pinshift init from the command line: project, one agent, global, dry run, json', async () => {
  const env = { PINSHIFT_SKILLS_DIR: FIXTURE_SKILLS };
  const project = temp('pinshift-project-');

  const dry = await cli(['init', '--dry-run'], env, { cwd: project });
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /^would write .*\.claude\/skills\/pinshift-review$/m);
  assert.deepEqual(readdirSync(project), [], 'a dry run writes nothing');

  const first = await cli(['init'], env, { cwd: project });
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.stderr, '');
  for (const dir of ['.claude/skills/pinshift-review', '.claude/skills/pinshift-setup', '.agents/skills/pinshift-review', '.agents/skills/pinshift-setup']) {
    assert.ok(first.stdout.includes(`wrote ${join(project, dir)}`), dir);
    assert.ok(existsSync(join(project, dir, 'SKILL.md')));
  }
  // The registration lines are printed, never run: both tell the server to leave its own copy of the skills out.
  assert.match(first.stdout, /^  claude mcp add pinshift -- pinshift mcp --no-skills$/m);
  assert.match(first.stdout, /^  codex mcp add pinshift -- pinshift mcp --no-skills$/m);
  assert.match(first.stdout, /not run for you/);

  const other = temp('pinshift-project-');
  const codex = await cli(['init', '--agent', 'codex', '--dir', other, '--json'], env);
  assert.equal(codex.code, 0, codex.stderr);
  const parsed = JSON.parse(codex.stdout) as { dry_run: boolean; skills: InitResult[]; register: Record<string, string> };
  assert.equal(parsed.dry_run, false);
  assert.deepEqual(statuses(parsed.skills), ['codex/pinshift-review:created', 'codex/pinshift-setup:created']);
  assert.deepEqual(parsed.register, { claude: 'claude mcp add pinshift -- pinshift mcp --no-skills', codex: 'codex mcp add pinshift -- pinshift mcp --no-skills' });
  assert.deepEqual(readdirSync(other), ['.agents']);
  const claude = await cli(['init', '--agent', 'claude', '--dir', other], env);
  assert.ok(!claude.stdout.includes('codex mcp add'), 'only the line of the agent asked for');
  assert.deepEqual(readdirSync(other).sort(), ['.agents', '.claude']);

  const home = temp('pinshift-home-');
  const global = await cli(['init', '--global', '--agent', 'claude'], { ...env, HOME: home }, { cwd: project });
  assert.equal(global.code, 0, global.stderr);
  assert.ok(existsSync(join(home, '.claude/skills/pinshift-review/SKILL.md')));
  assert.ok(!existsSync(join(home, '.agents')));

  const bad = await cli(['init', '--agent', 'cursor'], env, { cwd: project });
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /^pinshift: --agent must be claude, codex or all\.\n$/);
  const empty = await cli(['init'], { PINSHIFT_SKILLS_DIR: temp('pinshift-empty-') }, { cwd: project });
  assert.equal(empty.code, 1);
  assert.match(empty.stderr, /There are no skills in/);
});
