// `pinshift gateway init`: the Cloudflare Worker of a reviewed site, ready to deploy.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GATEWAY_PATH } from '../shared/api.ts';
import { CliError } from './client.ts';

export interface GatewayInput {
  dir: string;
  /** `<host>=<site>` pairs. */
  hosts: string[];
  team: string;
  aud: string;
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
  hosts: string[];
  /** The pinshift sites behind those hosts. */
  sites: string[];
  needs_vpc_service: boolean;
  front: boolean;
}

const PLACEHOLDER = 'FILL-IN-THE-VPC-SERVICE-ID';

export function initGateway(input: GatewayInput): GatewayResult {
  const sites: Record<string, string> = {};
  for (const pair of input.hosts) {
    const [host, site, ...rest] = pair.split('=');
    if (!host || !site || rest.length || !/^[a-z0-9.-]+$/i.test(host) || !/^[A-Za-z0-9._-]+$/.test(site)) throw new CliError(`--host must look like example.com=<site>, got "${pair}".`);
    sites[host.toLowerCase()] = site;
  }
  if (!/^[a-z0-9-]+$/i.test(input.team)) throw new CliError('--team is only the first part of the Access address: acme for acme.cloudflareaccess.com.');
  if (!/^[a-f0-9]{64}$/i.test(input.aud)) throw new CliError('--aud is the 64 character audience tag of the Access application.');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(input.name)) throw new CliError('--name is lowercase letters, digits and dashes.');

  let worker: string;
  try {
    worker = readFileSync(fileURLToPath(new URL('../../dist/gateway-worker.js', import.meta.url)), 'utf8');
  } catch {
    throw new CliError('The gateway is not built yet. Run `npm run build` in the pinshift directory first.');
  }
  mkdirSync(input.dir, { recursive: true });
  const paths = { worker: join(input.dir, 'worker.js'), config: join(input.dir, 'wrangler.jsonc') };
  writeFileSync(paths.worker, worker);
  const keep = existsSync(paths.config);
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
    writeFileSync(paths.config, `${JSON.stringify(config, null, 2)}\n`);
  }
  return { dir: input.dir, ...paths, config_written: !keep, hosts: Object.keys(sites), sites: [...new Set(Object.values(sites))], needs_vpc_service: !keep && !input.vpcService, front: input.front };
}

export function describeGateway(result: GatewayResult): string {
  return [
    `Wrote ${result.worker}`,
    result.config_written ? `Wrote ${result.config}` : `Kept ${result.config}, which was there already.`,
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
