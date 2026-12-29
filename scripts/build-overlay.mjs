// Bundles the overlay into one classic script: dist/pinshift.js, served by the service at /pinshift.js.
// And the gateway Worker into one module: dist/gateway-worker.js, which `pinshift gateway init` copies.
import { build } from 'esbuild';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = join(root, 'dist', 'pinshift.js');
mkdirSync(dirname(outfile), { recursive: true });

await build({
  entryPoints: [join(root, 'src', 'overlay', 'index.ts')],
  outfile,
  bundle: true,
  format: 'iife',
  target: ['es2020', 'safari15'],
  minify: !process.argv.includes('--dev'),
  sourcemap: process.argv.includes('--dev') ? 'inline' : false,
  legalComments: 'none',
  banner: { js: '/* pinshift overlay. MIT. Style preview and anchor order after Tack (github.com/Dkibkalo/tack, MIT). */' },
  logLevel: 'warning',
});
console.log(`dist/pinshift.js ${(statSync(outfile).size / 1024).toFixed(1)} kB`);

const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const worker = join(root, 'dist', 'gateway-worker.js');
await build({
  entryPoints: [join(root, 'src', 'gateway', 'worker.ts')],
  outfile: worker,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: ['es2022'],
  legalComments: 'none',
  // The version lets a copy that is kept in another repository say which release it is. It comes last: sites check the start of this line.
  banner: { js: `// The pinshift gateway. Written by \`pinshift gateway init\`, run it again to update. Do not edit. MIT. pinshift ${version}` },
  logLevel: 'warning',
});
console.log(`dist/gateway-worker.js ${(statSync(worker).size / 1024).toFixed(1)} kB`);
