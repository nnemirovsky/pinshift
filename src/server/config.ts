// Loads the configuration file, applies defaults and environment overrides, and keeps the local token files.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { DEFAULT_PORT } from '../shared/api.ts';
import type { PinshiftConfig } from '../shared/config.ts';

export function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PINSHIFT_CONFIG) return resolve(expandHome(env.PINSHIFT_CONFIG));
  const base = env.XDG_CONFIG_HOME ? expandHome(env.XDG_CONFIG_HOME) : join(homedir(), '.config');
  return join(base, 'pinshift', 'config.json');
}

export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_DATA_HOME ? expandHome(env.XDG_DATA_HOME) : join(homedir(), '.local', 'share');
  return join(base, 'pinshift');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads the file when it exists. A file that does not parse is an error with the path in it, never a silent default. */
function readConfigFile(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (cause) {
    throw new Error(`${path} is not valid JSON. Fix or remove it. (${(cause as Error).message})`);
  }
  if (!isObject(parsed)) throw new Error(`${path} must hold a JSON object.`);
  return parsed;
}

export interface ConfigOverrides {
  host?: string;
  port?: number;
  public_url?: string;
  data_dir?: string;
}

/**
 * Order, weakest first: defaults, the config file, environment (PINSHIFT_DATA_DIR, PINSHIFT_PUBLIC_URL,
 * PINSHIFT_HOST, PINSHIFT_PORT), then the overrides the caller passes (command line flags).
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: ConfigOverrides = {}): PinshiftConfig {
  const file = readConfigFile(defaultConfigPath(env));
  const listenFile = isObject(file.listen) ? file.listen : {};

  let host = typeof listenFile.host === 'string' && listenFile.host ? listenFile.host : '127.0.0.1';
  let port = typeof listenFile.port === 'number' ? listenFile.port : DEFAULT_PORT;
  if (env.PINSHIFT_HOST) host = env.PINSHIFT_HOST;
  if (env.PINSHIFT_PORT) port = Number(env.PINSHIFT_PORT);
  if (overrides.host) host = overrides.host;
  if (overrides.port !== undefined) port = overrides.port;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`The port must be a whole number from 0 to 65535, got ${String(port)}.`);
  }

  let dataDir = typeof file.data_dir === 'string' && file.data_dir ? file.data_dir : defaultDataDir(env);
  if (env.PINSHIFT_DATA_DIR) dataDir = env.PINSHIFT_DATA_DIR;
  if (overrides.data_dir) dataDir = overrides.data_dir;
  dataDir = resolve(expandHome(dataDir));

  let publicUrl = typeof file.public_url === 'string' ? file.public_url : '';
  if (env.PINSHIFT_PUBLIC_URL) publicUrl = env.PINSHIFT_PUBLIC_URL;
  if (overrides.public_url) publicUrl = overrides.public_url;
  if (!publicUrl) publicUrl = `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
  publicUrl = publicUrl.replace(/\/+$/, '');
  try {
    const parsed = new URL(publicUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('scheme');
  } catch {
    throw new Error(`public_url must be an http or https address, got "${publicUrl}".`);
  }

  const adaptersFile = isObject(file.adapters) ? file.adapters : {};
  const adapters: PinshiftConfig['adapters'] = {};
  if (isObject(adaptersFile.codecast) && typeof adaptersFile.codecast.url === 'string' && typeof adaptersFile.codecast.token_file === 'string') {
    adapters.codecast = {
      url: adaptersFile.codecast.url,
      token_file: resolve(expandHome(adaptersFile.codecast.token_file)),
      ...(typeof adaptersFile.codecast.sender_name === 'string' ? { sender_name: adaptersFile.codecast.sender_name } : {}),
      ...(typeof adaptersFile.codecast.timeout_ms === 'number' ? { timeout_ms: adaptersFile.codecast.timeout_ms } : {}),
    };
  }
  // Half of the HTTP settings is a mistake, not a wish for the command, so it configures nothing.
  if (isObject(adaptersFile.codecast) && adaptersFile.codecast.url === undefined && adaptersFile.codecast.token_file === undefined) {
    adapters.codecast = {
      ...(typeof adaptersFile.codecast.bin === 'string' ? { bin: expandHome(adaptersFile.codecast.bin) } : {}),
      ...(typeof adaptersFile.codecast.timeout_ms === 'number' ? { timeout_ms: adaptersFile.codecast.timeout_ms } : {}),
    };
  }
  if (isObject(adaptersFile.t3)) {
    adapters.t3 = {
      ...(typeof adaptersFile.t3.bin === 'string' ? { bin: expandHome(adaptersFile.t3.bin) } : {}),
      ...(typeof adaptersFile.t3.base_dir === 'string' ? { base_dir: expandHome(adaptersFile.t3.base_dir) } : {}),
      ...(typeof adaptersFile.t3.timeout_ms === 'number' ? { timeout_ms: adaptersFile.t3.timeout_ms } : {}),
    };
  }

  return { listen: { host, port }, public_url: publicUrl, data_dir: dataDir, adapters };
}

/** The address a process on this machine reaches the service at. */
export function localUrl(config: PinshiftConfig): string {
  const host = config.listen.host === '0.0.0.0' || config.listen.host === '::' ? '127.0.0.1' : config.listen.host;
  return `http://${host.includes(':') ? `[${host}]` : host}:${config.listen.port}`;
}

export function ensureDataDir(dataDir: string): void {
  mkdirSync(join(dataDir, 'files'), { recursive: true, mode: 0o700 });
  try {
    chmodSync(dataDir, 0o700);
  } catch {
    // A directory we do not own keeps its mode.
  }
}

export type LocalTokenKind = 'admin' | 'agent';

export function localTokenPath(dataDir: string, kind: LocalTokenKind): string {
  return join(dataDir, `${kind}-token`);
}

/** The token a local command uses, or null when the service never ran here. */
export function readLocalToken(dataDir: string, kind: LocalTokenKind): string | null {
  const path = localTokenPath(dataDir, kind);
  if (!existsSync(path)) return null;
  const value = readFileSync(path, 'utf8').trim();
  return value || null;
}

export function writeLocalToken(dataDir: string, kind: LocalTokenKind, secret: string): void {
  const path = localTokenPath(dataDir, kind);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${secret}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}
