import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  minify: true,
};

await build({
  ...shared,
  entryPoints: [path.join(root, 'src', 'mcp', 'server.ts')],
  outfile: path.join(root, 'dist', 'mcp', 'server.mjs'),
  banner: {
    js: "import { createRequire as __ftCreateRequire } from 'node:module'; const require = __ftCreateRequire(import.meta.url);",
  },
});

await build({
  ...shared,
  entryPoints: [path.join(root, 'src', 'hooks', 'track.ts')],
  outfile: path.join(root, 'dist', 'hooks', 'track.mjs'),
});

await build({
  ...shared,
  entryPoints: [path.join(root, 'src', 'cli', 'tui.ts')],
  outfile: path.join(root, 'dist', 'cli', 'agy-filetree.mjs'),
  banner: {
    js: '#!/usr/bin/env node',
  },
});

console.log('Bundled server.mjs, track.mjs, and agy-filetree.mjs');
