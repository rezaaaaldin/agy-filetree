import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getFileDiff } from '../core/git.js';
import { buildFiletreeSnapshot } from '../core/monitor.js';
import type { FileDiffResult, FiletreeSnapshot, TouchStatus, TreeNode } from '../core/types.js';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  inverse: '\x1b[7m',
  purple: '\x1b[38;5;177m',
  amber: '\x1b[38;5;214m',
  green: '\x1b[38;5;82m',
  red: '\x1b[38;5;203m',
  cyan: '\x1b[38;5;117m',
  blue: '\x1b[38;5;75m',
  gray: '\x1b[38;5;244m',
  bgSelect: '\x1b[48;5;237m',
  altEnter: '\x1b[?1049h\x1b[?25l',
  altExit: '\x1b[?25h\x1b[?1049l',
  clearHome: '\x1b[2J\x1b[H',
};

interface FlatRow {
  kind: 'section' | 'node';
  label?: string;
  node?: TreeNode;
  depth: number;
  expanded?: boolean;
}

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

function padOrTruncate(s: string, width: number): string {
  const plain = stripAnsi(s);
  if (plain.length <= width) return s + ' '.repeat(Math.max(0, width - plain.length));
  // Safely truncate plain string when overflowing narrow panes
  return plain.slice(0, Math.max(1, width - 1)) + '…';
}

function colorForStatus(status: TouchStatus): string {
  switch (status) {
    case 'reading':
    case 'opened':
      return ANSI.purple;
    case 'editing':
    case 'edited':
    case 'uncommitted':
      return ANSI.amber;
    case 'committed':
      return ANSI.green;
    default:
      return '';
  }
}

function symbolForStatus(status: TouchStatus): string {
  switch (status) {
    case 'reading':
      return '◉';
    case 'opened':
      return '●';
    case 'editing':
      return '✎';
    case 'edited':
      return '!';
    case 'committed':
      return '✓';
    case 'uncommitted':
      return '·';
    default:
      return ' ';
  }
}

function copyToClipboard(text: string): boolean {
  try {
    if (process.platform === 'win32') {
      execFileSync('clip', [], { input: text, windowsHide: true });
      return true;
    }
    if (process.platform === 'darwin') {
      execFileSync('pbcopy', [], { input: text });
      return true;
    }
    execFileSync('xclip', ['-selection', 'clipboard'], { input: text });
    return true;
  } catch {
    return false;
  }
}

function printHelp(): void {
  process.stdout.write(`agy-filetree — Live file monitor TUI for Google Antigravity CLI & IDE

Usage:
  agy-filetree [workspace-dir] [options]

Options:
  --session <id>   Monitor a specific Antigravity conversation ID
  --touched        Start filtered to agent-touched files only
  --hidden         Show hidden dotfiles
  --once           Print a single static snapshot and exit
  --json           Print raw snapshot JSON and exit
  -h, --help       Show this help message

Interactive Controls:
  j / k or ↑ / ↓   Move selection
  Enter / → / l    Expand/collapse folder or preview file
  ← / h            Collapse folder
  d                Show unified git diff (or clean preview) for file/folder
  /                Search files live (Esc to clear)
  t                Toggle "Touched only" filter
  .                Toggle hidden dotfiles
  r                Force refresh
  c                Copy selected relative path to clipboard
  q / Ctrl+C       Quit
`);
}

function parseArgs(argv: string[]) {
  let workspaceRoot: string | undefined;
  let sessionId: string | undefined;
  let touchedOnly = false;
  let showHidden = false;
  let once = false;
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') help = true;
    else if (a === '--touched') touchedOnly = true;
    else if (a === '--hidden') showHidden = true;
    else if (a === '--once') once = true;
    else if (a === '--json') json = true;
    else if (a === '--session' && argv[i + 1]) {
      sessionId = argv[++i];
    } else if (!a.startsWith('-') && !workspaceRoot) {
      const resolved = path.resolve(a);
      if (fs.existsSync(resolved)) workspaceRoot = resolved;
    }
  }

  return { workspaceRoot, sessionId, touchedOnly, showHidden, once, json, help };
}

function autoExpandTouched(nodes: TreeNode[], expanded: Set<string>, collapsed: Set<string>): void {
  for (const n of nodes) {
    if (n.type === 'dir') {
      if (n.status !== 'none' && !collapsed.has(n.relPath)) expanded.add(n.relPath);
      if (n.children) autoExpandTouched(n.children, expanded, collapsed);
    }
  }
}

function filterTree(nodes: TreeNode[], query: string, touchedOnly: boolean): TreeNode[] {
  const out: TreeNode[] = [];
  for (const n of nodes) {
    if (n.type === 'dir') {
      const children = filterTree(n.children ?? [], query, touchedOnly);
      if (children.length > 0 || (!touchedOnly && query && n.name.toLowerCase().includes(query))) {
        out.push({ ...n, children });
      }
    } else {
      const matchQ = !query || n.relPath.toLowerCase().includes(query);
      const matchT = !touchedOnly || (n.status !== 'none' && n.status !== 'uncommitted');
      if (matchQ && matchT) out.push(n);
    }
  }
  return out;
}

function flattenRows(
  snap: FiletreeSnapshot,
  expanded: Set<string>,
  query: string,
  touchedOnly: boolean,
): FlatRow[] {
  const rows: FlatRow[] = [];
  const q = query.trim().toLowerCase();
  const forceExpand = Boolean(q || touchedOnly);
  const filtered = q || touchedOnly ? filterTree(snap.tree, q, touchedOnly) : snap.tree;

  function walk(nodes: TreeNode[], depth: number): void {
    for (const n of nodes) {
      const isDir = n.type === 'dir';
      const isExp = isDir && (forceExpand || expanded.has(n.relPath));
      rows.push({ kind: 'node', node: n, depth, expanded: isExp });
      if (isDir && isExp && n.children) walk(n.children, depth + 1);
    }
  }

  walk(filtered, 0);
  return rows;
}

function formatStaticFrame(
  snap: FiletreeSnapshot,
  rows: FlatRow[],
  cursor: number,
  scrollOffset: number,
  width: number,
  height: number,
  searchMode: boolean,
  searchQuery: string,
  touchedOnly: boolean,
  statusMsg: string,
  diffView: { result: FileDiffResult; scroll: number } | null,
): string {
  const lines: string[] = [];

  // Header line 1: workspace + right-aligned git diff
  const gitRight = snap.git.isRepo
    ? `${ANSI.green}+${snap.git.totalAdded}${ANSI.reset} ${ANSI.red}-${snap.git.totalDeleted}${ANSI.reset} ${ANSI.amber}M:${snap.git.changedCount}${ANSI.reset}`
    : `${ANSI.gray}no git${ANSI.reset}`;
  const leftTitle = `${ANSI.bold}${snap.workspaceName}${ANSI.reset} ${ANSI.gray}(${snap.touched.length} touched)${ANSI.reset}`;
  const gap1 = Math.max(1, width - stripAnsi(leftTitle).length - stripAnsi(gitRight).length);
  lines.push(leftTitle + ' '.repeat(gap1) + gitRight);

  // Header line 2: branch + RIGHT NOW
  const branchStr = snap.git.isRepo ? `${ANSI.cyan}⎇ ${snap.git.branch}${ANSI.reset} ` : '';
  const rnColor =
    snap.rightNow.mode === 'reading' || snap.rightNow.mode === 'searching'
      ? ANSI.purple
      : snap.rightNow.mode === 'editing'
        ? ANSI.amber
        : snap.rightNow.mode === 'thinking'
          ? ANSI.cyan
          : snap.rightNow.mode === 'done'
            ? ANSI.green
            : ANSI.gray;
  lines.push(padOrTruncate(`${branchStr}${rnColor}${snap.rightNow.headline}${ANSI.reset}`, width));

  // Header line 3: search / filter bar
  const searchPrompt = searchMode
    ? `${ANSI.cyan}/ ${searchQuery}█${ANSI.reset}`
    : searchQuery
      ? `${ANSI.cyan}/ ${searchQuery}${ANSI.reset} ${ANSI.gray}(Esc clear)${ANSI.reset}`
      : `${ANSI.gray}/ : search${touchedOnly ? ' · [TOUCHED ONLY]' : ''}${ANSI.reset}`;
  lines.push(padOrTruncate(searchPrompt, width));
  lines.push(`${ANSI.gray}${'─'.repeat(Math.max(10, width))}${ANSI.reset}`);

  const bodyHeight = Math.max(3, height - 6);

  if (diffView) {
    const d = diffView.result;
    const head = `${ANSI.bold}${d.relPath}${ANSI.reset} ${
      d.diffText
        ? `${ANSI.green}+${d.added}${ANSI.reset} ${ANSI.red}-${d.deleted}${ANSI.reset}`
        : `${ANSI.gray}(clean preview)${ANSI.reset}`
    }`;
    lines.push(padOrTruncate(head, width));
    const rawLines = (d.diffText || d.previewText || 'No diff available.').split('\n');
    const slice = rawLines.slice(diffView.scroll, diffView.scroll + bodyHeight - 1);
    for (const raw of slice) {
      let styled = raw;
      if (d.diffText) {
        if (raw.startsWith('@@')) styled = `${ANSI.cyan}${raw}${ANSI.reset}`;
        else if (raw.startsWith('+++') || raw.startsWith('---')) styled = `${ANSI.gray}${raw}${ANSI.reset}`;
        else if (raw.startsWith('+')) styled = `${ANSI.green}${raw}${ANSI.reset}`;
        else if (raw.startsWith('-')) styled = `${ANSI.red}${raw}${ANSI.reset}`;
      }
      lines.push(padOrTruncate(styled, width));
    }
    while (lines.length < height - 2) lines.push('');
    lines.push(`${ANSI.gray}${'─'.repeat(Math.max(10, width))}${ANSI.reset}`);
    lines.push(
      padOrTruncate(
        `${ANSI.gray}Diff/Preview (${diffView.scroll + 1}/${Math.max(1, rawLines.length)}) · j/k scroll · Esc/d back · q quit${ANSI.reset}`,
        width,
      ),
    );
    return lines.join('\n');
  }

  // Filetree body
  if (rows.length === 0) {
    lines.push(`${ANSI.gray}  No matching files.${ANSI.reset}`);
  } else {
    const visible = rows.slice(scrollOffset, scrollOffset + bodyHeight);
    for (let i = 0; i < visible.length; i++) {
      const idx = scrollOffset + i;
      const row = visible[i];
      const n = row.node!;
      const isSelected = idx === cursor;
      const indent = '  '.repeat(row.depth);
      const marker = n.type === 'dir' ? (row.expanded ? '▾ ' : '▸ ') : `${symbolForStatus(n.status)} `;
      const color = colorForStatus(n.status) || (n.type === 'dir' ? ANSI.blue : '');
      const nameStr = n.type === 'dir' ? `${n.name}/` : n.name;

      let rightMeta = '';
      if (n.added || n.deleted) {
        rightMeta += `${ANSI.green}+${n.added}${ANSI.reset} ${ANSI.red}-${n.deleted}${ANSI.reset}`;
      }
      if (n.type === 'dir' && n.modifiedCount > 0) {
        rightMeta += `${rightMeta ? ' ' : ''}${ANSI.amber}M:${n.modifiedCount}${ANSI.reset}`;
      } else if (n.type === 'file' && n.gitCode) {
        rightMeta += `${rightMeta ? ' ' : ''}${ANSI.amber}${n.gitCode}${ANSI.reset}`;
      }

      const leftText = `${indent}${color}${n.status !== 'none' ? ANSI.bold : ''}${marker}${nameStr}${ANSI.reset}`;
      const rightLen = stripAnsi(rightMeta).length;
      const leftAvail = Math.max(12, width - rightLen - (rightLen ? 1 : 0));
      const leftFit = padOrTruncate(leftText, leftAvail);
      const combined = rightLen ? `${leftFit} ${rightMeta}` : leftFit;
      lines.push(isSelected ? `${ANSI.bgSelect}${combined}${ANSI.reset}` : combined);
    }
  }

  while (lines.length < height - 2) lines.push('');
  lines.push(`${ANSI.gray}${'─'.repeat(Math.max(10, width))}${ANSI.reset}`);
  const footer =
    statusMsg ||
    `${ANSI.purple}● Read${ANSI.reset}  ${ANSI.amber}! Edit${ANSI.reset}  ${ANSI.green}✓ Commit${ANSI.reset}  ${ANSI.gray}│ j/k nav · d diff · / search · t touched · c copy · q quit${ANSI.reset}`;
  lines.push(padOrTruncate(footer, width));
  return lines.join('\n');
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const expanded = new Set<string>();
  const collapsed = new Set<string>();
  let showHidden = opts.showHidden;
  let touchedOnly = opts.touchedOnly;
  let searchMode = false;
  let searchQuery = '';
  let cursor = 0;
  let scrollOffset = 0;
  let statusMsg = '';
  let statusTimer: NodeJS.Timeout | undefined;
  let diffView: { result: FileDiffResult; scroll: number } | null = null;

  const fetchSnap = (): FiletreeSnapshot => {
    const snap = buildFiletreeSnapshot({
      sessionId: opts.sessionId,
      workspaceRoot: opts.workspaceRoot,
      showHidden,
    });
    autoExpandTouched(snap.tree, expanded, collapsed);
    return snap;
  };

  let snap = fetchSnap();
  if (opts.json) {
    process.stdout.write(JSON.stringify(snap, null, 2) + '\n');
    return;
  }

  if (opts.once || !process.stdout.isTTY || !process.stdin.isTTY) {
    const rows = flattenRows(snap, expanded, searchQuery, touchedOnly);
    const cols = process.stdout.columns || 88;
    const termRows = Math.min(Math.max(rows.length + 7, 14), 40);
    process.stdout.write(
      formatStaticFrame(snap, rows, -1, 0, cols, termRows, false, '', touchedOnly, '', null) + '\n',
    );
    return;
  }

  const flashStatus = (msg: string) => {
    statusMsg = `${ANSI.cyan}${msg}${ANSI.reset}`;
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      statusMsg = '';
      render();
    }, 2000);
  };

  const render = () => {
    const cols = Math.max(40, process.stdout.columns || 80);
    const termRows = Math.max(12, process.stdout.rows || 28);
    const rows = flattenRows(snap, expanded, searchQuery, touchedOnly);
    if (cursor >= rows.length) cursor = Math.max(0, rows.length - 1);
    const bodyHeight = Math.max(3, termRows - 6);
    if (cursor < scrollOffset) scrollOffset = cursor;
    if (cursor >= scrollOffset + bodyHeight) scrollOffset = cursor - bodyHeight + 1;

    const frame = formatStaticFrame(
      snap,
      rows,
      cursor,
      scrollOffset,
      cols,
      termRows,
      searchMode,
      searchQuery,
      touchedOnly,
      statusMsg,
      diffView,
    );
    process.stdout.write(ANSI.clearHome + frame);
  };

  const cleanupAndExit = () => {
    clearInterval(pollInterval);
    if (statusTimer) clearTimeout(statusTimer);
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdout.write(ANSI.altExit);
    process.exit(0);
  };

  process.stdout.write(ANSI.altEnter);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');

  const pollInterval = setInterval(() => {
    snap = fetchSnap();
    render();
  }, 1500);

  process.stdout.on('resize', render);
  process.on('SIGINT', cleanupAndExit);
  process.on('SIGTERM', cleanupAndExit);

  process.stdin.on('data', (key: string) => {
    if (key === '\x03') cleanupAndExit(); // Ctrl+C

    if (searchMode) {
      if (key === '\r' || key === '\n') {
        searchMode = false;
      } else if (key === '\x1b') {
        searchMode = false;
        searchQuery = '';
      } else if (key === '\x7f' || key === '\b') {
        searchQuery = searchQuery.slice(0, -1);
      } else if (key.length === 1 && key >= ' ') {
        searchQuery += key;
        cursor = 0;
        scrollOffset = 0;
      }
      render();
      return;
    }

    if (diffView) {
      const totalLines = (diffView.result.diffText || diffView.result.previewText || '').split('\n').length;
      if (key === 'q') cleanupAndExit();
      else if (key === '\x1b' || key === 'd' || key === '\r') diffView = null;
      else if (key === 'j' || key === '\x1b[B') diffView.scroll = Math.min(Math.max(0, totalLines - 5), diffView.scroll + 1);
      else if (key === 'k' || key === '\x1b[A') diffView.scroll = Math.max(0, diffView.scroll - 1);
      else if (key === '\x1b[6~') diffView.scroll = Math.min(Math.max(0, totalLines - 5), diffView.scroll + 12);
      else if (key === '\x1b[5~') diffView.scroll = Math.max(0, diffView.scroll - 12);
      render();
      return;
    }

    const rows = flattenRows(snap, expanded, searchQuery, touchedOnly);
    const current = rows[cursor]?.node;

    if (key === 'q') cleanupAndExit();
    else if (key === 'j' || key === '\x1b[B') cursor = Math.min(Math.max(0, rows.length - 1), cursor + 1);
    else if (key === 'k' || key === '\x1b[A') cursor = Math.max(0, cursor - 1);
    else if (key === '/') {
      searchMode = true;
    } else if (key === '\x1b') {
      searchQuery = '';
    } else if (key === 't') {
      touchedOnly = !touchedOnly;
      cursor = 0;
      scrollOffset = 0;
      flashStatus(touchedOnly ? 'Filter: Touched files only' : 'Filter: All workspace files');
    } else if (key === '.') {
      showHidden = !showHidden;
      snap = fetchSnap();
      flashStatus(showHidden ? 'Showing hidden files' : 'Hiding dotfiles');
    } else if (key === 'r') {
      snap = fetchSnap();
      flashStatus('Refreshed');
    } else if (key === 'c' && current) {
      const ok = copyToClipboard(current.relPath);
      flashStatus(ok ? `Copied: ${current.relPath}` : `Path: ${current.relPath}`);
    } else if (key === 'd' && current) {
      diffView = { result: getFileDiff(snap.browseRoot, current.relPath), scroll: 0 };
    } else if (key === '\r' || key === '\n' || key === 'l' || key === '\x1b[C') {
      if (current?.type === 'dir') {
        if (expanded.has(current.relPath)) {
          expanded.delete(current.relPath);
          collapsed.add(current.relPath);
        } else {
          expanded.add(current.relPath);
          collapsed.delete(current.relPath);
        }
      } else if (current) {
        diffView = { result: getFileDiff(snap.browseRoot, current.relPath), scroll: 0 };
      }
    } else if ((key === 'h' || key === '\x1b[D') && current?.type === 'dir') {
      expanded.delete(current.relPath);
      collapsed.add(current.relPath);
    }

    render();
  });

  render();
}

main();
