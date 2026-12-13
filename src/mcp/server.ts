#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { getFileDiff } from '../core/git.js';
import { buildFiletreeSnapshot } from '../core/monitor.js';
import type { FiletreeSnapshot } from '../core/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const APP_URI = 'ui://agy-filetree/app.html';

function parseDataDirArg(): string | undefined {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (val && val !== '${PLUGIN_DATA}') return val;
    }
  }
  return undefined;
}

const DATA_DIR = parseDataDirArg();

function resolveAppHtmlPath(): string {
  if (process.env.AGY_FILETREE_APP_HTML) {
    return process.env.AGY_FILETREE_APP_HTML;
  }
  const candidates = [
    path.resolve(__dirname, '..', 'ui', 'index.html'),
    path.resolve(__dirname, 'ui', 'index.html'),
    path.resolve(__dirname, 'index.html'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function readAppHtml(): string {
  const htmlPath = resolveAppHtmlPath();
  if (!fs.existsSync(htmlPath)) {
    return `<!doctype html><html lang="en"><body style="font-family:system-ui;padding:24px;"><h2>Live Filetree UI not built yet</h2><p>Expected: ${htmlPath}</p></body></html>`;
  }
  return fs.readFileSync(htmlPath, 'utf8');
}

function summarizeSnapshot(snap: FiletreeSnapshot): string {
  const gitPart = snap.git.isRepo
    ? `git=${snap.git.branch} (${snap.git.isClean ? 'clean' : `+${snap.git.totalAdded} -${snap.git.totalDeleted}, ${snap.git.changedCount} changed`})`
    : 'not a git repo';
  const lines = [
    `Live Filetree — Workspace: "${snap.workspaceName}" (${gitPart})`,
    `- Status: ${snap.rightNow.headline}`,
    `- Session: "${snap.sessionTitle}" (${snap.surface}) · Touched files: ${snap.touched.length}`,
  ];
  for (const f of snap.touched.slice(0, 10)) {
    const diff = f.added || f.deleted ? ` (+${f.added} -${f.deleted})` : '';
    lines.push(`  • [${f.badge}] ${f.relPath}${diff}`);
  }
  return lines.join('\n');
}

const QuerySchema = {
  sessionId: z.string().optional().describe('Optional conversationId to monitor'),
  workspaceRoot: z.string().optional().describe('Optional workspace root directory path'),
  browseRoot: z.string().optional().describe('Optional folder currently browsed in ALL FILES'),
  showHidden: z.boolean().optional().describe('Whether to include hidden dotfiles in ALL FILES'),
};

const DiffSchema = {
  workspaceRoot: z.string().describe('Workspace root directory'),
  relPath: z.string().describe('Relative file or folder path to diff or preview'),
};

const server = new McpServer({
  name: 'agy-filetree',
  version: '1.0.0',
});

server.registerResource(
  'agy-filetree-app',
  APP_URI,
  {
    title: 'Live Filetree',
    description:
      'Live workspace file tree monitoring every file Antigravity reads, edits, and commits in real time.',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: readAppHtml(),
      },
    ],
  }),
);

server.registerTool(
  'open_filetree',
  {
    title: 'Live Filetree',
    description:
      'Open the Live Filetree side pane to monitor every file the agent reads, edits, and commits in real time with git diffs and one-click file opening.',
    inputSchema: QuerySchema,
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Live Filetree' },
          { type: 'global', title: 'Live Filetree' },
        ],
      },
    },
  },
  async (args) => {
    const snap = buildFiletreeSnapshot({
      sessionId: args.sessionId,
      workspaceRoot: args.workspaceRoot,
      browseRoot: args.browseRoot,
      showHidden: args.showHidden,
      dataDir: DATA_DIR,
    });
    return {
      content: [{ type: 'text', text: summarizeSnapshot(snap) }],
      structuredContent: snap as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'get_filetree_state',
  {
    title: 'Get Live Filetree State',
    description:
      'Fetch the latest workspace tree, touched file statuses (reading/opened/editing/edited/committed), and git diff summary.',
    inputSchema: QuerySchema,
    _meta: {
      ui: {
        visibility: ['app', 'model'],
      },
    },
  },
  async (args) => {
    const snap = buildFiletreeSnapshot({
      sessionId: args.sessionId,
      workspaceRoot: args.workspaceRoot,
      browseRoot: args.browseRoot,
      showHidden: args.showHidden,
      dataDir: DATA_DIR,
    });
    return {
      content: [{ type: 'text', text: summarizeSnapshot(snap) }],
      structuredContent: snap as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'get_file_diff',
  {
    title: 'Get File Diff or Preview',
    description: 'Fetch unified git diff (or clean preview) for a workspace file or directory.',
    inputSchema: DiffSchema,
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async (args) => {
    const diff = getFileDiff(args.workspaceRoot, args.relPath);
    return {
      content: [{ type: 'text', text: diff.diffText || diff.previewText || 'No diff available.' }],
      structuredContent: diff as unknown as Record<string, unknown>,
    };
  },
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('Live Filetree MCP server failed:', err);
  process.exit(1);
});
