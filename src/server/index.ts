// Starts the service: the database, the local token files, and the HTTP server.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import { createDeliverer } from '../adapters/index.ts';
import { SkillSet } from '../mcp/skills.ts';
import type { Deliverer, PinshiftConfig } from '../shared/config.ts';
import { ensureDataDir, readLocalToken, writeLocalToken } from './config.ts';
import type { LocalTokenKind } from './config.ts';
import { Core } from './core.ts';
import { createHttpHandler } from './http.ts';
import { Hub } from './hub.ts';
import { Store } from './store.ts';

export interface ServiceDeps {
  /** Wakes agent sessions. Default: the adapters named in the config. */
  deliverer?: Deliverer;
  /** Gets one line per request and per delivery. Never a token, a note text or a full address. Default: silent. */
  log?: (line: string) => void;
  /** Where the built overlay bundle is. Default: `dist/pinshift.js` of this package. */
  overlayPath?: string;
  /** Directory of the skills served over MCP. Default: `skills` of this package. Null serves none. */
  skillsDir?: string | null;
}

export interface RunningService {
  url: string;
  port: number;
  close(): Promise<void>;
}

/** Makes sure the admin and agent token files exist and that the database knows them. */
function localTokens(store: Store, dataDir: string): void {
  for (const kind of ['admin', 'agent'] as LocalTokenKind[]) {
    const existing = readLocalToken(dataDir, kind);
    if (existing) store.adoptToken({ kind, name: 'local', secret: existing });
    else writeLocalToken(dataDir, kind, store.createToken({ kind, name: 'local', site_id: null, binding_id: null }).secret);
  }
}

export async function createService(config: PinshiftConfig, deps: ServiceDeps = {}): Promise<RunningService> {
  ensureDataDir(config.data_dir);
  const store = new Store(join(config.data_dir, 'pinshift.db'), config.public_url);
  const log = deps.log ?? (() => undefined);
  const core = new Core({ store, hub: new Hub(), config, deliverer: deps.deliverer ?? createDeliverer(config), log });
  localTokens(store, config.data_dir);

  const skills = deps.skillsDir === null ? null : new SkillSet(deps.skillsDir);
  const handler = createHttpHandler({ core, skills, log, ...(deps.overlayPath ? { overlayPath: deps.overlayPath } : {}) });
  const server = http.createServer((req, res) => handler.handle(req, res));
  // Long polls and event streams outlive the default request timeout on purpose.
  server.requestTimeout = 0;

  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      store.close();
      reject(error.code === 'EADDRINUSE' ? new Error(`Port ${config.listen.port} on ${config.listen.host} is already in use. Is pinshift running already? Pick another with --port.`) : error);
    });
    server.listen(config.listen.port, config.listen.host, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const host = config.listen.host.includes(':') ? `[${config.listen.host}]` : config.listen.host;

  let closing: Promise<void> | null = null;
  return {
    url: `http://${host}:${port}`,
    port,
    close() {
      closing ??= (async () => {
        core.shutdown();
        handler.closeStreams();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
        store.close();
      })();
      return closing;
    },
  };
}

export type { Deliverer, PinshiftConfig } from '../shared/config.ts';
