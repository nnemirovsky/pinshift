#!/usr/bin/env node
// In a checkout this runs the TypeScript source (Node strips the types itself), so a stale build is never what answers.
// An installed package has no source and sits under node_modules, where Node strips nothing: there it runs the build.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Node 22.18 is the oldest that has both things this needs without a flag: node:sqlite, and running TypeScript in a checkout.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  process.stderr.write(`pinshift needs Node 22.18 or newer, and this is Node ${process.versions.node}. Update Node, or start pinshift with a newer one: /path/to/newer/node ${fileURLToPath(import.meta.url)}\n`);
  process.exit(1);
}

// On Node 22, node:sqlite still says on every command that it is experimental. It is the module Node 24 ships without the notice.
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
  if (type === 'ExperimentalWarning' && String(warning).includes('SQLite')) return;
  return emitWarning.call(this, warning, ...rest);
};

const built = new URL('../dist/cli/main.js', import.meta.url);
const source = new URL('../src/cli/main.ts', import.meta.url);
const installed = /[\\/]node_modules[\\/]/.test(fileURLToPath(import.meta.url));
const useSource = existsSync(fileURLToPath(source)) && (!installed || !existsSync(fileURLToPath(built)));
const { runProcess } = await import(useSource ? source.href : built.href);
await runProcess();
