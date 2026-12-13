import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { FileDiffResult, GitSummary } from './types.js';

export interface GitFileInfo {
  code: string;
  added: number;
  deleted: number;
}

export interface GitCommitTouch {
  hash: string;
  committedAtMs: number;
}

export interface GitInspection {
  summary: GitSummary;
  repoRoot: string | null;
  files: Map<string, GitFileInfo>;
  recentCommits: Map<string, GitCommitTouch>;
}

const IS_WIN = process.platform === 'win32';

export function normalizePosix(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

export function pathKey(p: string): string {
  const norm = normalizePosix(p);
  return IS_WIN ? norm.toLowerCase() : norm;
}

function runGit(cwd: string, args: string[], maxBuffer = 2 * 1024 * 1024): string | null {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 2500,
      maxBuffer,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function countFileLines(absPath: string): number {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) return 0;
    const buf = fs.readFileSync(absPath);
    // Skip binary files containing null bytes
    for (let i = 0; i < Math.min(buf.length, 4096); i++) {
      if (buf[i] === 0) return 0;
    }
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    return lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
  } catch {
    return 0;
  }
}

function parseBranchHeader(line: string): {
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
} {
  const raw = line.replace(/^##\s*/, '').trim();
  if (raw.startsWith('No commits yet on ')) {
    return { branch: raw.replace('No commits yet on ', '').trim(), ahead: 0, behind: 0 };
  }
  const [branchPart, bracketPart] = raw.split(/\s+\[/);
  const [branch, upstream] = branchPart.split('...');
  let ahead = 0;
  let behind = 0;
  if (bracketPart) {
    const a = bracketPart.match(/ahead\s+(\d+)/);
    const b = bracketPart.match(/behind\s+(\d+)/);
    if (a) ahead = Number(a[1]);
    if (b) behind = Number(b[1]);
  }
  return { branch: branch || 'HEAD', upstream, ahead, behind };
}

function parseNumstat(output: string | null, files: Map<string, GitFileInfo>): void {
  if (!output) return;
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const added = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
    const deleted = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
    const rel = normalizePosix(parts[2].replace(/^"|"$/g, ''));
    const key = pathKey(rel);
    const cur = files.get(key) ?? { code: 'M', added: 0, deleted: 0 };
    cur.added += added;
    cur.deleted += deleted;
    files.set(key, cur);
  }
}

export function inspectGit(cwd: string): GitInspection {
  const empty: GitInspection = {
    summary: {
      isRepo: false,
      branch: '',
      ahead: 0,
      behind: 0,
      totalAdded: 0,
      totalDeleted: 0,
      changedCount: 0,
      isClean: true,
    },
    repoRoot: null,
    files: new Map(),
    recentCommits: new Map(),
  };

  if (!cwd || !fs.existsSync(cwd)) return empty;
  const top = runGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!top) return empty;
  const repoRoot = normalizePosix(top.trim());

  const statusOut = runGit(repoRoot, ['status', '--porcelain=v1', '-b', '-uall']);
  const files = new Map<string, GitFileInfo>();
  let branch = 'HEAD';
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;

  if (statusOut) {
    const lines = statusOut.split(/\r?\n/);
    for (const line of lines) {
      if (!line) continue;
      if (line.startsWith('## ')) {
        const parsed = parseBranchHeader(line);
        branch = parsed.branch;
        upstream = parsed.upstream;
        ahead = parsed.ahead;
        behind = parsed.behind;
        continue;
      }
      const x = line[0] ?? ' ';
      const y = line[1] ?? ' ';
      let rel = line.slice(3).trim();
      if (rel.includes(' -> ')) {
        rel = rel.split(' -> ').pop() ?? rel;
      }
      rel = normalizePosix(rel.replace(/^"|"$/g, ''));
      if (!rel) continue;

      let code = 'M';
      if (x === '?' && y === '?') code = '?';
      else if (x === 'A' || y === 'A') code = 'A';
      else if (x === 'D' || y === 'D') code = 'D';
      else if (x === 'R') code = 'R';

      const info: GitFileInfo = { code, added: 0, deleted: 0 };
      if (code === '?') {
        info.added = countFileLines(path.join(repoRoot, rel));
      }
      files.set(pathKey(rel), info);
    }
  }

  parseNumstat(runGit(repoRoot, ['diff', '--numstat']), files);
  parseNumstat(runGit(repoRoot, ['diff', '--cached', '--numstat']), files);

  let totalAdded = 0;
  let totalDeleted = 0;
  for (const info of files.values()) {
    totalAdded += info.added;
    totalDeleted += info.deleted;
  }

  let lastCommitHash: string | undefined;
  let lastCommitSubject: string | undefined;
  let lastCommitTime: string | undefined;
  const recentCommits = new Map<string, GitCommitTouch>();

  const logMeta = runGit(repoRoot, ['log', '-1', '--format=%h%x1f%s%x1f%cI']);
  if (logMeta && logMeta.trim()) {
    const [h, s, t] = logMeta.trim().split('\x1f');
    lastCommitHash = h || undefined;
    lastCommitSubject = s || undefined;
    lastCommitTime = t || undefined;
  }

  const recentLog = runGit(repoRoot, [
    'log',
    '-n',
    '5',
    '--name-only',
    '--pretty=format:__COMMIT__%h%x1f%cI',
  ]);
  if (recentLog) {
    let curHash = '';
    let curMs = 0;
    for (const rawLine of recentLog.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('__COMMIT__')) {
        const [h, iso] = line.slice('__COMMIT__'.length).split('\x1f');
        curHash = h || '';
        curMs = iso ? Date.parse(iso) || 0 : 0;
      } else if (curHash) {
        const key = pathKey(line);
        if (!recentCommits.has(key)) {
          recentCommits.set(key, { hash: curHash, committedAtMs: curMs });
        }
      }
    }
  }

  return {
    summary: {
      isRepo: true,
      branch,
      upstream,
      ahead,
      behind,
      totalAdded,
      totalDeleted,
      changedCount: files.size,
      isClean: files.size === 0,
      lastCommitHash,
      lastCommitSubject,
      lastCommitTime,
    },
    repoRoot,
    files,
    recentCommits,
  };
}

function readSafePreview(absPath: string, maxLines = 220): string {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile()) return '';
    if (st.size > 512 * 1024) return '[File larger than 512 KB — open in Antigravity to view]';
    const buf = fs.readFileSync(absPath);
    for (let i = 0; i < Math.min(buf.length, 4096); i++) {
      if (buf[i] === 0) return '[Binary file — preview unavailable]';
    }
    const lines = buf.toString('utf8').split(/\r?\n/);
    const slice = lines.slice(0, maxLines);
    const body = slice.join('\n');
    return lines.length > maxLines ? `${body}\n... (${lines.length - maxLines} more lines)` : body;
  } catch {
    return '';
  }
}

export function getFileDiff(workspaceRoot: string, relPathInput: string): FileDiffResult {
  const cleanRel = normalizePosix(relPathInput).replace(/^\/+/, '');
  const resolvedRoot = path.resolve(workspaceRoot);
  const absPath = path.resolve(resolvedRoot, cleanRel);

  // Prevent path traversal outside workspaceRoot
  const relCheck = path.relative(resolvedRoot, absPath);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    return {
      relPath: cleanRel,
      absPath: normalizePosix(absPath),
      isDir: false,
      isUntracked: false,
      added: 0,
      deleted: 0,
      diffText: '',
      previewText: '[Access denied: path outside workspace root]',
    };
  }

  const isDir = fs.existsSync(absPath) && fs.statSync(absPath).isDirectory();
  const normAbs = normalizePosix(absPath);

  const top = runGit(resolvedRoot, ['rev-parse', '--show-toplevel']);
  const repoRoot = top ? path.resolve(top.trim()) : null;

  let diffText = '';
  let isUntracked = false;

  if (repoRoot) {
    const gitRel = normalizePosix(path.relative(repoRoot, absPath));
    const headDiff = runGit(repoRoot, ['diff', 'HEAD', '--', gitRel || '.']);
    if (headDiff && headDiff.trim()) {
      diffText = headDiff;
    } else {
      const unstaged = runGit(repoRoot, ['diff', '--', gitRel || '.']) ?? '';
      const staged = runGit(repoRoot, ['diff', '--cached', '--', gitRel || '.']) ?? '';
      diffText = [staged.trim(), unstaged.trim()].filter(Boolean).join('\n');
    }

    if (!diffText && !isDir && fs.existsSync(absPath)) {
      const status = runGit(repoRoot, ['status', '--porcelain=v1', '--', gitRel]);
      if (status && status.startsWith('??')) {
        isUntracked = true;
        const preview = readSafePreview(absPath, 300);
        if (preview && !preview.startsWith('[')) {
          const lines = preview.split('\n');
          diffText = [
            `--- /dev/null`,
            `+++ b/${cleanRel}`,
            `@@ -0,0 +1,${lines.length} @@`,
            ...lines.map((l) => `+${l}`),
          ].join('\n');
        }
      }
    }
  }

  let added = 0;
  let deleted = 0;
  if (diffText) {
    for (const line of diffText.split(/\r?\n/)) {
      if (line.startsWith('+') && !line.startsWith('+++')) added++;
      else if (line.startsWith('-') && !line.startsWith('---')) deleted++;
    }
  }

  const previewText = !diffText && !isDir ? readSafePreview(absPath) : undefined;

  return {
    relPath: cleanRel || '.',
    absPath: normAbs,
    isDir,
    isUntracked,
    added,
    deleted,
    diffText,
    previewText,
  };
}
