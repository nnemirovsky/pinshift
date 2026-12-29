// The `pinshift` command.

import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { resolve as resolvePath } from 'node:path';
import { parseArgs } from 'node:util';
import type { ParseArgsConfig } from 'node:util';

import { attachedGets, formatSession, parseSession } from '../shared/api.ts';
import type {
  AttachResponse,
  CreateLinkResponse,
  CreateTokenResponse,
  HealthResponse,
  ListNotesResponse,
  ListSitesResponse,
  ListTokensResponse,
  NoteResponse,
  SiteResponse,
} from '../shared/api.ts';
import type { Note, Site } from '../shared/types.ts';
import { sessionFromEnv } from '../mcp/session.ts';
import { defaultSkillsDir } from '../mcp/skills.ts';
import { runStdio } from '../mcp/stdio.ts';
import { batchLine, watch } from '../mcp/watch.ts';
import { bookmarklet, startProxy } from '../proxy/index.ts';
import { defaultConfigPath, loadConfig, localTokenPath } from '../server/config.ts';
import { createService } from '../server/index.ts';
import { renderNoteDetail, renderNoteList } from '../server/render.ts';
import { VERSION } from '../server/version.ts';
import { CliError, createClient, needToken, resolveTarget } from './client.ts';
import type { Client } from './client.ts';
import { describeGateway, initGateway } from './gateway.ts';
import { describeInit, initSkills } from './init.ts';
import type { InitAgent } from './init.ts';

export interface Io {
  out(text: string): void;
  err(text: string): void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Aborts when the process is asked to stop. */
  signal: AbortSignal;
}

type Options = NonNullable<ParseArgsConfig['options']>;
type Values = Record<string, string | boolean | string[] | undefined>;

interface Command {
  usage: string;
  summary: string;
  options?: Options;
  help?: string[];
  run(ctx: { values: Values; args: string[]; io: Io; json: boolean }): Promise<number | void>;
}

const SESSION_OPTION: Options = { session: { type: 'string' } };
const SESSION_HELP = '  --session <provider:id>   The session you are, for example t3:<thread id>, codecast:<id> or claude:<id>. Default: read from the environment.';

function str(values: Values, name: string): string | null {
  const value = values[name];
  return typeof value === 'string' && value !== '' ? value : null;
}

function list(values: Values, name: string): string[] {
  const value = values[name];
  return Array.isArray(value) ? value : [];
}

function whole(values: Values, name: string): number | null {
  const value = str(values, name);
  if (value === null) return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new CliError(`--${name} must be a whole number, zero or more.`);
  return parsed;
}

function one(args: string[], what: string, usage: string): string {
  const value = args[0];
  if (!value) throw new CliError(`Say ${what}. Usage: ${usage}`);
  return value;
}

/** The session of this call as the header value: the flag, else the environment. */
function sessionOf(values: Values, io: Io): string | null {
  const flag = str(values, 'session');
  if (flag) {
    const parsed = parseSession(flag);
    if (!parsed) throw new CliError('--session must look like t3:<thread id>, codecast:<session id> or claude:<session id>.');
    return formatSession(parsed);
  }
  const fromEnv = sessionFromEnv(io.env);
  return fromEnv ? formatSession(fromEnv) : null;
}

function agent(values: Values, io: Io): Client {
  return createClient(io.env, 'agent', sessionOf(values, io));
}

function admin(io: Io): Client {
  return createClient(io.env, 'admin', null);
}

function show(ctx: { io: Io; json: boolean }, value: unknown, text: string): void {
  ctx.io.out(ctx.json ? JSON.stringify(value, null, 2) : text);
}

function label(note: Note): string {
  return `note #${note.seq} (${note.id})`;
}

function siteLine(site: Site): string {
  return `${site.name}  ${site.id}  ${site.mode}  access ${site.access}  capture ${site.capture}  ${site.origins.join(' ')}${site.repo ? `  repo ${site.repo}` : ''}${site.deliver === 't3' ? `  deliver t3 from ${site.t3_base}` : ''}${site.t3_threads ? '  t3-threads on' : ''}`;
}

function query(params: Record<string, string | null | undefined>): string {
  const out = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) out.set(key, value);
  const text = out.toString();
  return text ? `?${text}` : '';
}

function gitBranch(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 3000 }, (error, stdout) => {
      const branch = error ? '' : stdout.trim();
      resolve(branch && branch !== 'HEAD' ? branch : null);
    });
  });
}

/** The site options that `site add` and `site set` share, as the service takes them. */
function siteOptions(values: Values, cwd: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  // The service has its own working directory, so a path is only good in full.
  const repo = str(values, 'repo');
  if (repo) out.repo = resolvePath(cwd, repo);
  for (const key of ['access', 'mode', 'capture', 'deliver']) if (str(values, key)) out[key] = str(values, key);
  if (str(values, 't3-base')) out.t3_base = str(values, 't3-base');
  const threads = str(values, 't3-threads');
  if (threads !== null) {
    if (threads !== 'on' && threads !== 'off') throw new CliError('--t3-threads must be on or off.');
    out.t3_threads = threads === 'on';
  }
  return out;
}

const SITE_OPTIONS = { repo: { type: 'string' }, access: { type: 'string' }, mode: { type: 'string' }, capture: { type: 'string' }, deliver: { type: 'string' }, 't3-base': { type: 'string' }, 't3-threads': { type: 'string' } } as const;

const T3_HELP = [
  '  --deliver <where>         Where notes go when the reviewer picks nothing. session (default): to a session that attached. t3: each round starts a new T3 Code thread, in its own worktree of the project at --repo.',
  '  --t3-base <ref>           What that worktree starts from. Default: the default branch of origin, for example origin/main.',
  '  --t3-threads <on|off>     Let reviewers also pick any open T3 Code thread of that project. Shows them the thread titles. Default off.',
];

async function siteMap(client: Client): Promise<Map<string, Site>> {
  return new Map((await client.call<ListSitesResponse>('GET', '/api/sites')).sites.map((s) => [s.id, s]));
}

function until(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

/** On only when asked for by flag or variable, and either way of saying no wins. */
export function channelWanted(values: { channel?: unknown; 'no-channel'?: unknown }, env: NodeJS.ProcessEnv): boolean {
  if (values['no-channel'] === true || env.PINSHIFT_CHANNEL === '0') return false;
  return values.channel === true || env.PINSHIFT_CHANNEL === '1';
}

async function runWatch(ctx: { values: Values; io: Io; json: boolean }, once: boolean): Promise<number> {
  const { values, io } = ctx;
  const session = sessionOf(values, io);
  const fallback = values.fallback === true;
  // A plugin monitor must not double up with another wake-up path, and must not wake the model to say it has nothing to watch.
  if (fallback && (session?.startsWith('t3:') || session?.startsWith('codecast:') || io.env.PINSHIFT_CHANNEL === '1')) return 0;
  const target = resolveTarget(io.env, 'agent');
  if (fallback && !target.token) return 0;
  const token = needToken(target, 'agent');
  const timeout = whole(values, 'timeout');
  const stop = new AbortController();
  const end = (): void => stop.abort();
  io.signal.addEventListener('abort', end, { once: true });
  const timer = timeout !== null ? setTimeout(end, timeout * 1000) : null;
  try {
    const result = await watch({
      url: target.url,
      token,
      session,
      site: str(values, 'site'),
      since: whole(values, 'since') ?? 0,
      signal: stop.signal,
      onBatch: (batch) => {
        io.out(ctx.json ? JSON.stringify(batch) : batchLine(batch));
        if (once) stop.abort();
      },
    });
    if (result.refused) throw new CliError(result.refused);
    return 0;
  } finally {
    if (timer) clearTimeout(timer);
    io.signal.removeEventListener('abort', end);
  }
}

const WATCH_OPTIONS: Options = { site: { type: 'string' }, since: { type: 'string' }, fallback: { type: 'boolean' }, ...SESSION_OPTION };
const WATCH_HELP = [
  '  --site <id|name>          Only this site. With a session, it also brings the notes on that site that were routed to no session.',
  SESSION_HELP,
  '  --since <cursor>          Start after this cursor. Default 0: what is still waiting counts as the first batch.',
  '  --fallback                For a plugin monitor: exit quietly when the service already pushes into this session (T3 Code, codecast), when PINSHIFT_CHANNEL=1 says the channel does it, or when no service is configured.',
];

const COMMANDS: Record<string, Command> = {
  serve: {
    usage: 'pinshift serve [--host <host>] [--port <port>] [--public-url <url>] [--data-dir <dir>] [--quiet]',
    summary: 'Run the service.',
    options: { host: { type: 'string' }, port: { type: 'string' }, 'public-url': { type: 'string' }, 'data-dir': { type: 'string' }, quiet: { type: 'boolean' } },
    help: [
      '  --host <host>             Address to listen on. Default 127.0.0.1.',
      '  --port <port>             Port to listen on. Default 7467.',
      '  --public-url <url>        The address browsers reach the service at. Default: the listen address.',
      '  --data-dir <dir>          Where the database, screenshots and token files live. Default ~/.local/share/pinshift.',
      '  --quiet                   No request log.',
      `Config file: ${defaultConfigPath({})} (PINSHIFT_CONFIG overrides). Environment: PINSHIFT_HOST, PINSHIFT_PORT, PINSHIFT_PUBLIC_URL, PINSHIFT_DATA_DIR.`,
    ],
    async run({ values, io, json }) {
      const port = whole(values, 'port');
      let config;
      try {
        config = loadConfig(io.env, {
          ...(str(values, 'host') ? { host: str(values, 'host') as string } : {}),
          ...(port !== null ? { port } : {}),
          ...(str(values, 'public-url') ? { public_url: str(values, 'public-url') as string } : {}),
          ...(str(values, 'data-dir') ? { data_dir: str(values, 'data-dir') as string } : {}),
        });
      } catch (error) {
        throw new CliError(error instanceof Error ? error.message : 'The config could not be read.');
      }
      const quiet = values.quiet === true;
      let service;
      try {
        service = await createService(config, { log: quiet || json ? () => undefined : (line) => io.out(`${new Date().toISOString()} ${line}`) });
      } catch (error) {
        throw new CliError(error instanceof Error ? error.message : 'The service could not start.');
      }
      if (json) io.out(JSON.stringify({ url: service.url, public_url: config.public_url, data_dir: config.data_dir, version: VERSION }));
      else {
        io.out(`pinshift ${VERSION} is listening on ${service.url}`);
        if (config.public_url !== service.url) io.out(`Browsers reach it at ${config.public_url}`);
        io.out(`Data: ${config.data_dir}`);
        io.out(`Tokens for local commands: ${localTokenPath(config.data_dir, 'admin')} and ${localTokenPath(config.data_dir, 'agent')}`);
        io.out('Next: `pinshift site add <name> --origin <https://your-site>`, then `pinshift attach <name>` from an agent session.');
      }
      await until(io.signal);
      await service.close();
      return 0;
    },
  },

  status: {
    usage: 'pinshift status',
    summary: 'Say whether the service runs and what waits in it.',
    async run(ctx) {
      const target = resolveTarget(ctx.io.env, 'agent');
      let health: HealthResponse;
      try {
        const response = await fetch(`${target.url}/health`);
        health = (await response.json()) as HealthResponse;
        if (!response.ok || !health.ok) throw new Error('not ok');
      } catch {
        throw new CliError(`pinshift is not running at ${target.url}. Start it with \`pinshift serve\`.`);
      }
      const out: Record<string, unknown> = { url: target.url, public_url: target.publicUrl, version: health.version, overlay: health.overlay };
      const lines = [`pinshift ${health.version} runs at ${target.url}`, health.overlay ? 'The overlay is built.' : 'The overlay is not built: run `npm run build` in the pinshift directory.'];
      if (target.token) {
        const client = createClient(ctx.io.env, 'agent', null);
        const sites = (await client.call<ListSitesResponse>('GET', '/api/sites')).sites;
        const waiting = (await client.call<ListNotesResponse>('GET', '/api/notes')).notes;
        out.sites = sites.map((s) => s.name);
        out.waiting = waiting.length;
        lines.push(sites.length ? `Sites: ${sites.map((s) => s.name).join(', ')}` : 'No sites yet. Add one with `pinshift site add <name> --origin <origin>`.');
        lines.push(`${waiting.length} note${waiting.length === 1 ? '' : 's'} waiting for an agent.`);
      } else lines.push('No token is set for this shell, so sites and notes are not shown.');
      const session = sessionFromEnv(ctx.io.env);
      out.session = session ? formatSession(session) : null;
      lines.push(session ? `This shell is session ${formatSession(session)}.` : 'This shell is in no agent session that pinshift recognises.');
      show(ctx, out, lines.join('\n'));
    },
  },

  'site add': {
    usage: 'pinshift site add <name> --origin <origin> [--origin <origin>]... [--repo <path>] [--access login|link] [--mode staging|production] [--capture element|off] [--deliver session|t3] [--t3-base <ref>] [--t3-threads on|off]',
    summary: 'Register a site to review.',
    options: { origin: { type: 'string', multiple: true }, ...SITE_OPTIONS },
    help: [
      '  --origin <origin>         An origin the overlay may call from, for example https://staging.example.com. One leading wildcard label is allowed: https://*.example.pages.dev.',
      '  --repo <path>             Local checkout the site is built from, for commit lookups.',
      '  --access <how>            login: signed-in people get the overlay through the site\'s own gateway (see `pinshift gateway init --help`). link: a secret review link opens it. Default login, or link when every origin is on this machine.',
      '  --mode <mode>             staging (default) or production: the overlay marks the page as live, takes no screenshots by itself, and what comes through a review link waits until the reviewer confirms it.',
      '  --capture <mode>          element or off. Default element on staging, off on production.',
      ...T3_HELP,
    ],
    async run(ctx) {
      const name = one(ctx.args, 'the site name', COMMANDS['site add']!.usage);
      const origins = list(ctx.values, 'origin');
      if (origins.length === 0) throw new CliError('Give at least one --origin, for example --origin https://staging.example.com.');
      const result = await admin(ctx.io).call<SiteResponse>('POST', '/api/sites', {
        name,
        origins,
        ...siteOptions(ctx.values, ctx.io.cwd),
      });
      const next = result.site.access === 'login' ? `Signed-in reviewers get the overlay through a gateway on the site. For a site behind Cloudflare: \`pinshift gateway init --help\`.${result.script_tag.includes('src="/') ? '' : ` On this machine it is reviewed by link and needs this tag, in development only:\n${result.script_tag}`}` : `Put this tag on its pages:\n${result.script_tag}`;
      show(ctx, result, `Added the site ${result.site.name} (${result.site.id}, ${result.site.mode}, access ${result.site.access}).\n${next}`);
    },
  },

  'site set': {
    usage: 'pinshift site set <name|id> [--add-origin <origin>]... [--remove-origin <origin>]... [--repo <path>] [--access login|link] [--mode staging|production] [--capture element|off] [--deliver session|t3] [--t3-base <ref>] [--t3-threads on|off] [--name <new name>]',
    summary: 'Change a site.',
    options: { 'add-origin': { type: 'string', multiple: true }, 'remove-origin': { type: 'string', multiple: true }, name: { type: 'string' }, ...SITE_OPTIONS },
    help: T3_HELP,
    async run(ctx) {
      const which = one(ctx.args, 'which site', COMMANDS['site set']!.usage);
      const client = admin(ctx.io);
      const site = (await client.call<ListSitesResponse>('GET', '/api/sites')).sites.find((s) => s.id === which || s.name === which);
      if (!site) throw new CliError(`There is no site "${which}". List the sites with \`pinshift site ls\`.`);
      const patch = siteOptions(ctx.values, ctx.io.cwd);
      if (str(ctx.values, 'name')) patch.name = str(ctx.values, 'name');
      const add = list(ctx.values, 'add-origin');
      const remove = new Set(list(ctx.values, 'remove-origin'));
      if (add.length || remove.size) patch.origins = [...new Set([...site.origins, ...add])].filter((o) => !remove.has(o));
      if (Object.keys(patch).length === 0) throw new CliError('Nothing to change. Give at least one option, see `pinshift site set --help`.');
      const result = await client.call<SiteResponse>('PATCH', `/api/sites/${encodeURIComponent(site.id)}`, patch);
      show(ctx, result, `Changed the site: ${siteLine(result.site)}`);
    },
  },

  'site ls': {
    usage: 'pinshift site ls',
    summary: 'List the sites.',
    async run(ctx) {
      const result = await agent(ctx.values, ctx.io).call<ListSitesResponse>('GET', '/api/sites');
      show(ctx, result, result.sites.length ? result.sites.map(siteLine).join('\n') : 'No sites yet. Add one with `pinshift site add <name> --origin <origin>`.');
    },
  },

  'token create': {
    usage: 'pinshift token create --kind gateway|agent|reviewer|admin --name <name> [--site <id|name>]',
    summary: 'Make a token. Its secret is shown once.',
    options: { kind: { type: 'string' }, name: { type: 'string' }, site: { type: 'string' } },
    help: ['  --kind <kind>             gateway (held by a site, passes on what its signed-in reviewers do), agent (lists and works on notes), reviewer (one site, for the overlay) or admin.', '  --name <name>             What the token is for.', '  --site <id|name>          The site of a reviewer token. Also limits an agent or gateway token to one site.'],
    async run(ctx) {
      const kind = str(ctx.values, 'kind');
      const name = str(ctx.values, 'name');
      if (!kind || !name) throw new CliError(`Give --kind and --name. Usage: ${COMMANDS['token create']!.usage}`);
      const result = await admin(ctx.io).call<CreateTokenResponse>('POST', '/api/tokens', { kind, name, site: str(ctx.values, 'site') });
      show(ctx, result, `${result.secret}\nThis is the only time the token is shown (${result.token.kind}, id ${result.token.id}). Store it now.`);
    },
  },

  'token ls': {
    usage: 'pinshift token ls',
    summary: 'List the tokens, without their secrets.',
    async run(ctx) {
      const result = await admin(ctx.io).call<ListTokensResponse>('GET', '/api/tokens');
      show(ctx, result, result.tokens.map((t) => `${t.id}  ${t.kind}  ${t.name}${t.site_id ? `  site ${t.site_id}` : ''}  created ${t.created_at}`).join('\n') || 'No tokens.');
    },
  },

  'token revoke': {
    usage: 'pinshift token revoke <id>',
    summary: 'Stop a token from working.',
    async run(ctx) {
      const id = one(ctx.args, 'the token id', COMMANDS['token revoke']!.usage);
      const result = await admin(ctx.io).call<{ revoked: true }>('DELETE', `/api/tokens/${encodeURIComponent(id)}`);
      show(ctx, result, `Revoked the token ${id}.`);
    },
  },

  'gateway init': {
    usage: 'pinshift gateway init <dir> [--host <host>=<site>]... [--team <team>] [--aud <tag>] [--vpc-service <id>] [--front]',
    summary: 'Write a Cloudflare Worker that lets signed-in people review a site.',
    options: { host: { type: 'string', multiple: true }, team: { type: 'string' }, aud: { type: 'string' }, 'vpc-service': { type: 'string' }, name: { type: 'string' }, front: { type: 'boolean' } },
    help: [
      '  --host <host>=<site>      A host name of the site and the pinshift site (id or name) it belongs to.',
      '  --team <team>             Your Cloudflare Access team: acme for acme.cloudflareaccess.com.',
      '  --aud <tag>               The audience tag of the Access application that covers /_pinshift on those hosts.',
      '  --vpc-service <id>        The Workers VPC service that reaches pinshift through a Cloudflare Tunnel. Fill it in later when it does not exist yet.',
      '  --front                   Put the Worker on a route in front of the hosts, so the site itself needs no change. Without it the site\'s own Worker calls it through a service binding.',
      '  --name <name>             Name of the Worker. Default pinshift-gateway.',
      'It writes worker.js and wrangler.jsonc, and needs --host, --team and --aud for that. After an update of pinshift, run it again with the directory alone: worker.js is replaced, and the wrangler.jsonc that is there is kept as it is.',
    ],
    async run(ctx) {
      const dir = one(ctx.args, 'the directory to write to', COMMANDS['gateway init']!.usage);
      const result = initGateway({ dir: resolvePath(ctx.io.cwd, dir), hosts: list(ctx.values, 'host'), team: str(ctx.values, 'team') ?? null, aud: str(ctx.values, 'aud') ?? null, vpcService: str(ctx.values, 'vpc-service') ?? null, front: ctx.values.front === true, name: str(ctx.values, 'name') ?? 'pinshift-gateway' });
      show(ctx, result, describeGateway(result));
    },
  },

  link: {
    usage: 'pinshift link <site> [--url <page url>] [--reviewer <name>]',
    summary: 'Make a review link that is not tied to a session.',
    options: { url: { type: 'string' }, reviewer: { type: 'string' } },
    help: ['  --url <page url>          The page the link opens. Default: the first origin of the site.', '  --reviewer <name>         Name written on the notes made through this link.'],
    async run(ctx) {
      const site = one(ctx.args, 'which site', COMMANDS.link!.usage);
      const result = await agent(ctx.values, ctx.io).call<CreateLinkResponse>('POST', '/api/links', {
        site,
        ...(str(ctx.values, 'url') ? { url: str(ctx.values, 'url') } : {}),
        ...(str(ctx.values, 'reviewer') ? { reviewer: str(ctx.values, 'reviewer') } : {}),
      });
      show(ctx, result, `${result.review_link}\nOpen it in a browser to review ${result.site.name}. ${result.site.access === 'login' ? 'It asks for the sign-in of the site and holds no secret.' : 'It is a secret: whoever has it can write notes on this site.'}`);
    },
  },

  attach: {
    usage: 'pinshift attach <site> [--url <page url>] [--origin <origin>] [--branch <branch>] [--commit <sha>] [--reviewer <name>] [--session <provider:id>]',
    summary: 'Tie your session to a site and get the review link for it.',
    options: { url: { type: 'string' }, origin: { type: 'string' }, branch: { type: 'string' }, commit: { type: 'string' }, reviewer: { type: 'string' }, ...SESSION_OPTION },
    help: [
      '  --url <page url>          The page the review link opens, for example the staging address of your branch.',
      '  --origin <origin>         Creates the site with this origin when it does not exist yet (local admin token only).',
      '  --branch <branch>         Branch you work on. Default: the branch of the current directory.',
      '  --commit <sha>            Commit the reviewed deployment is built from. Helps route notes by page build.',
      '  --reviewer <name>         Name written on the notes made through this link.',
      SESSION_HELP,
    ],
    async run(ctx) {
      const site = one(ctx.args, 'which site', COMMANDS.attach!.usage);
      const session = sessionOf(ctx.values, ctx.io);
      if (!session) throw new CliError('This shell is not inside an agent session that pinshift knows. Say which with --session, for example --session claude:<session id>.');
      const client = createClient(ctx.io.env, str(ctx.values, 'origin') && !ctx.io.env.PINSHIFT_TOKEN ? 'admin' : 'agent', session);
      const result = await client.call<AttachResponse>('POST', '/api/attach', {
        site,
        session: parseSession(session),
        ...(str(ctx.values, 'url') ? { url: str(ctx.values, 'url') } : {}),
        ...(str(ctx.values, 'origin') ? { origin: str(ctx.values, 'origin') } : {}),
        branch: str(ctx.values, 'branch') ?? (await gitBranch(ctx.io.cwd)),
        commit: str(ctx.values, 'commit'),
        ...(str(ctx.values, 'reviewer') ? { reviewer: str(ctx.values, 'reviewer') } : {}),
      });
      show(
        ctx,
        result,
        [
          `Attached ${formatSession(result.binding.session)} to the site ${result.site.name} (${result.site.mode}).`,
          ...(result.site.access === 'login'
            ? [`Review address: ${result.review_link}`, `It asks for the sign-in of the site, once per browser. After that the overlay is on every page. ${attachedGets(result.site)}`]
            : [`Review link, for the reviewer only: ${result.review_link}`, 'Notes sent through it come to this session.', `If the site does not load the overlay yet, it needs this tag: ${result.script_tag}`]),
        ].join('\n'),
      );
    },
  },

  list: {
    usage: 'pinshift list [--site <id|name>] [--status <list>] [--round <id>] [--path <path>] [--mine] [--build <sha>] [--session <provider:id>]',
    summary: 'List review notes. Default: the ones waiting for an agent.',
    options: { site: { type: 'string' }, status: { type: 'string' }, round: { type: 'string' }, path: { type: 'string' }, mine: { type: 'boolean' }, build: { type: 'string' }, ...SESSION_OPTION },
    help: [
      '  --site <id|name>          Only this site.',
      '  --status <list>           Comma list of open, claimed, fixed, accepted, dropped, or all. Default open,claimed.',
      '  --round <id>              Only the notes of one round.',
      '  --path <path>             Only notes on this page path.',
      '  --mine                    Only notes routed to your session or claimed by it.',
      '  --build <sha>             Commit the site is built from now: fixed notes then say whether it contains their fix.',
      SESSION_HELP,
    ],
    async run(ctx) {
      const client = agent(ctx.values, ctx.io);
      const v = ctx.values;
      const result = await client.call<ListNotesResponse>(
        'GET',
        `/api/notes${query({ site: str(v, 'site'), status: str(v, 'status'), round: str(v, 'round'), path: str(v, 'path'), build: str(v, 'build'), mine: v.mine === true ? '1' : null })}`,
      );
      if (ctx.json) return void ctx.io.out(JSON.stringify(result, null, 2));
      const count = result.notes.length;
      const intro = count === 0 ? 'No notes match. Nothing is waiting for an agent here.' : `${count} note${count === 1 ? '' : 's'}, oldest first. Cursor ${result.cursor}.`;
      ctx.io.out(renderNoteList(result.notes, count ? await siteMap(client) : new Map(), intro).replace('with pinshift_get', 'with `pinshift get <id>`'));
    },
  },

  get: {
    usage: 'pinshift get <id> [--build <sha>]',
    summary: 'Show one note in full.',
    options: { build: { type: 'string' }, ...SESSION_OPTION },
    help: ['  --build <sha>             Commit the site is built from now, to learn whether a fix is deployed.'],
    async run(ctx) {
      const id = one(ctx.args, 'the note id', COMMANDS.get!.usage);
      const client = agent(ctx.values, ctx.io);
      const result = await client.call<NoteResponse>('GET', `/api/notes/${encodeURIComponent(id)}${query({ build: str(ctx.values, 'build') })}`);
      if (ctx.json) return void ctx.io.out(JSON.stringify(result, null, 2));
      ctx.io.out(renderNoteDetail(result.note, (await siteMap(client)).get(result.note.site_id) ?? null));
    },
  },

  claim: {
    usage: 'pinshift claim <id> [--session <provider:id>]',
    summary: 'Mark an open note as yours to fix.',
    options: SESSION_OPTION,
    help: [SESSION_HELP],
    async run(ctx) {
      const id = one(ctx.args, 'the note id', COMMANDS.claim!.usage);
      const result = await agent(ctx.values, ctx.io).call<NoteResponse>('POST', `/api/notes/${encodeURIComponent(id)}/claim`, {});
      show(ctx, result, `Claimed ${label(result.note)}. When it is done: \`pinshift resolve ${result.note.id} -m "<summary>" --commit <sha>\`.`);
    },
  },

  release: {
    usage: 'pinshift release <id> [--session <provider:id>]',
    summary: 'Give a claimed note back.',
    options: SESSION_OPTION,
    help: [SESSION_HELP],
    async run(ctx) {
      const id = one(ctx.args, 'the note id', COMMANDS.release!.usage);
      const result = await agent(ctx.values, ctx.io).call<NoteResponse>('POST', `/api/notes/${encodeURIComponent(id)}/release`, {});
      show(ctx, result, `Released ${label(result.note)}. It is open for any agent again.`);
    },
  },

  reply: {
    usage: 'pinshift reply <id> -m <text> [--session <provider:id>]',
    summary: 'Write to the reviewer in a note thread.',
    options: { message: { type: 'string', short: 'm' }, ...SESSION_OPTION },
    help: ['  -m, --message <text>      What to tell the reviewer.', SESSION_HELP],
    async run(ctx) {
      const id = one(ctx.args, 'the note id', COMMANDS.reply!.usage);
      const body = str(ctx.values, 'message') ?? ctx.args.slice(1).join(' ');
      if (!body) throw new CliError('Give the message with -m "<text>".');
      const result = await agent(ctx.values, ctx.io).call<NoteResponse>('POST', `/api/notes/${encodeURIComponent(id)}/reply`, { body });
      show(ctx, result, `Your reply is in the thread of ${label(result.note)}. The note is still ${result.note.status}.`);
    },
  },

  resolve: {
    usage: 'pinshift resolve <id> -m <summary> [--commit <sha>] [--session <provider:id>]',
    summary: 'Report a note as fixed.',
    options: { message: { type: 'string', short: 'm' }, commit: { type: 'string' }, ...SESSION_OPTION },
    help: ['  -m, --message <summary>   What changed and where. The reviewer reads this.', '  --commit <sha>            The commit that carries the fix.', SESSION_HELP],
    async run(ctx) {
      const id = one(ctx.args, 'the note id', COMMANDS.resolve!.usage);
      const summary = str(ctx.values, 'message') ?? ctx.args.slice(1).join(' ');
      if (!summary) throw new CliError('Give the summary with -m "<what changed>".');
      const result = await agent(ctx.values, ctx.io).call<NoteResponse>('POST', `/api/notes/${encodeURIComponent(id)}/resolve`, { summary, commit: str(ctx.values, 'commit') });
      show(ctx, result, `Recorded ${label(result.note)} as fixed${result.note.fix?.commit ? ` in commit ${result.note.fix.commit}` : ', with no commit'}. The reviewer now accepts it or sends it back.`);
    },
  },

  watch: {
    usage: 'pinshift watch [--site <id|name>] [--session <provider:id>] [--once] [--since <cursor>] [--fallback] [--json]',
    summary: 'Stay running and print one line each time notes need an agent.',
    options: { ...WATCH_OPTIONS, once: { type: 'boolean' } },
    help: [
      ...WATCH_HELP,
      '  --once                    Exit after the first batch.',
      'Prints nothing while nothing happens, and keeps reconnecting when the service is away. A line carries numbers, ids, kinds and page paths, never note text.',
      'With a session it reports what is routed to that session or claimed by it. Without one it reports everything on the site.',
    ],
    run: (ctx) => runWatch(ctx, ctx.values.once === true),
  },

  wait: {
    usage: 'pinshift wait [--site <id|name>] [--session <provider:id>] [--timeout <seconds>] [--since <cursor>] [--fallback] [--json]',
    summary: 'Block until notes need an agent, print them as one line, and exit. The same as `pinshift watch --once`.',
    options: { ...WATCH_OPTIONS, timeout: { type: 'string' } },
    help: [...WATCH_HELP, '  --timeout <seconds>       Give up after this long and exit 0 with no output. Default: wait for as long as it takes.'],
    run: (ctx) => runWatch(ctx, true),
  },

  mcp: {
    usage: 'pinshift mcp [--no-skills] [--channel | --no-channel]',
    summary: 'Run an MCP server on stdin and stdout that forwards to the service.',
    options: { 'no-skills': { type: 'boolean' }, channel: { type: 'boolean' }, 'no-channel': { type: 'boolean' } },
    help: [
      '  --no-skills               Leave the skills out (PINSHIFT_MCP_SKILLS=0 does the same). Use it where the skills are installed as files already.',
      '  --channel                 Announce new notes as Claude Code channel events (PINSHIFT_CHANNEL=1 does the same). Off by default: use it only where Claude Code loads this server as a channel.',
      '  --no-channel              Never announce, whatever else is set (PINSHIFT_CHANNEL=0 does the same).',
      'The session comes from PINSHIFT_SESSION, T3CODE_THREAD_ID, CODECAST_SESSION_ID, CODECAST_CONVERSATION_ID or CLAUDE_CODE_SESSION_ID, in that order.',
      'A server with a channel does not offer MCP protocol revision 2026-07-28 or later, because Claude Code registers no channel on those. If a client still insists on it, start the client with MCP_PROTOCOL_NEGOTIATION=legacy.',
    ],
    async run({ values, io }) {
      const target = resolveTarget(io.env, 'agent');
      const session = sessionFromEnv(io.env);
      const skills = !(values['no-skills'] === true || io.env.PINSHIFT_MCP_SKILLS === '0');
      // Opt-in: nothing tells this process whether Claude Code loaded it as a channel, and an unloaded channel drops events silently.
      const channel = channelWanted(values, io.env);
      // Without a token the server still starts, so the agent sees the tools and reads why they fail.
      const server = await runStdio({ url: target.url, token: target.token ?? '', session: session ? formatSession(session) : null, skills, channel });
      io.signal.addEventListener('abort', () => void server.close(), { once: true });
      await server.closed;
      return 0;
    },
  },

  proxy: {
    usage: 'pinshift proxy <target url> --site <id|name> [--host <host>] [--port <port>]',
    summary: 'Serve a site through a local proxy that adds the overlay tag, for sites that cannot carry it.',
    options: { site: { type: 'string' }, host: { type: 'string' }, port: { type: 'string' } },
    help: ['  --site <id|name>          The pinshift site the proxied pages belong to. The proxy address must be one of its origins.', '  --host <host>             Address to listen on. Default 127.0.0.1.', '  --port <port>             Port to listen on. Default 7468.'],
    async run(ctx) {
      const targetUrl = one(ctx.args, 'the address of the site to proxy', COMMANDS.proxy!.usage);
      const which = str(ctx.values, 'site');
      if (!which) throw new CliError('Say which pinshift site this is with --site <id|name>.');
      const client = agent(ctx.values, ctx.io);
      const site = (await client.call<ListSitesResponse>('GET', '/api/sites')).sites.find((s) => s.id === which || s.name === which);
      if (!site) throw new CliError(`There is no site "${which}". Add it with \`pinshift site add ${which} --origin <the proxy address>\`.`);
      let proxy;
      try {
        proxy = await startProxy({ target: targetUrl, host: str(ctx.values, 'host') ?? '127.0.0.1', port: whole(ctx.values, 'port') ?? 7468, service_url: client.target.publicUrl, site: site.id });
      } catch (error) {
        throw new CliError(error instanceof Error ? error.message : 'The proxy could not start.');
      }
      const registered = site.origins.includes(new URL(proxy.url).origin);
      show(
        ctx,
        { url: proxy.url, target: targetUrl, site: site.id },
        `Proxying ${targetUrl} at ${proxy.url} with the overlay of ${site.name}.${registered ? '' : `\nThe overlay will be refused until the proxy address is an origin of the site: \`pinshift site set ${site.name} --add-origin ${new URL(proxy.url).origin}\`.`}`,
      );
      await until(ctx.io.signal);
      await proxy.close();
      return 0;
    },
  },

  bookmarklet: {
    usage: 'pinshift bookmarklet <site>',
    summary: 'Print a bookmarklet that loads the overlay on the page you are on.',
    async run(ctx) {
      const which = one(ctx.args, 'which site', COMMANDS.bookmarklet!.usage);
      const client = agent(ctx.values, ctx.io);
      const site = (await client.call<ListSitesResponse>('GET', '/api/sites')).sites.find((s) => s.id === which || s.name === which);
      if (!site) throw new CliError(`There is no site "${which}". List the sites with \`pinshift site ls\`.`);
      const code = bookmarklet(client.target.publicUrl, site.id);
      show(ctx, { bookmarklet: code, site: site.id }, code);
    },
  },

  init: {
    usage: 'pinshift init [--global] [--agent claude|codex|all] [--dry-run] [--dir <path>]',
    summary: 'Copy the pinshift skills into this project for agents that read skills from files.',
    options: { global: { type: 'boolean' }, agent: { type: 'string' }, 'dry-run': { type: 'boolean' }, dir: { type: 'string' } },
    help: [
      '  --global                  Install into your home directory instead of the current project.',
      '  --agent <which>           claude (.claude/skills), codex (.agents/skills) or all. Default all.',
      '  --dry-run                 Say what would be written and write nothing.',
      '  --dir <path>              The project directory. Default: the current one.',
      'A copy is updated only while it is exactly what pinshift wrote. A copy changed by hand, or a directory pinshift did not write, is left alone and reported.',
    ],
    async run(ctx) {
      const which = str(ctx.values, 'agent') ?? 'all';
      if (which !== 'claude' && which !== 'codex' && which !== 'all') throw new CliError('--agent must be claude, codex or all.');
      const agents: InitAgent[] = which === 'all' ? ['claude', 'codex'] : [which];
      const dryRun = ctx.values['dry-run'] === true;
      const root = ctx.values.global === true ? ctx.io.env.HOME || homedir() : (str(ctx.values, 'dir') ?? ctx.io.cwd);
      let results;
      try {
        results = initSkills({ root, source: defaultSkillsDir(ctx.io.env), agents, dryRun, version: VERSION });
      } catch (error) {
        throw new CliError(error instanceof Error ? error.message : 'The skills could not be copied.');
      }
      const register = { claude: 'claude mcp add pinshift -- pinshift mcp --no-skills', codex: 'codex mcp add pinshift -- pinshift mcp --no-skills' };
      if (ctx.json) return void ctx.io.out(JSON.stringify({ dry_run: dryRun, skills: results, register }, null, 2));
      ctx.io.out(
        [
          ...describeInit(results, dryRun),
          '',
          'To give the agents the pinshift tools, register the MCP server (not run for you):',
          ...agents.map((a) => `  ${register[a]}`),
          'The skills are files now, so the server is told to leave its own copy out.',
        ].join('\n'),
      );
    },
  },
};

function overview(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length));
  return [
    `pinshift ${VERSION}: review a deployed web UI and hand the notes to a coding agent.`,
    '',
    'Usage: pinshift <command> [options]',
    '',
    ...Object.entries(COMMANDS).map(([name, command]) => `  ${name.padEnd(width)}  ${command.summary}`),
    '',
    'Every command takes --json for machine output and --help for its options.',
    'The service is found through PINSHIFT_URL and PINSHIFT_TOKEN, else through the local config and token files.',
  ].join('\n');
}

function commandHelp(command: Command): string {
  const options = (command.help ?? []).filter((line) => line.startsWith('  '));
  const notes = (command.help ?? []).filter((line) => !line.startsWith('  '));
  return [`Usage: ${command.usage}`, '', command.summary, '', ...options, '  --json                    Machine output.', '  -h, --help                This text.', ...(notes.length ? ['', ...notes] : [])].join('\n');
}

export async function main(argv: string[], io: Io): Promise<number> {
  const first = argv[0];
  if (!first || first === '--help' || first === '-h' || first === 'help') {
    io.out(overview());
    return 0;
  }
  if (first === '--version' || first === '-v' || first === 'version') {
    io.out(VERSION);
    return 0;
  }
  const two = argv[1] && !argv[1].startsWith('-') ? `${first} ${argv[1]}` : null;
  const name = two && COMMANDS[two] ? two : first;
  const command = COMMANDS[name];
  if (!command) {
    const group = Object.keys(COMMANDS).filter((key) => key.startsWith(`${first} `));
    io.err(group.length ? `pinshift: say which: ${group.map((key) => `\`pinshift ${key}\``).join(', ')}.` : `pinshift: there is no command "${first}". Run \`pinshift --help\` for the list.`);
    return 2;
  }
  const rest = argv.slice(name === two ? 2 : 1);
  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: { ...(command.options ?? {}), json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }, allowPositionals: true, strict: true });
  } catch (error) {
    io.err(`pinshift: ${error instanceof Error ? error.message.replace(/\.? To specify.*$/s, '.') : 'the options could not be read.'} Run \`pinshift ${name} --help\`.`);
    return 2;
  }
  const values = parsed.values as Values;
  if (values.help === true) {
    io.out(commandHelp(command));
    return 0;
  }
  try {
    return (await command.run({ values, args: parsed.positionals, io, json: values.json === true })) ?? 0;
  } catch (error) {
    if (error instanceof CliError) {
      io.err(`pinshift: ${error.message}`);
      return error.exitCode;
    }
    io.err(`pinshift: ${error instanceof Error ? error.message : 'something went wrong.'}`);
    return 1;
  }
}

/** Runs the command of this process and exits with its code. */
export async function runProcess(): Promise<void> {
  const stop = new AbortController();
  const end = (): void => stop.abort();
  process.once('SIGINT', end);
  process.once('SIGTERM', end);
  const code = await main(process.argv.slice(2), {
    out: (text) => void process.stdout.write(`${text}\n`),
    err: (text) => void process.stderr.write(`${text}\n`),
    env: process.env,
    cwd: process.cwd(),
    signal: stop.signal,
  });
  process.exitCode = code;
  // A finished command must not be kept alive by an idle socket.
  if (process.stdout.writableLength === 0) process.exit(code);
  else process.stdout.once('drain', () => process.exit(code));
}

if ((import.meta as { main?: boolean }).main) void runProcess();
