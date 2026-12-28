// Shared by the tests of the service, the MCP server and the CLI.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import type { NoteResponse, SendRoundResponse } from '../src/shared/api.ts';
import type { Note, NoteInput } from '../src/shared/types.ts';
import type { TestService } from '../src/server/testing.ts';

export const ORIGIN = 'http://localhost:3000';
export const FIXTURE_SKILLS = fileURLToPath(new URL('./fixtures/skills', import.meta.url));
/** The command as people start it. In a checkout it runs the source. */
export const CLI = fileURLToPath(new URL('../bin/pinshift.js', import.meta.url));
export const BIN = fileURLToPath(new URL('../bin/pinshift.js', import.meta.url));

/** The smallest file that passes for a PNG by its first bytes. */
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

export function noteInput(overrides: Partial<NoteInput> & { build?: string | null; path?: string } = {}): NoteInput {
  const { build, path, ...rest } = overrides;
  const pagePath = path ?? '/pricing';
  return {
    kind: 'fix',
    comment: 'The button label is cut off',
    page: { url: `${ORIGIN}${pagePath}`, path: pagePath, title: 'Pricing', viewport: { w: 1280, h: 800, dpr: 2 }, scroll: { x: 0, y: 0 }, user_agent: 'test', build: build ?? null },
    anchor: {
      test_id: 'buy-button',
      css: 'main > section.plans button.buy',
      xpath: '/html/body/main/section[2]/button',
      text: 'Buy now',
      heading: 'Plans',
      tag: 'button',
      classes: ['buy', 'primary'],
      role: 'button',
      label: null,
      source: 'src/components/Plans.tsx:42:7',
      rect: { x: 100, y: 200, w: 120, h: 36 },
    },
    also: [],
    region: null,
    text_edit: null,
    style_edits: [],
    layout_edit: null,
    ...rest,
  };
}

/** Creates a draft with the reviewer token of the test site. */
export async function draft(service: TestService, overrides: Parameters<typeof noteInput>[0] = {}, token = service.reviewerToken): Promise<Note> {
  const result = await service.api<NoteResponse>('POST', `/api/notes?site=${service.site.id}`, { token, body: noteInput(overrides) });
  if (result.status !== 201) throw new Error(`draft: ${result.status} ${JSON.stringify(result.json)}`);
  return result.json.note;
}

/** Creates drafts and sends them as one round. */
export async function sendRound(service: TestService, count = 1, overrides: Parameters<typeof noteInput>[0] = {}, token = service.reviewerToken): Promise<SendRoundResponse> {
  const notes: Note[] = [];
  for (let i = 0; i < count; i++) notes.push(await draft(service, overrides, token));
  const result = await service.api<SendRoundResponse>('POST', '/api/rounds', { token, body: { site: service.site.id, note_ids: notes.map((n) => n.id) } });
  if (result.status !== 201) throw new Error(`sendRound: ${result.status} ${JSON.stringify(result.json)}`);
  return result.json;
}

export interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs the CLI from source with a clean set of pinshift variables. */
export function cli(args: string[], env: Record<string, string> = {}, opts: { timeoutMs?: number; entry?: string; cwd?: string } = {}): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [opts.entry ?? CLI, ...args], { env: cleanEnv(env), cwd: opts.cwd ?? process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 20_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** The environment for a child process: nothing of the session this test run itself sits in. */
export function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^(PINSHIFT_|T3CODE_|CODECAST_|CLAUDE_CODE_|CLAUDECODE)/.test(key)) continue;
    if (key === 'NODE_OPTIONS' || key === 'NODE_TEST_CONTEXT') continue;
    env[key] = value;
  }
  return { ...env, PINSHIFT_CONFIG: '/nonexistent/pinshift-config.json', ...extra };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
