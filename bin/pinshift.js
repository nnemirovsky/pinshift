#!/usr/bin/env node
// In a checkout this runs the TypeScript source (Node strips the types itself), so a stale build is never what answers.
// An installed package has no source and sits under node_modules, where Node strips nothing: there it runs the build.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const built = new URL('../dist/cli/main.js', import.meta.url);
const source = new URL('../src/cli/main.ts', import.meta.url);
const installed = /[\\/]node_modules[\\/]/.test(fileURLToPath(import.meta.url));
const useSource = existsSync(fileURLToPath(source)) && (!installed || !existsSync(fileURLToPath(built)));
const { runProcess } = await import(useSource ? source.href : built.href);
await runProcess();
