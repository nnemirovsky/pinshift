// How a command reaches the service: PINSHIFT_URL and PINSHIFT_TOKEN when set, else the local config and token files.

import { SESSION_HEADER } from '../shared/api.ts';
import type { ApiError } from '../shared/api.ts';
import type { PinshiftConfig } from '../shared/config.ts';
import { loadConfig, localTokenPath, localUrl, readLocalToken } from '../server/config.ts';

/** A failure with a sentence for the person or agent at the terminal. */
export class CliError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

export interface Target {
  /** Where this process reaches the service. */
  url: string;
  /** The address browsers reach it at. */
  publicUrl: string;
  /** Null when no token is set and the service never ran on this machine. */
  token: string | null;
  config: PinshiftConfig | null;
}

/** `admin` picks the local admin token, anything else the agent one. PINSHIFT_TOKEN overrides both. */
export function resolveTarget(env: NodeJS.ProcessEnv, need: 'agent' | 'admin'): Target {
  let config: PinshiftConfig | null = null;
  try {
    config = loadConfig(env);
  } catch (error) {
    if (!env.PINSHIFT_URL) throw new CliError(error instanceof Error ? error.message : 'The config file could not be read.');
  }
  const url = (env.PINSHIFT_URL || (config ? localUrl(config) : '')).replace(/\/+$/, '');
  if (!url) throw new CliError('Set PINSHIFT_URL to the address of the pinshift service.');
  let token: string | null = env.PINSHIFT_TOKEN || null;
  if (!token && config) token = readLocalToken(config.data_dir, need) ?? (need === 'agent' ? readLocalToken(config.data_dir, 'admin') : null);
  return { url, publicUrl: env.PINSHIFT_URL ? url : (config?.public_url ?? url), token, config };
}

export function needToken(target: Target, need: 'agent' | 'admin'): string {
  if (target.token) return target.token;
  const where = target.config ? ` It looked for ${localTokenPath(target.config.data_dir, need)}.` : '';
  throw new CliError(`There is no token to call pinshift with. Set PINSHIFT_TOKEN, or start the service once on this machine with \`pinshift serve\`.${where}`);
}

export interface Client {
  target: Target;
  call<T>(method: string, path: string, body?: unknown): Promise<T>;
}

export function createClient(env: NodeJS.ProcessEnv, need: 'agent' | 'admin', session: string | null): Client {
  const target = resolveTarget(env, need);
  return {
    target,
    async call<T>(method: string, path: string, body?: unknown): Promise<T> {
      const token = needToken(target, need);
      let response: Response;
      try {
        response = await fetch(target.url + path, {
          method,
          headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(session ? { [SESSION_HEADER]: session } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      } catch {
        throw new CliError(`The pinshift service at ${target.url} did not answer. Start it with \`pinshift serve\`, or point PINSHIFT_URL at the running one.`);
      }
      const text = await response.text();
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      if (!response.ok) {
        const message = (parsed as ApiError | null)?.error?.message;
        throw new CliError(message ?? `The pinshift service answered ${response.status}.`);
      }
      return parsed as T;
    },
  };
}
