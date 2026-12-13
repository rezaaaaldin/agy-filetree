import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectGit, normalizePosix, pathKey } from './git.js';
import { readLiveHookState } from './state.js';
import type {
  FiletreeSnapshot,
  HookConvStatus,
  MonitorQuery,
  RightNowState,
  SessionSummary,
  TouchBadge,
  TouchedFileEntry,
  TouchStatus,
  TreeNode,
} from './types.js';

export interface BrainRoot {
  surface: string;
  dir: string;
}

const MAX_SCANNED_SESSIONS = 60;
const MAX_TREE_FILES = 2500;
const MAX_CACHE_ENTRIES = 120;
const MID_LOOP_TYPES = new Set(['USER_INPUT', 'GENERIC', 'TOOL_RESULT', 'SYSTEM_MESSAGE']);
const MAIN_ACTIVE_WINDOW_MS = 300_000;
const SUBAGENT_ACTIVE_WINDOW_MS = 180_000;
const SEARCH_ACTIVE_WINDOW_MS = 6_000;
const FOCUS_MAX_AGE_MS = 90_000;
const FOCUS_BATCH_GAP_MS = 2_500;
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.venv',
  'venv',
  '.turbo',
]);

const STATUS_PRIORITY: Record<TouchStatus, number> = {
  editing: 6,
  reading: 5,
  edited: 4,
  committed: 3,
  opened: 2,
  uncommitted: 1,
  none: 0,
};

export function getDefaultBrainDirs(): BrainRoot[] {
  const gemini = path.join(os.homedir(), '.gemini');
  return [
    { surface: 'antigravity', dir: path.join(gemini, 'antigravity', 'brain') },
    { surface: 'cli', dir: path.join(gemini, 'antigravity-cli', 'brain') },
    { surface: 'ide', dir: path.join(gemini, 'antigravity-ide', 'brain') },
  ];
}

interface RawToolCall {
  name?: string;
  args?: Record<string, unknown>;
}

interface RawLine {
  type?: string;
  source?: string;
  created_at?: string;
  content?: string;
  tool_calls?: RawToolCall[];
}

interface FileTouchRecord {
  absPath: string;
  readCount: number;
  editCount: number;
  firstEditMs: number;
  lastTouchedAt: string;
  lastTouchedMs: number;
  inFlightKind?: 'read' | 'edit';
  agentRole: string;
}

interface SearchDirRecord {
  absPath: string;
  lastTouchedMs: number;
  inFlight?: boolean;
}

interface ParsedTranscript {
  id: string;
  surface: string;
  mtimeMs: number;
  size: number;
  title: string;
  isSubagent: boolean;
  parentId: string | null;
  lastActive: string;
  lastEntryType: string;
  lastPlannerHadTools: boolean;
  sentReplyToParent: boolean;
  pendingToolCalls: number;
  activeTool?: { name: string; kind: 'read' | 'edit' | 'search' | 'command'; detail: string; filePath?: string };
  touches: FileTouchRecord[];
  searchDirs: SearchDirRecord[];
  spawnedIds: Array<{ childId: string; role: string }>;
  lastGitCommitMs: number;
}

const transcriptCache = new Map<string, ParsedTranscript>();

export function clearMonitorCache(): void {
  transcriptCache.clear();
}

function unquoteArg(val: unknown): string {
  if (typeof val !== 'string') return val == null ? '' : String(val);
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function cleanText(text: string, maxLen = 72): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen - 3)}...` : oneLine;
}

function extractUserTitle(raw: string, fallbackId: string): string {
  const m = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const body = (m?.[1] ?? raw)
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .trim();
  return body ? cleanText(body, 64) : `Session ${fallbackId.slice(0, 8)}`;
}

function classifyFileTool(name: string): 'read' | 'edit' | 'search' | 'command' | null {
  const n = name.toLowerCase();
  if (
    n === 'read_file' ||
    n === 'view_file' ||
    n === 'view_file_outline' ||
    n === 'view_code_item'
  ) {
    return 'read';
  }
  if (
    n === 'edit_file' ||
    n === 'write_file' ||
    n === 'write_to_file' ||
    n === 'replace_file_content' ||
    n === 'multi_replace_file_content'
  ) {
    return 'edit';
  }
  if (n === 'list_dir' || n === 'grep_search' || n === 'find_by_name') {
    return 'search';
  }
  if (n === 'run_command') return 'command';
  return null;
}

function extractFilePathArg(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  const raw =
    unquoteArg(args.Path) ||
    unquoteArg(args.TargetFile) ||
    unquoteArg(args.AbsolutePath) ||
    unquoteArg(args.FilePath) ||
    unquoteArg(args.DirectoryPath) ||
    unquoteArg(args.SearchPath) ||
    unquoteArg(args.SearchDirectory) ||
    unquoteArg(args.path) ||
    unquoteArg(args.file_path);
  if (!raw) return undefined;
  return normalizePosix(raw);
}

function isLikelyFilePath(p: string): boolean {
  if (!p) return false;
  if (/^[a-zA-Z]:\//.test(p) || p.startsWith('/')) return true;
  return false;
}

function parseTranscriptFile(filePath: string, convId: string, surface: string): ParsedTranscript | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(filePath);
  } catch {
    return null;
  }

  const cached = transcriptCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached;
  }

  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }

  let title = '';
  let isSubagent = false;
  let parentId: string | null = null;
  let lastActive = new Date(st.mtimeMs).toISOString();
  let lastEntryType = '';
  let lastPlannerHadTools = false;
  let sentReplyToParent = false;
  let pendingToolCalls = 0;
  let lastGitCommitMs = 0;
  let pendingToolList: Array<{ name: string; kind: 'read' | 'edit' | 'search' | 'command'; detail: string; filePath?: string }> = [];
  const touchMap = new Map<string, FileTouchRecord>();
  const searchDirMap = new Map<string, SearchDirRecord>();
  const spawnedIds: Array<{ childId: string; role: string }> = [];
  const pendingSpawnRoles: string[] = [];

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry: RawLine;
    try {
      entry = JSON.parse(line) as RawLine;
    } catch {
      continue;
    }

    const ts = entry.created_at || lastActive;
    const tsMs = Date.parse(ts) || st.mtimeMs;
    lastActive = ts;
    lastEntryType = entry.type ?? lastEntryType;

    if (entry.type === 'USER_INPUT' && entry.content) {
      if (!title) {
        const subMatch = entry.content.match(/<SUBAGENT_PROMPT|parent\s+conversation\s+([0-9a-f-]{36})/i);
        if (subMatch || entry.source === 'SUBAGENT') {
          isSubagent = true;
          const pid = entry.content.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
          if (pid) parentId = pid[1];
        }
        title = extractUserTitle(entry.content, convId);
      }
      pendingToolCalls = 0;
      pendingToolList = [];
    } else if (entry.type === 'PLANNER_RESPONSE') {
      const calls = entry.tool_calls ?? [];
      lastPlannerHadTools = calls.length > 0;
      pendingToolCalls = calls.length;
      pendingToolList = [];

      for (const tc of calls) {
        const name = tc.name ?? '';
        if (name === 'invoke_subagent') {
          pendingSpawnRoles.push(unquoteArg(tc.args?.Role) || unquoteArg(tc.args?.TypeName) || 'Subagent');
          continue;
        }
        if (name === 'send_message' && isSubagent) {
          sentReplyToParent = true;
        }
        const kind = classifyFileTool(name);
        if (!kind) continue;

        if (kind === 'command') {
          const cmd = unquoteArg(tc.args?.CommandLine);
          const summary = unquoteArg(tc.args?.toolSummary) || cleanText(cmd, 44);
          pendingToolList.push({ name, kind: 'command', detail: summary || 'command' });
          if (/\bgit\s+commit\b/i.test(cmd)) {
            lastGitCommitMs = tsMs;
          }
          continue;
        }

        const fp = extractFilePathArg(tc.args);
        if (!fp || !isLikelyFilePath(fp)) continue;

        if (kind === 'search') {
          const detail = path.posix.basename(fp) || fp;
          pendingToolList.push({ name, kind: 'search', detail, filePath: fp });
          const skey = pathKey(fp);
          searchDirMap.set(skey, { absPath: fp, lastTouchedMs: tsMs });
          continue;
        }

        pendingToolList.push({ name, kind, detail: path.posix.basename(fp), filePath: fp });
        const key = pathKey(fp);
        const rec = touchMap.get(key) ?? {
          absPath: fp,
          readCount: 0,
          editCount: 0,
          firstEditMs: 0,
          lastTouchedAt: ts,
          lastTouchedMs: tsMs,
          agentRole: 'Main Agent',
        };
        if (kind === 'read') rec.readCount++;
        else {
          rec.editCount++;
          if (!rec.firstEditMs) rec.firstEditMs = tsMs;
        }
        rec.lastTouchedAt = ts;
        rec.lastTouchedMs = tsMs;
        touchMap.set(key, rec);
      }
    } else if (entry.type === 'GENERIC' || entry.type === 'TOOL_RESULT') {
      if (pendingToolCalls > 0) pendingToolCalls--;
      if (pendingToolCalls === 0) pendingToolList = [];

      if (entry.content && /Created the following subagent/i.test(entry.content)) {
        const idMatch = entry.content.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
        const role = pendingSpawnRoles.shift() || 'Subagent';
        if (idMatch) spawnedIds.push({ childId: idMatch[1], role });
      }
    }
  }

  // Only treat pending tools as live in-flight if the transcript was touched recently (< 45s)
  const isFresh = Date.now() - st.mtimeMs < 45_000;
  let activeTool: ParsedTranscript['activeTool'];
  if (isFresh && pendingToolCalls > 0 && pendingToolList.length > 0) {
    activeTool = pendingToolList[pendingToolList.length - 1];
    for (const pt of pendingToolList) {
      if (pt.filePath && (pt.kind === 'read' || pt.kind === 'edit')) {
        const rec = touchMap.get(pathKey(pt.filePath));
        if (rec) rec.inFlightKind = pt.kind;
      } else if (pt.filePath && pt.kind === 'search') {
        const srec = searchDirMap.get(pathKey(pt.filePath));
        if (srec) srec.inFlight = true;
      }
    }
  }

  const parsed: ParsedTranscript = {
    id: convId,
    surface,
    mtimeMs: st.mtimeMs,
    size: st.size,
    title: title || `Session ${convId.slice(0, 8)}`,
    isSubagent,
    parentId,
    lastActive,
    lastEntryType,
    lastPlannerHadTools,
    sentReplyToParent,
    pendingToolCalls: isFresh ? pendingToolCalls : 0,
    activeTool,
    touches: Array.from(touchMap.values()),
    searchDirs: Array.from(searchDirMap.values()),
    spawnedIds,
    lastGitCommitMs,
  };

  if (transcriptCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = transcriptCache.keys().next().value;
    if (firstKey) transcriptCache.delete(firstKey);
  }
  transcriptCache.set(filePath, parsed);
  return parsed;
}

function scanTranscripts(brainDirs: BrainRoot[]): ParsedTranscript[] {
  const candidates: Array<{ filePath: string; convId: string; surface: string; mtimeMs: number }> = [];

  for (const root of brainDirs) {
    if (!fs.existsSync(root.dir)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const tPath = path.join(root.dir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const st = fs.statSync(tPath);
        candidates.push({ filePath: tPath, convId: ent.name, surface: root.surface, mtimeMs: st.mtimeMs });
      } catch {
        // Session has no transcript file
      }
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const parsed: ParsedTranscript[] = [];
  for (const c of candidates.slice(0, MAX_SCANNED_SESSIONS)) {
    const p = parseTranscriptFile(c.filePath, c.convId, c.surface);
    if (p) parsed.push(p);
  }
  return parsed;
}

function inferWorkspaceFromTouches(touches: FileTouchRecord[]): string | null {
  const counts = new Map<string, number>();
  for (const t of touches) {
    const p = t.absPath;
    if (p.includes('/.gemini/') || p.includes('/AppData/') || p.includes('/tmp/')) continue;
    let dir = path.dirname(p);
    // Walk up looking for .git or package.json
    let foundRoot: string | null = null;
    for (let i = 0; i < 8; i++) {
      if (fs.existsSync(path.join(dir, '.git')) || fs.existsSync(path.join(dir, 'package.json'))) {
        foundRoot = normalizePosix(dir);
        break;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    const candidate = foundRoot ?? normalizePosix(path.dirname(p));
    if (fs.existsSync(candidate)) {
      counts.set(candidate, (counts.get(candidate) ?? 0) + 1);
    }
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [dir, c] of counts) {
    if (c > bestCount) {
      best = dir;
      bestCount = c;
    }
  }
  return best;
}

function isInsideRoot(absPath: string, root: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(absPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function toRelPosix(absPath: string, root: string): string {
  return normalizePosix(path.relative(path.resolve(root), path.resolve(absPath)));
}

function maxStatus(a: TouchStatus, b: TouchStatus): TouchStatus {
  return STATUS_PRIORITY[b] > STATUS_PRIORITY[a] ? b : a;
}

function scanWorkspaceTree(
  rootDir: string,
  workspaceRoot: string,
  showHidden: boolean,
  touchedByKey: Map<string, TouchedFileEntry>,
  gitRepoRoot: string | null,
  gitFiles: Map<string, { code: string; added: number; deleted: number }>,
): { nodes: TreeNode[]; totalFiles: number; truncated: boolean } {
  let totalFiles = 0;
  let truncated = false;

  function walk(dir: string, depth: number): TreeNode[] {
    if (depth > 10 || truncated) return [];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }

    const dirs: TreeNode[] = [];
    const files: TreeNode[] = [];

    for (const ent of entries) {
      if (totalFiles >= MAX_TREE_FILES) {
        truncated = true;
        break;
      }
      const name = ent.name;
      const isHidden = name.startsWith('.');
      if (ent.isDirectory() && IGNORED_DIRS.has(name)) continue;
      if (!showHidden && isHidden) continue;

      const abs = path.join(dir, name);
      const normAbs = normalizePosix(abs);
      const rel = toRelPosix(abs, rootDir);

      let st: fs.Stats;
      try {
        st = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;

      if (ent.isDirectory()) {
        const children = walk(abs, depth + 1);
        let dirStatus: TouchStatus = 'none';
        let added = 0;
        let deleted = 0;
        let modifiedCount = 0;
        for (const ch of children) {
          dirStatus = maxStatus(dirStatus, ch.status);
          added += ch.added;
          deleted += ch.deleted;
          modifiedCount += ch.type === 'dir' ? ch.modifiedCount : ch.gitCode ? 1 : 0;
        }
        dirs.push({
          name,
          relPath: rel,
          absPath: normAbs,
          type: 'dir',
          isHidden,
          sizeBytes: 0,
          mtimeIso: new Date(st.mtimeMs).toISOString(),
          status: dirStatus,
          added,
          deleted,
          modifiedCount,
          gitCode: modifiedCount > 0 ? 'M' : '',
          children,
        });
      } else if (ent.isFile()) {
        totalFiles++;
        const wsRel = isInsideRoot(abs, workspaceRoot) ? toRelPosix(abs, workspaceRoot) : rel;
        const touched = touchedByKey.get(pathKey(normAbs)) ?? touchedByKey.get(pathKey(wsRel));
        const gitRel = gitRepoRoot && isInsideRoot(abs, gitRepoRoot) ? toRelPosix(abs, gitRepoRoot) : '';
        const gitInfo = gitRel ? gitFiles.get(pathKey(gitRel)) : undefined;

        let status: TouchStatus = touched?.status ?? 'none';
        if (status === 'none' && gitInfo) {
          status = 'uncommitted';
        }

        files.push({
          name,
          relPath: rel,
          absPath: normAbs,
          type: 'file',
          isHidden,
          sizeBytes: st.size,
          mtimeIso: new Date(st.mtimeMs).toISOString(),
          status,
          added: touched?.added ?? gitInfo?.added ?? 0,
          deleted: touched?.deleted ?? gitInfo?.deleted ?? 0,
          modifiedCount: gitInfo ? 1 : 0,
          gitCode: gitInfo?.code ?? '',
        });
      }
    }

    dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    files.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    return [...dirs, ...files];
  }

  return {
    nodes: walk(rootDir, 0),
    totalFiles,
    truncated,
  };
}

function isTranscriptRunning(
  t: ParsedTranscript,
  hookStatus?: HookConvStatus,
  hasRunningChild = false,
): boolean {
  if (hasRunningChild) return true;

  const now = Date.now();
  const ageMs = now - t.mtimeMs;
  const hookMs = hookStatus ? Date.parse(hookStatus.updatedAt) || 0 : 0;

  if (hookStatus?.state === 'stopped' && hookMs >= t.mtimeMs - 2000) {
    return false;
  }
  if (hookStatus?.state === 'running' && now - hookMs < MAIN_ACTIVE_WINDOW_MS) {
    return true;
  }

  if (t.isSubagent) {
    if (t.sentReplyToParent) return false;
    if (t.lastEntryType === 'PLANNER_RESPONSE' && !t.lastPlannerHadTools) return false;
    return ageMs < SUBAGENT_ACTIVE_WINDOW_MS;
  }

  if (t.lastEntryType === 'PLANNER_RESPONSE' && !t.lastPlannerHadTools) {
    return false;
  }

  const midLoop =
    t.pendingToolCalls > 0 ||
    t.lastPlannerHadTools ||
    MID_LOOP_TYPES.has(t.lastEntryType);

  return midLoop && ageMs < MAIN_ACTIVE_WINDOW_MS;
}

function buildRightNow(
  activeTool: ParsedTranscript['activeTool'],
  agentRunning: boolean,
  touched: TouchedFileEntry[],
  workspaceRoot: string,
  gitCommitHash?: string,
): RightNowState {
  if (activeTool) {
    if (activeTool.kind === 'read') {
      const rel = activeTool.filePath && isInsideRoot(activeTool.filePath, workspaceRoot)
        ? toRelPosix(activeTool.filePath, workspaceRoot)
        : undefined;
      return {
        mode: 'reading',
        headline: `Agent is reading ${activeTool.detail}`,
        detail: rel ?? `${touched.length} files touched in this session`,
        activeFileRelPath: rel,
      };
    }
    if (activeTool.kind === 'edit') {
      const rel = activeTool.filePath && isInsideRoot(activeTool.filePath, workspaceRoot)
        ? toRelPosix(activeTool.filePath, workspaceRoot)
        : undefined;
      return {
        mode: 'editing',
        headline: `Agent is editing ${activeTool.detail}`,
        detail: rel ?? `${touched.length} files touched in this session`,
        activeFileRelPath: rel,
      };
    }
    if (activeTool.kind === 'search') {
      const rel = activeTool.filePath && isInsideRoot(activeTool.filePath, workspaceRoot)
        ? toRelPosix(activeTool.filePath, workspaceRoot)
        : undefined;
      return {
        mode: 'searching',
        headline: `Agent is searching ${activeTool.detail || 'workspace'}`,
        detail: rel && rel !== '.' ? rel : `${touched.length} files touched in this session`,
      };
    }
    return {
      mode: 'command',
      headline: `Agent is running ${activeTool.detail}`,
      detail: `${touched.length} files touched in this session`,
    };
  }

  const latest = touched[0];
  if (agentRunning) {
    return {
      mode: 'thinking',
      headline: 'Agent is thinking…',
      detail: latest
        ? `Last touched: ${latest.relPath}`
        : 'Analyzing workspace…',
      activeFileRelPath: latest?.relPath,
    };
  }

  if (touched.length === 0) {
    return {
      mode: 'idle',
      headline: 'Nothing touched yet',
      detail: 'Files will light up live as the agent reads or edits them',
    };
  }

  const committed = touched.filter((t) => t.status === 'committed');
  const edited = touched.filter((t) => t.status === 'edited' || t.status === 'editing');

  if (latest?.status === 'committed' && committed.length > 0) {
    const hash = latest.committedHash ?? gitCommitHash ?? '';
    return {
      mode: 'done',
      headline: `Agent committed ${committed.length} ${committed.length === 1 ? 'file' : 'files'}${hash ? ` (${hash})` : ''}`,
      detail: `${touched.length} total files touched in session`,
      commitHash: hash || undefined,
    };
  }

  if (edited.length > 0) {
    const add = edited.reduce((s, f) => s + f.added, 0);
    const del = edited.reduce((s, f) => s + f.deleted, 0);
    const diffStr = add || del ? ` +${add} -${del}` : '';
    return {
      mode: 'done',
      headline: `Agent edited ${edited.length} ${edited.length === 1 ? 'file' : 'files'}${diffStr}`,
      detail: `${touched.length} total files touched in session`,
    };
  }

  return {
    mode: 'done',
    headline: `Agent read ${touched.length} ${touched.length === 1 ? 'file' : 'files'}`,
    detail: `Latest: ${latest.relPath}`,
  };
}

export function buildFiletreeSnapshot(
  query: MonitorQuery = {},
  brainDirs: BrainRoot[] = getDefaultBrainDirs(),
): FiletreeSnapshot {
  const hookState = readLiveHookState(query.dataDir);
  const allTranscripts = scanTranscripts(brainDirs);
  const byId = new Map(allTranscripts.map((t) => [t.id, t]));

  // Separate top-level sessions from subagents
  const childIdSet = new Set<string>();
  for (const t of allTranscripts) {
    for (const sp of t.spawnedIds) childIdSet.add(sp.childId);
    if (t.isSubagent) childIdSet.add(t.id);
  }
  const rootSessions = allTranscripts.filter((t) => !childIdSet.has(t.id));

  // Select active session: explicit query > hook conversationId > newest root session
  let selected: ParsedTranscript | undefined;
  if (query.sessionId) {
    selected = byId.get(query.sessionId);
  } else if (hookState?.conversationId && byId.has(hookState.conversationId)) {
    const hookConv = byId.get(hookState.conversationId)!;
    // If hook fired inside a subagent, roll up to its parent root when available
    selected = hookConv.parentId && byId.has(hookConv.parentId) ? byId.get(hookConv.parentId) : hookConv;
  } else {
    selected = rootSessions[0] ?? allTranscripts[0];
  }

  // Merge touches & searchDirs from selected root + any spawned subagents
  const mergedTouches = new Map<string, FileTouchRecord>();
  const mergedSearchDirs: SearchDirRecord[] = [];
  let activeTool = selected?.activeTool;
  let lastGitCommitMs = selected?.lastGitCommitMs ?? 0;
  const convStatusMap = hookState?.convStatus ?? {};
  let agentRunning = false;

  if (selected) {
    const addTouch = (rec: FileTouchRecord, role: string) => {
      const key = pathKey(rec.absPath);
      const prev = mergedTouches.get(key);
      if (!prev) {
        mergedTouches.set(key, { ...rec, agentRole: role });
        return;
      }
      prev.readCount += rec.readCount;
      prev.editCount += rec.editCount;
      if (rec.firstEditMs && (!prev.firstEditMs || rec.firstEditMs < prev.firstEditMs)) {
        prev.firstEditMs = rec.firstEditMs;
      }
      if (rec.lastTouchedMs >= prev.lastTouchedMs) {
        prev.lastTouchedMs = rec.lastTouchedMs;
        prev.lastTouchedAt = rec.lastTouchedAt;
        prev.agentRole = role;
      }
      if (rec.inFlightKind === 'edit' || (!prev.inFlightKind && rec.inFlightKind)) {
        prev.inFlightKind = rec.inFlightKind;
      }
    };

    for (const r of selected.touches) addTouch(r, 'Main Agent');
    mergedSearchDirs.push(...selected.searchDirs);

    let anyChildRunning = false;
    const relatedIds = new Set<string>([selected.id]);
    for (const sp of selected.spawnedIds) {
      relatedIds.add(sp.childId);
      const child = byId.get(sp.childId);
      if (!child) continue;
      if (isTranscriptRunning(child, convStatusMap[child.id])) anyChildRunning = true;
      if (!activeTool && child.activeTool) activeTool = child.activeTool;
      if (child.lastGitCommitMs > lastGitCommitMs) lastGitCommitMs = child.lastGitCommitMs;
      for (const r of child.touches) addTouch(r, sp.role);
      mergedSearchDirs.push(...child.searchDirs);
    }

    agentRunning = isTranscriptRunning(selected, convStatusMap[selected.id], anyChildRunning);

    // Include fresh PostToolUse search folder hint so search highlights immediately before transcript flush
    const lt = hookState?.lastTool;
    if (
      lt &&
      lt.kind === 'search' &&
      lt.filePath &&
      hookState?.conversationId &&
      relatedIds.has(hookState.conversationId) &&
      Date.now() - Date.parse(lt.timestamp) < SEARCH_ACTIVE_WINDOW_MS
    ) {
      mergedSearchDirs.push({
        absPath: normalizePosix(lt.filePath),
        lastTouchedMs: Date.parse(lt.timestamp) || Date.now(),
      });
    }
  }

  // Resolve workspaceRoot cleanly
  const touchList = Array.from(mergedTouches.values());
  let workspaceRoot = query.workspaceRoot && fs.existsSync(query.workspaceRoot)
    ? normalizePosix(path.resolve(query.workspaceRoot))
    : null;

  if (!workspaceRoot && hookState?.workspacePaths?.[0] && fs.existsSync(hookState.workspacePaths[0])) {
    workspaceRoot = normalizePosix(path.resolve(hookState.workspacePaths[0]));
  }
  if (!workspaceRoot && hookState?.cwd && fs.existsSync(hookState.cwd)) {
    workspaceRoot = normalizePosix(path.resolve(hookState.cwd));
  }
  if (!workspaceRoot) {
    workspaceRoot = inferWorkspaceFromTouches(touchList);
  }
  if (!workspaceRoot) {
    workspaceRoot = normalizePosix(process.cwd());
  }

  const browseRoot = query.browseRoot && fs.existsSync(query.browseRoot)
    ? normalizePosix(path.resolve(query.browseRoot))
    : workspaceRoot;

  const git = inspectGit(workspaceRoot);

  // Build TOUCHED entries scoped to workspaceRoot (or keep external files clearly labeled)
  const touched: TouchedFileEntry[] = [];
  const touchedByKey = new Map<string, TouchedFileEntry>();

  for (const rec of touchList) {
    const inside = isInsideRoot(rec.absPath, workspaceRoot);
    if (!inside) continue;

    const relPath = toRelPosix(rec.absPath, workspaceRoot);
    if (!relPath || relPath === '.') continue;

    const absNative = path.resolve(workspaceRoot, relPath);
    let exists = false;
    let sizeBytes: number | undefined;
    let mtimeIso: string | undefined;
    try {
      const st = fs.statSync(absNative);
      exists = st.isFile();
      sizeBytes = st.size;
      mtimeIso = new Date(st.mtimeMs).toISOString();
    } catch {
      exists = false;
    }

    const gitRel = git.repoRoot && isInsideRoot(absNative, git.repoRoot)
      ? toRelPosix(absNative, git.repoRoot)
      : relPath;
    const gitInfo = git.files.get(pathKey(gitRel));
    const commitTouch = git.recentCommits.get(pathKey(gitRel));

    let status: TouchStatus;
    let badge: TouchBadge;
    let committedHash: string | undefined;

    if (rec.inFlightKind === 'edit') {
      status = 'editing';
      badge = 'Editing';
    } else if (rec.inFlightKind === 'read') {
      status = 'reading';
      badge = 'Reading';
    } else if (rec.editCount > 0) {
      const wasCommitted =
        git.summary.isRepo &&
        !gitInfo &&
        ((commitTouch && commitTouch.committedAtMs >= rec.firstEditMs - 5000) ||
          (lastGitCommitMs >= rec.firstEditMs && !!git.summary.lastCommitHash));
      if (wasCommitted) {
        status = 'committed';
        badge = 'Committed';
        committedHash = commitTouch?.hash ?? git.summary.lastCommitHash;
      } else {
        status = 'edited';
        badge = 'Edited';
      }
    } else {
      status = 'opened';
      badge = 'Opened';
    }

    const entry: TouchedFileEntry = {
      relPath,
      absPath: normalizePosix(absNative),
      name: path.posix.basename(relPath),
      dir: path.posix.dirname(relPath) === '.' ? '' : path.posix.dirname(relPath),
      status,
      badge,
      lastTouchedAt: rec.lastTouchedAt,
      readCount: rec.readCount,
      editCount: rec.editCount,
      added: gitInfo?.added ?? 0,
      deleted: gitInfo?.deleted ?? 0,
      gitCode: gitInfo?.code ?? '',
      committedHash,
      sizeBytes,
      mtimeIso,
      exists,
      agentRole: rec.agentRole,
    };

    touched.push(entry);
    touchedByKey.set(pathKey(entry.absPath), entry);
    touchedByKey.set(pathKey(entry.relPath), entry);
  }

  // Sort TOUCHED: in-flight first, then most recently touched
  touched.sort((a, b) => {
    const aLive = a.status === 'editing' || a.status === 'reading' ? 1 : 0;
    const bLive = b.status === 'editing' || b.status === 'reading' ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;
    return Date.parse(b.lastTouchedAt) - Date.parse(a.lastTouchedAt);
  });

  const treeScan = scanWorkspaceTree(
    browseRoot,
    workspaceRoot,
    query.showHidden ?? false,
    touchedByKey,
    git.repoRoot,
    git.files,
  );

  const sessions: SessionSummary[] = rootSessions.slice(0, 20).map((s) => ({
    id: s.id,
    title: s.title,
    surface: s.surface,
    lastActive: s.lastActive,
    touchedCount: s.touches.length,
  }));

  // Compute focusPaths (Option C Stage 2 calm highlight while agent is actively thinking/running)
  const nowMs = Date.now();
  const focusPaths: string[] = [];
  if (agentRunning && touched.length > 0) {
    const latestMs = Date.parse(touched[0].lastTouchedAt) || 0;
    const isFreshFocus =
      touched[0].status === 'editing' ||
      touched[0].status === 'reading' ||
      nowMs - latestMs <= FOCUS_MAX_AGE_MS;
    if (isFreshFocus) {
      for (const t of touched) {
        const tMs = Date.parse(t.lastTouchedAt) || 0;
        if (latestMs - tMs <= FOCUS_BATCH_GAP_MS || t.status === 'editing' || t.status === 'reading') {
          focusPaths.push(t.relPath);
          if (focusPaths.length >= 4) break;
        }
      }
    }
  }

  // Compute activeSearchDirs for folder exploration tools (list_dir / grep_search / find_by_name)
  const activeSearchDirSet = new Set<string>();
  for (const s of mergedSearchDirs) {
    if (!s.inFlight && nowMs - s.lastTouchedMs > SEARCH_ACTIVE_WINDOW_MS) continue;
    if (!isInsideRoot(s.absPath, browseRoot)) continue;
    let targetDir = path.resolve(s.absPath);
    try {
      if (fs.existsSync(targetDir) && !fs.statSync(targetDir).isDirectory()) {
        targetDir = path.dirname(targetDir);
      }
    } catch {
      // Keep original path
    }
    const rel = toRelPosix(targetDir, browseRoot);
    if (rel && rel !== '.' && !rel.startsWith('..')) {
      activeSearchDirSet.add(rel);
    }
  }
  const activeSearchDirs = Array.from(activeSearchDirSet);

  const rightNow = buildRightNow(activeTool, agentRunning, touched, workspaceRoot, git.summary.lastCommitHash);

  return {
    generatedAt: new Date().toISOString(),
    workspaceRoot,
    browseRoot,
    workspaceName: path.posix.basename(workspaceRoot) || workspaceRoot,
    browseName: path.posix.basename(browseRoot) || browseRoot,
    sessionId: selected?.id ?? null,
    sessionTitle: selected?.title ?? 'No active session',
    surface: selected?.surface ?? 'workspace',
    sessions,
    rightNow,
    agentRunning,
    focusPaths,
    activeSearchDirs,
    git: git.summary,
    touched,
    tree: treeScan.nodes,
    totalFiles: treeScan.totalFiles,
    truncated: treeScan.truncated,
    hookSynced: Boolean(hookState?.updatedAt),
  };
}
