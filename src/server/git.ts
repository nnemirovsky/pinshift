// The questions the service asks a repository. Arguments go to git as a list, never through a shell,
// and every value that came from a page is checked before it gets there.

import { execFile } from 'node:child_process';

const COMMIT = /^[0-9a-fA-F]{7,40}$/;

export function looksLikeCommit(value: string | null | undefined): value is string {
  return typeof value === 'string' && COMMIT.test(value);
}

function git(repo: string, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile('git', ['-C', repo, ...args], { timeout: 5000, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }, (error, stdout) => {
      if (!error) return resolve({ code: 0, stdout });
      const code = typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : -1;
      resolve({ code, stdout: typeof stdout === 'string' ? stdout : '' });
    });
  });
}

/** Whether `ancestor` is contained in `descendant`. Null when git cannot say (unknown commit, no repository). */
export async function isAncestor(repo: string, ancestor: string, descendant: string): Promise<boolean | null> {
  if (!looksLikeCommit(ancestor) || !looksLikeCommit(descendant)) return null;
  const result = await git(repo, ['merge-base', '--is-ancestor', ancestor, descendant]);
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  return null;
}

/**
 * The codecast session named by a `Codecast-Session` trailer on `commit` or one of its recent ancestors,
 * newest first. Null when there is none.
 */
export async function codecastSessionOf(repo: string, commit: string, depth = 20): Promise<string | null> {
  if (!looksLikeCommit(commit)) return null;
  const result = await git(repo, ['log', '-n', String(depth), '--format=%(trailers:key=Codecast-Session,valueonly=true)', commit, '--']);
  if (result.code !== 0) return null;
  for (const line of result.stdout.split('\n')) {
    const value = line.trim();
    if (value && /^[\x21-\x7e]{1,200}$/.test(value)) return value;
  }
  return null;
}

/** What `origin` calls its default branch, as `origin/main`. Null without a remote, or when the clone never recorded it. */
export async function originDefaultBranch(repo: string): Promise<string | null> {
  const result = await git(repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  return result.code === 0 ? result.stdout.trim() || null : null;
}

/** Same commit, when one of the two may be an abbreviation of the other. */
export function sameCommit(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x.length < 7 || y.length < 7) return x === y;
  return x.startsWith(y) || y.startsWith(x);
}
