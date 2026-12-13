import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-filetree');

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

const serverBundle = path.join(projectRoot, 'dist', 'mcp', 'server.mjs');
const hookBundle = path.join(projectRoot, 'dist', 'hooks', 'track.mjs');
const cliBundle = path.join(projectRoot, 'dist', 'cli', 'agy-filetree.mjs');
const uiBundle = path.join(projectRoot, 'dist', 'ui', 'index.html');

for (const file of [serverBundle, hookBundle, cliBundle, uiBundle]) {
  if (!fs.existsSync(file)) {
    console.error(`Build output missing: ${file}. Run "npm run build" first.`);
    process.exit(1);
  }
}

fs.mkdirSync(targetDir, { recursive: true });

// Copy manifest, hooks.json, and assets
copyRecursive(path.join(projectRoot, 'plugin'), targetDir);

// Copy self-contained bundles
const copyTargets = [
  [serverBundle, path.join(targetDir, 'dist', 'mcp', 'server.mjs')],
  [hookBundle, path.join(targetDir, 'dist', 'hooks', 'track.mjs')],
  [cliBundle, path.join(targetDir, 'dist', 'cli', 'agy-filetree.mjs')],
  [uiBundle, path.join(targetDir, 'dist', 'ui', 'index.html')],
];

for (const [src, dest] of copyTargets) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

// Portable ${PLUGIN_ROOT} and ${PLUGIN_DATA} MCP server config
const mcpConfig = {
  mcpServers: {
    'agy-filetree': {
      command: 'node',
      args: ['${PLUGIN_ROOT}/dist/mcp/server.mjs', '--data-dir=${PLUGIN_DATA}'],
    },
  },
};

fs.writeFileSync(
  path.join(targetDir, 'mcp_config.json'),
  JSON.stringify(mcpConfig, null, 2) + '\n',
  'utf8',
);

console.log(`Installed self-contained Live Filetree plugin to: ${targetDir}`);
console.log(`Run CLI TUI directly: node "${path.join(targetDir, 'dist', 'cli', 'agy-filetree.mjs')}"`);
