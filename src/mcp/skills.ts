// Agent skills served over MCP, following the Skills extension (io.modelcontextprotocol/skills, SEP-2640).
// A skill is a directory with a SKILL.md. Each file is a resource at skill://<name>/<path>, read with
// resources/read. skills/list and skills/get return the entry: the frontmatter and every file with its digest.

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';

/** How long a client may keep a listing, and that it holds nothing about the caller. */
const CACHE = { ttlMs: 300_000, cacheScope: 'public' } as const;

const MAX_FILES = 512;
const MAX_BYTES = 16 * 1024 * 1024;
const NAME_RULE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface SkillResource {
  uri: string;
  digest: string;
  size: number;
}

export interface SkillEntry {
  uri: string;
  frontmatter: { name: string; description: string; [key: string]: unknown };
  resources: SkillResource[];
}

export interface ResourceInfo {
  uri: string;
  name: string;
  mimeType: string;
  description?: string;
}

export interface SkillFile {
  /** Path inside the skill directory, with `/` separators. */
  path: string;
  bytes: Buffer;
}

export interface LoadedSkill {
  /** Directory name on disk. */
  dir: string;
  name: string;
  description: string;
  frontmatter: SkillEntry['frontmatter'];
  files: SkillFile[];
}

/** Where the skills live: next to `src` and `dist`, or wherever PINSHIFT_SKILLS_DIR points. */
export function defaultSkillsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PINSHIFT_SKILLS_DIR || fileURLToPath(new URL('../../skills', import.meta.url));
}

function scalar(text: string): unknown {
  const value = text.trim();
  if (value === '') return '';
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) return value.slice(1, -1).replace(/''/g, "'");
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim();
    return inner === '' ? [] : inner.split(',').map((part) => scalar(part));
  }
  const plain = value.replace(/\s+#.*$/, '');
  if (plain === 'true') return true;
  if (plain === 'false') return false;
  if (plain === 'null' || plain === '~') return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(plain)) return Number(plain);
  return plain;
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/**
 * The subset of YAML that skill frontmatter uses: `key: value` pairs, quoted strings, `|` and `>` blocks,
 * plain values continued on indented lines, lists, and nested maps. Anything else comes back as a string.
 */
function parseYamlMap(lines: string[], start: number, indent: number): { value: Record<string, unknown>; next: number } {
  const out: Record<string, unknown> = {};
  let i = start;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (line.trim() === '' || line.trimStart().startsWith('#')) {
      i++;
      continue;
    }
    const depth = indentOf(line);
    if (depth < indent) break;
    const match = /^([^:#][^:]*):(?:\s+(.*))?$/.exec(line.trim());
    if (!match) {
      i++;
      continue;
    }
    const key = (match[1] as string).trim().replace(/^["']|["']$/g, '');
    const rest = (match[2] ?? '').trim();
    i++;
    const deeper = (): string[] => {
      const block: string[] = [];
      while (i < lines.length) {
        const next = lines[i] as string;
        if (next.trim() !== '' && indentOf(next) <= depth) break;
        block.push(next);
        i++;
      }
      while (block.length > 0 && (block[block.length - 1] as string).trim() === '') block.pop();
      return block;
    };
    if (/^[|>][+-]?$/.test(rest)) {
      const block = deeper();
      const base = Math.min(...block.filter((l) => l.trim() !== '').map(indentOf), Number.MAX_SAFE_INTEGER);
      const body = block.map((l) => (l.trim() === '' ? '' : l.slice(base)));
      let text = rest.startsWith('|') ? body.join('\n') : body.join('\n').replace(/([^\n])\n(?!\n)/g, '$1 ').replace(/\n\n/g, '\n');
      if (!rest.endsWith('-') && text !== '') text += '\n';
      out[key] = text;
    } else if (rest === '') {
      const block = deeper();
      const first = block.find((l) => l.trim() !== '');
      if (!first) out[key] = null;
      else if (first.trimStart().startsWith('- ') || first.trim() === '-') {
        out[key] = block.filter((l) => l.trimStart().startsWith('-')).map((l) => scalar(l.trimStart().slice(1)));
      } else out[key] = parseYamlMap(block, 0, indentOf(first)).value;
    } else {
      // A plain value may run on over more-indented lines.
      const more = rest.startsWith('"') || rest.startsWith("'") || rest.startsWith('[') ? [] : deeper();
      out[key] = more.length > 0 ? [rest, ...more.map((l) => l.trim()).filter(Boolean)].join(' ') : scalar(rest);
    }
  }
  return { value: out, next: i };
}

/** The frontmatter of a SKILL.md as an object, and where the block sits in the text. Null when there is none. */
export function parseFrontmatter(text: string): { data: Record<string, unknown>; start: number; end: number } | null {
  const open = /^\uFEFF?---[ \t]*\r?\n/.exec(text);
  if (!open) return null;
  const rest = text.slice(open[0].length);
  const close = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!close) return null;
  const block = rest.slice(0, close.index);
  return { data: parseYamlMap(block.split(/\r?\n/), 0, 0).value, start: open[0].length, end: open[0].length + close.index };
}

const MIME: Record<string, string> = {
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.sh': 'text/x-shellscript',
  '.py': 'text/x-python',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.html': 'text/html',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

function mimeOf(path: string): string {
  return MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

function isText(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  return Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);
}

function walk(root: string, rel: string, out: SkillFile[], budget: { bytes: number }): void {
  const names = readdirSync(rel ? join(root, rel) : root).sort();
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const path = rel ? `${rel}/${name}` : name;
    const stat = lstatSync(join(root, path));
    if (stat.isDirectory()) walk(root, path, out, budget);
    else if (stat.isFile()) {
      budget.bytes += stat.size;
      if (out.length >= MAX_FILES || budget.bytes > MAX_BYTES) throw new Error('The skill is larger than a host has to accept (512 files, 16 MiB).');
      out.push({ path, bytes: readFileSync(join(root, path)) });
    }
  }
}

/** Reads one skill directory. Null when it is not a skill: no SKILL.md, or no usable name and description. */
export function loadSkill(root: string, dir: string): LoadedSkill | null {
  const files: SkillFile[] = [];
  try {
    if (!lstatSync(join(root, dir)).isDirectory()) return null;
    walk(join(root, dir), '', files, { bytes: 0 });
  } catch {
    return null;
  }
  const main = files.find((f) => f.path === 'SKILL.md');
  if (!main) return null;
  const front = parseFrontmatter(main.bytes.toString('utf8'));
  const name = front?.data.name;
  const description = front?.data.description;
  if (!front || typeof name !== 'string' || typeof description !== 'string' || !NAME_RULE.test(name) || name.length > 64) return null;
  return { dir, name, description, frontmatter: { ...front.data, name, description }, files };
}

/** Every skill directory under `root`, in name order. A missing directory is no skills. */
export function loadSkills(root: string): LoadedSkill[] {
  let dirs: string[];
  try {
    dirs = readdirSync(root).sort();
  } catch {
    return [];
  }
  const out: LoadedSkill[] = [];
  for (const dir of dirs) {
    if (dir.startsWith('.')) continue;
    const skill = loadSkill(root, dir);
    if (skill && !out.some((s) => s.name === skill.name)) out.push(skill);
  }
  return out;
}

export class SkillError extends Error {
  /** JSON-RPC error code: -32602 for a URI that names nothing here. */
  readonly code = -32602;
}

function digest(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** The skills of one directory, answered in the shapes the extension defines. Reads the disk on each call. */
export class SkillSet {
  private readonly root: string;

  constructor(root: string = defaultSkillsDir()) {
    this.root = root;
  }

  private uri(skill: LoadedSkill, path = ''): string {
    return `skill://${skill.name}${path ? `/${path}` : ''}`;
  }

  private entry(skill: LoadedSkill): SkillEntry {
    return {
      uri: this.uri(skill, 'SKILL.md'),
      frontmatter: skill.frontmatter,
      resources: skill.files.map((file) => ({ uri: this.uri(skill, file.path), digest: digest(file.bytes), size: file.bytes.length })),
    };
  }

  /** Splits a skill:// URI into the skill and the path inside it. */
  private locate(uri: string): { skill: LoadedSkill; path: string } | null {
    const match = /^skill:\/\/([^/?#]+)(?:\/([^?#]*))?$/.exec(uri);
    if (!match) return null;
    const skill = loadSkills(this.root).find((s) => s.name === match[1]);
    if (!skill) return null;
    const path = match[2] ?? '';
    if (path.split('/').some((part) => part === '..' || part === '.')) return null;
    return { skill, path };
  }

  list(): { resultType: 'complete'; skills: SkillEntry[]; ttlMs: number; cacheScope: 'public' } {
    return { resultType: 'complete', skills: loadSkills(this.root).map((s) => this.entry(s)), ...CACHE };
  }

  get(uri: unknown): { resultType: 'complete'; skill: SkillEntry; ttlMs: number; cacheScope: 'public' } {
    const found = typeof uri === 'string' ? this.locate(uri) : null;
    if (!found || found.path !== 'SKILL.md') throw new SkillError(`No skill is served at ${typeof uri === 'string' ? uri : 'that URI'}`);
    return { resultType: 'complete', skill: this.entry(found.skill), ...CACHE };
  }

  /** The SKILL.md of every skill, for resources/list. */
  resources(): { resultType: 'complete'; resources: ResourceInfo[]; ttlMs: number; cacheScope: 'public' } {
    const resources = loadSkills(this.root).map((skill) => ({ uri: this.uri(skill, 'SKILL.md'), name: skill.name, description: skill.description, mimeType: 'text/markdown' }));
    return { resultType: 'complete', resources, ...CACHE };
  }

  read(uri: unknown): { resultType: 'complete'; contents: Array<{ uri: string; mimeType: string; text?: string; blob?: string }>; ttlMs: number; cacheScope: 'public' } {
    const found = typeof uri === 'string' ? this.locate(uri) : null;
    const file = found?.skill.files.find((f) => f.path === found.path);
    if (!found || !file) throw new SkillError(`No resource is served at ${typeof uri === 'string' ? uri : 'that URI'}`);
    const mimeType = mimeOf(file.path);
    const content = isText(file.bytes) ? { text: file.bytes.toString('utf8') } : { blob: file.bytes.toString('base64') };
    return { resultType: 'complete', contents: [{ uri: uri as string, mimeType, ...content }], ...CACHE };
  }

  /** The direct children of a skill directory, for resources/directory/read. */
  readDirectory(uri: unknown): { resultType: 'complete'; resources: ResourceInfo[]; ttlMs: number; cacheScope: 'public' } {
    const found = typeof uri === 'string' && !uri.endsWith('/') ? this.locate(uri) : null;
    if (!found) throw new SkillError(`${typeof uri === 'string' ? uri : 'That URI'} does not exist`);
    const prefix = found.path ? `${found.path}/` : '';
    const inside = found.skill.files.filter((f) => f.path.startsWith(prefix));
    if (inside.length === 0 || found.skill.files.some((f) => f.path === found.path)) {
      throw new SkillError(`${uri as string} is not a directory resource`);
    }
    const children = new Map<string, ResourceInfo>();
    for (const file of inside) {
      const [head, ...tail] = file.path.slice(prefix.length).split('/') as [string, ...string[]];
      if (children.has(head)) continue;
      children.set(head, { uri: this.uri(found.skill, prefix + head), name: head, mimeType: tail.length > 0 ? 'inode/directory' : mimeOf(head) });
    }
    return { resultType: 'complete', resources: [...children.values()], ...CACHE };
  }
}
