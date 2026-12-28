// `pinshift gateway init`: the Cloudflare Worker of a reviewed site, ready to deploy.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { VERSION } from '../server/version.ts';
import { GATEWAY_PATH } from '../shared/api.ts';
import { CliError } from './client.ts';

export interface GatewayInput {
  dir: string;
  /** `<host>=<site>` pairs. None is fine when the directory has a wrangler.jsonc already. */
  hosts: string[];
  team: string | null;
  aud: string | null;
  vpcService: string | null;
  front: boolean;
  name: string;
}

export interface GatewayResult {
  dir: string;
  worker: string;
  config: string;
  /** False when a wrangler.jsonc was there already and was kept. */
  config_written: boolean;
  /** The pinshift version the Worker was written by. */
  version: string;
  /** Empty when the settings were kept: they are not read back. */
  hosts: string[];
  /** The pinshift sites behind those hosts. */
  sites: string[];
  needs_vpc_service: boolean;
  front: boolean;
}

const PLACEHOLDER = 'FILL-IN-THE-VPC-SERVICE-ID';

export function initGateway(input: GatewayInput): GatewayResult {
  const paths = { worker: join(input.dir, 'worker.js'), config: join(input.dir, 'wrangler.jsonc') };
  // A directory that has its settings is an update: only worker.js is written, and no flag is needed.
  const keep = existsSync(paths.config);
  if (!keep && (!input.team || !input.aud || input.hosts.length === 0)) throw new CliError('Give --host, --team and --aud. Only a directory that has a wrangler.jsonc already needs none of them.');

  const sites: Record<string, string> = {};
  for (const pair of input.hosts) {
    const [host, site, ...rest] = pair.split('=');
    if (!host || !site || rest.length || !/^[a-z0-9.-]+$/i.test(host) || !/^[A-Za-z0-9._-]+$/.test(site)) throw new CliError(`--host must look like example.com=<site>, got "${pair}".`);
    sites[host.toLowerCase()] = site;
  }
  if (input.team && !/^[a-z0-9-]+$/i.test(input.team)) throw new CliError('--team is only the first part of the Access address: acme for acme.cloudflareaccess.com.');
  if (input.aud && !/^[a-f0-9]{64}$/i.test(input.aud)) throw new CliError('--aud is the 64 character audience tag of the Access application.');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(input.name)) throw new CliError('--name is lowercase letters, digits and dashes.');

  let worker: string;
  try {
    worker = readFileSync(fileURLToPath(new URL('../../dist/gateway-worker.js', import.meta.url)), 'utf8');
  } catch {
    throw new CliError('The gateway is not built yet. Run `npm run build` in the pinshift directory first.');
  }
  mkdirSync(input.dir, { recursive: true });
  writeFileSync(paths.worker, worker);
  if (!keep) {
    const config = {
      name: input.name,
      main: 'worker.js',
      compatibility_date: '2026-12-01',
      // Reached only from the site: through its route, or through a service binding.
      workers_dev: false,
      preview_urls: false,
      ...(input.front ? { routes: Object.keys(sites).map((host) => `${host}/*`) } : {}),
      vars: { PINSHIFT_SITES: sites, ACCESS_TEAM: input.team, ACCESS_AUD: input.aud },
      vpc_services: [{ binding: 'PINSHIFT_SERVICE', service_id: input.vpcService ?? PLACEHOLDER }],
    };
    // The audience tag is 64 hex digits, which a secret scanner takes for a key. It is an identifier that every login of the application carries.
    const text = JSON.stringify(config, null, 2).replace(/^(\s*"ACCESS_AUD": "[a-f0-9]{64}")$/im, '$1 // The audience tag of the Access application. Not a secret. gitleaks:allow');
    writeFileSync(paths.config, `${text}\n`);
    // Wrangler leaves its cache beside the settings.
    const ignore = join(input.dir, '.gitignore');
    if (!existsSync(ignore)) writeFileSync(ignore, '.wrangler/\n');
  }
  const hosts = keep ? [] : Object.keys(sites);
  return { dir: input.dir, ...paths, config_written: !keep, version: VERSION, hosts, sites: keep ? [] : [...new Set(Object.values(sites))], needs_vpc_service: !keep && !input.vpcService, front: input.front };
}

export function describeGateway(result: GatewayResult): string {
  // An update: the settings, the token and the Access application are in place already.
  if (!result.config_written) {
    return [
      `Wrote ${result.worker} (pinshift ${result.version})`,
      `Kept ${result.config}, which was there already. Flags given now change nothing in it.`,
      '',
      'Then deploy it the way this Worker is deployed: `npx wrangler deploy` in that directory, or commit the file where a pipeline deploys it.',
      'The secret PINSHIFT_TOKEN stays as it is. A deploy does not touch it.',
    ].join('\n');
  }
  return [
    `Wrote ${result.worker} (pinshift ${result.version})`,
    `Wrote ${result.config}`,
    '',
    'Then, in that directory:',
    ...(result.needs_vpc_service ? [`  put the id of your Workers VPC service in wrangler.jsonc, in place of ${PLACEHOLDER}`] : []),
    `  pinshift token create --kind gateway --name <name>${result.sites.length === 1 ? ` --site ${result.sites[0]}` : ''}   (on the machine of the service)`,
    '  npx wrangler deploy',
    '  npx wrangler secret put PINSHIFT_TOKEN   (paste the gateway token)',
    '',
    `The Access application has to cover ${result.hosts.map((host) => `${host}${GATEWAY_PATH}`).join(' and ')} and nothing else, with its cookie path setting off.`,
    result.front ? 'The Worker is on a route in front of the site, so the site itself stays as it is. On the Workers Free plan set that route to fail open (dashboard, Workers Routes), or the site stops with an error page after 100,000 requests in a day.' : "The site's own Worker sends /_pinshift requests to it through a service binding and asks it for the tag. See the setup skill, references/gateway.md.",
    `Open https://${result.hosts[0]}${GATEWAY_PATH}/ once and sign in. The handle is then on every page, in that browser only.`,
  ].join('\n');
}
