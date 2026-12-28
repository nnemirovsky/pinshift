// `pinshift init`: copies the skills into a project (or the home directory) for agents that read skills from files.
// A copy is only ever updated when it is still exactly what pinshift wrote, and a directory pinshift did not write is never touched.

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { loadSkills, parseFrontmatter } from '../mcp/skills.ts';

export const MARKER = '.pinshift-skill.json';

export type InitAgent = 'claude' | 'codex';

export interface InitOptions {
  /** The project directory, or the home directory for a global install. */
  root: string;
  /** Where the skills to copy are. */
  source: string;
  agents: InitAgent[];
  dryRun: boolean;
  version: string;
}

export interface InitResult {
  /** The directory of one copy, absolute. */
  path: string;
  skill: string;
  agent: InitAgent;
  /**
   * created   it was not there
   * updated   it was pinshift's own untouched copy of an older version
   * current   it already is what would be written
   * edited    pinshift wrote it and someone changed it since: left alone
   * foreign   something pinshift did not write is in the way: left alone
   */
  status: 'created' | 'updated' | 'current' | 'edited' | 'foreign';
}

const AGENT_DIR: Record<InitAgent, string> = { claude: '.claude/skills', codex: '.agents/skills' };

function hashFiles(files: Array<{ path: string; bytes: Buffer }>): string {
  const hash = createHash('sha256');
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${file.path}\0${createHash('sha256').update(file.bytes).digest('hex')}\n`);
  }
  return `sha256:${hash.digest('hex')}`;
}

function readTree(root: string, rel = ''): Array<{ path: string; bytes: Buffer }> {
  const out: Array<{ path: string; bytes: Buffer }> = [];
  for (const name of readdirSync(rel ? join(root, rel) : root).sort()) {
    if (name === MARKER) continue;
    const path = rel ? `${rel}/${name}` : name;
    const stat = lstatSync(join(root, path));
    if (stat.isDirectory()) out.push(...readTree(root, path));
    else out.push({ path, bytes: stat.isFile() ? readFileSync(join(root, path)) : Buffer.alloc(0) });
  }
  return out;
}

/** SKILL.md with the `name:` of its frontmatter set to the directory it is copied into. */
export function renameSkill(text: string, name: string): string {
  const front = parseFrontmatter(text);
  if (!front) return text;
  const block = text.slice(front.start, front.end);
  const renamed = /^name:.*$/m.test(block) ? block.replace(/^name:.*$/m, `name: ${name}`) : `name: ${name}\n${block}`;
  return text.slice(0, front.start) + renamed + text.slice(front.end);
}

export function initSkills(options: InitOptions): InitResult[] {
  const skills = loadSkills(options.source);
  if (skills.length === 0) throw new Error(`There are no skills in ${options.source}. This pinshift install is incomplete.`);
  const results: InitResult[] = [];
  for (const agent of options.agents) {
    for (const skill of skills) {
      const name = skill.dir.startsWith('pinshift-') ? skill.dir : `pinshift-${skill.dir}`;
      const path = join(options.root, AGENT_DIR[agent], name);
      const files = skill.files.map((file) => (file.path === 'SKILL.md' ? { path: file.path, bytes: Buffer.from(renameSkill(file.bytes.toString('utf8'), name), 'utf8') } : file));
      const hash = hashFiles(files);

      let status: InitResult['status'] = 'created';
      if (existsSync(path)) {
        let marker: { hash?: unknown } | null = null;
        try {
          marker = JSON.parse(readFileSync(join(path, MARKER), 'utf8')) as { hash?: unknown };
        } catch {
          marker = null;
        }
        if (!marker || typeof marker.hash !== 'string' || !lstatSync(path).isDirectory()) status = 'foreign';
        else if (hashFiles(readTree(path)) !== marker.hash) status = 'edited';
        else status = marker.hash === hash ? 'current' : 'updated';
      }
      results.push({ path, skill: name, agent, status });
      if (options.dryRun || (status !== 'created' && status !== 'updated')) continue;

      if (status === 'updated') {
        // Still exactly what an earlier version wrote, so nothing of anyone else is lost.
        for (const old of readTree(path)) rmSync(join(path, old.path), { force: true });
      }
      for (const file of files) {
        mkdirSync(dirname(join(path, file.path)), { recursive: true });
        writeFileSync(join(path, file.path), file.bytes);
      }
      writeFileSync(join(path, MARKER), `${JSON.stringify({ pinshift: options.version, hash, files: files.map((f) => f.path).sort() }, null, 2)}\n`);
    }
  }
  return results;
}

const SAID: Record<InitResult['status'], [string, string]> = {
  created: ['wrote', 'would write'],
  updated: ['updated', 'would update'],
  current: ['is up to date', 'is up to date'],
  edited: ['was changed by hand, left alone', 'was changed by hand, would be left alone'],
  foreign: ['was not written by pinshift, left alone', 'was not written by pinshift, would be left alone'],
};

export function describeInit(results: InitResult[], dryRun: boolean): string[] {
  return results.map((r) => (r.status === 'created' || r.status === 'updated' ? `${SAID[r.status][dryRun ? 1 : 0]} ${r.path}` : `${r.path} ${SAID[r.status][dryRun ? 1 : 0]}`));
}
