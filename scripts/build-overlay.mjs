// Bundles the overlay into one classic script: dist/pinshift.js, served by the service at /pinshift.js.
import { build } from 'esbuild';
import { mkdirSync, statSync } from 'node:fs';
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
