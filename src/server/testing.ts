// A real service on a free port with a temporary data directory, for tests of anything that talks to it.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CreateTokenResponse, SiteResponse } from '../shared/api.ts';
import type { Deliverer, Delivery, PinshiftConfig, ThreadStarter } from '../shared/config.ts';
import type { OpenThread, Site } from '../shared/types.ts';
import { readLocalToken } from './config.ts';
import { createService } from './index.ts';

export interface TestServiceOptions {
  /** Origins of the test site. Default `http://localhost:3000`. */
  origins?: string[];
  /** Default: one that records every delivery in `deliveries` and reports it as sent. */
  deliverer?: Deliverer;
  repo?: string | null;
  /** `production` makes the test site one. Default `staging`. */
  mode?: Site['mode'];
  /** `login` switches the site over once it is made, which also ends `reviewLink` and `reviewerToken`. Default `link`. */
  access?: Site['access'];
  /** Where the overlay bundle is. Default: `dist/pinshift.js` of this package. */
  overlayPath?: string;
  /** Directory of the skills served over MCP. Default: `skills` of this package. Null serves none. */
  skillsDir?: string | null;
}

export interface TestService {
  url: string;
  adminToken: string;
  agentToken: string;
  site: Site;
  /** A page token of the reviewer `tester`, as the overlay would hold it after opening `reviewLink`. */
  reviewerToken: string;
  /** The review link of the test site for the reviewer `tester`, not tied to a session. */
  reviewLink: string;
  /** The reviewer cookie that opening `reviewLink` set, as a `Cookie` header value. */
  reviewerCookie: string;
  dataDir: string;
  api<T>(method: string, path: string, opts?: { token?: string; body?: unknown; headers?: Record<string, string> }): Promise<{ status: number; json: T }>;
  deliveries: Delivery[];
  /** Every T3 thread the service asked for. The first is `new-thread-1`. */
  starts: Array<Parameters<ThreadStarter['start']>[0]>;
  /** What T3 lists as open. Tests change it. */
  threads: OpenThread[];
  close(): Promise<void>;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

export async function startTestService(opts: TestServiceOptions = {}): Promise<TestService> {
  const dataDir = mkdtempSync(join(tmpdir(), 'pinshift-test-'));
  const deliveries: Delivery[] = [];
  const starts: TestService['starts'] = [];
  const threads: OpenThread[] = [];
  const recorder: Deliverer = {
    supports: () => true,
    deliver: async (delivery) => {
      deliveries.push(delivery);
      return { ok: true, detail: 'recorded by the test service' };
    },
    t3: {
      start: async (request) => {
        const id = `new-thread-${starts.push(request)}`;
        return { ok: true, session: { provider: 't3', id, label: request.title }, detail: 'started by the test service' };
      },
      threads: async () => ({ ok: true, threads }),
    },
  };
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const config: PinshiftConfig = { listen: { host: '127.0.0.1', port }, public_url: url, data_dir: dataDir, adapters: {} };
  const service = await createService(config, {
    deliverer: opts.deliverer ?? recorder,
    ...(opts.overlayPath ? { overlayPath: opts.overlayPath } : {}),
    ...(opts.skillsDir !== undefined ? { skillsDir: opts.skillsDir } : {}),
  });
  const adminToken = readLocalToken(dataDir, 'admin') as string;
  const agentToken = readLocalToken(dataDir, 'agent') as string;

  const api = async <T>(method: string, path: string, o: { token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<{ status: number; json: T }> => {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    let body: string | Uint8Array<ArrayBuffer> | undefined;
    if (o.body instanceof Uint8Array) body = new Uint8Array(o.body);
    else if (o.body !== undefined) {
      body = JSON.stringify(o.body);
      headers['content-type'] ??= 'application/json';
    }
    const response = await fetch(url + path, { method, headers, ...(body !== undefined ? { body } : {}), redirect: 'manual' });
    const text = await response.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: response.status, json: json as T };
  };

  try {
    const origins = opts.origins ?? ['http://localhost:3000'];
    // Review links, because the helper opens one to get its reviewer token.
    const created = await api<SiteResponse>('POST', '/api/sites', { token: adminToken, body: { name: 'test', origins, repo: opts.repo ?? null, mode: opts.mode ?? 'staging', access: 'link' } });
    if (created.status !== 201) throw new Error(`The test site could not be created: ${JSON.stringify(created.json)}`);
    const link = await api<{ review_link: string }>('POST', '/api/links', { token: adminToken, body: { site: created.json.site.id, reviewer: 'tester' } });
    if (link.status !== 201) throw new Error(`The test review link could not be created: ${JSON.stringify(link.json)}`);
    const entry = await fetch(link.json.review_link, { redirect: 'manual' });
    const reviewerToken = /#pinshift=(.+)$/.exec(entry.headers.get('location') ?? '')?.[1];
    const reviewerCookie = (entry.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    if (!reviewerToken || !reviewerCookie) throw new Error('The test review link did not hand out a page token.');
    const site = opts.access === 'login' ? (await api<SiteResponse>('PATCH', `/api/sites/${created.json.site.id}`, { token: adminToken, body: { access: 'login' } })).json.site : created.json.site;
    return { url, adminToken, agentToken, site, reviewerToken, reviewLink: link.json.review_link, reviewerCookie, dataDir, api, deliveries, starts, threads, close };
  } catch (error) {
    await close();
    throw error;
  }

  async function close(): Promise<void> {
    await service.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

export type { CreateTokenResponse };
