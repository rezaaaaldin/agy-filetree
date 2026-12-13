import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import type {
  FileDiffResult,
  FiletreeSnapshot,
  TouchedFileEntry,
  TouchStatus,
  TreeNode,
} from '../core/types.js';

const app = new App({ name: 'Live Filetree', version: '1.0.0' }, {});

const DEFAULT_TOUCHED_VISIBLE = 5;
const LIVE_FLASH_MS = 5000;

type LiveHighlightKind = 'reading' | 'editing' | 'committed';
type RowHighlight = { stage: 'live' | 'focus'; kind: LiveHighlightKind };

let snapshot: FiletreeSnapshot | null = null;
let selectedSessionId = '';
let browseRootOverride = '';
let showHidden = false;
let showSizes = false;
let showAllTouched = false;
let touchedCollapsed = false;
let searchTerm = '';
let statusFilter: '' | 'read' | 'edit' | 'commit' = '';
let canMessageChat = false;
let pollInFlight = false;
let initializedTree = false;
let activeDiffTarget: { relPath: string; absPath: string } | null = null;

const expandedDirs = new Set<string>();
const collapsedByUser = new Set<string>();
const prevTouchedSig = new Map<string, string>();
const liveFlashMap = new Map<string, { kind: LiveHighlightKind; until: number }>();
let flashClearTimer: number | undefined;

const el = {
  scrollBody: document.querySelector('.scroll-body') as HTMLElement,
  workspaceTitle: document.getElementById('workspace-title')!,
  sessionSelect: document.getElementById('session-select') as HTMLSelectElement,
  statusIcon: document.getElementById('status-icon')!,
  rightNowLabel: document.getElementById('right-now-label')!,
  rightNowHeadline: document.getElementById('right-now-headline')!,
  rightNowDetail: document.getElementById('right-now-detail')!,
  gitBar: document.getElementById('git-bar')!,
  gitBranch: document.getElementById('git-branch')!,
  gitDiff: document.getElementById('git-diff')!,
  gitStatusPill: document.getElementById('git-status-pill')!,
  filterClearWrap: document.getElementById('filter-clear-wrap')!,
  btnClearFilter: document.getElementById('btn-clear-filter')!,
  fileSearch: document.getElementById('file-search') as HTMLInputElement,
  btnRefresh: document.getElementById('btn-refresh')!,
  btnCollapse: document.getElementById('btn-collapse')!,
  btnSizes: document.getElementById('btn-sizes')!,
  btnHidden: document.getElementById('btn-hidden')!,
  btnUp: document.getElementById('btn-up')!,
  btnBack: document.getElementById('btn-back')!,
  btnToggleTouched: document.getElementById('btn-toggle-touched')!,
  touchedChevron: document.getElementById('touched-chevron')!,
  touchedBody: document.getElementById('touched-body')!,
  touchedCount: document.getElementById('touched-count')!,
  touchedList: document.getElementById('touched-list')!,
  touchedMoreWrap: document.getElementById('touched-more-wrap')!,
  btnTouchedMore: document.getElementById('btn-touched-more')!,
  touchedEmpty: document.getElementById('touched-empty')!,
  treeMeta: document.getElementById('tree-meta')!,
  fileTree: document.getElementById('file-tree')!,
  treeEmpty: document.getElementById('tree-empty')!,
  treeTruncated: document.getElementById('tree-truncated')!,
  toast: document.getElementById('toast')!,
  diffDialog: document.getElementById('diff-dialog') as HTMLDialogElement,
  diffTitle: document.getElementById('diff-title')!,
  diffStats: document.getElementById('diff-stats')!,
  diffBody: document.getElementById('diff-body')!,
  diffOpenBtn: document.getElementById('diff-open-btn')!,
  diffSendBtn: document.getElementById('diff-send-btn')!,
};

const SVG_NS = 'http://www.w3.org/2000/svg';

function makeSvg(paths: string[], className?: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  if (className) svg.setAttribute('class', className);
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    p.setAttribute('stroke', 'currentColor');
    p.setAttribute('stroke-width', '1.4');
    p.setAttribute('stroke-linecap', 'round');
    p.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(p);
  }
  return svg;
}

function makeFolderSvg(): SVGSVGElement {
  return makeSvg(
    ['M2 4.5C2 3.7 2.7 3 3.5 3h3l1.3 1.5h4.7c.8 0 1.5.7 1.5 1.5v5.5c0 .8-.7 1.5-1.5 1.5h-9C2.7 13 2 12.3 2 11.5v-7z'],
    'folder-icon',
  );
}

function setStatusIcon(mode: FiletreeSnapshot['rightNow']['mode']): void {
  el.statusIcon.replaceChildren();
  el.statusIcon.className = `status-icon is-${mode}`;
  if (mode === 'editing') {
    el.statusIcon.appendChild(
      makeSvg(['M11.2 2.8l2 2L6 12H4v-2l7.2-7.2z']),
    );
  } else if (mode === 'reading') {
    el.statusIcon.appendChild(
      makeSvg(['M2 8s2.4-4 6-4 6 4 6 4-2.4 4-6 4-6-4-6-4z', 'M8 9.6a1.6 1.6 0 100-3.2 1.6 1.6 0 000 3.2z']),
    );
  } else if (mode === 'searching') {
    el.statusIcon.appendChild(
      makeSvg(['M7.2 11.4a4.2 4.2 0 100-8.4 4.2 4.2 0 000 8.4z', 'M10.4 10.4L13.5 13.5']),
    );
  } else if (mode === 'command') {
    el.statusIcon.appendChild(
      makeSvg(['M3.5 5l3 3-3 3', 'M8.5 11h4']),
    );
  } else if (mode === 'thinking') {
    el.statusIcon.appendChild(
      makeSvg(['M8 2.5v2.2', 'M8 11.3v2.2', 'M2.5 8h2.2', 'M11.3 8h2.2', 'M4.2 4.2l1.6 1.6', 'M10.2 10.2l1.6 1.6']),
    );
  } else if (mode === 'done') {
    el.statusIcon.appendChild(makeSvg(['M3.5 8.5L6.5 11.5L12.5 5']));
  } else {
    el.statusIcon.appendChild(makeSvg(['M8 3v10', 'M3 8h10', 'M4.5 4.5l7 7', 'M11.5 4.5l-7 7']));
  }
}

function fileExtLabel(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower === 'dockerfile') return 'DKR';
  if (lower === 'license' || lower === 'makefile') return 'TXT';
  const dot = filename.lastIndexOf('.');
  if (dot <= 0 || dot === filename.length - 1) return 'FILE';
  const ext = filename.slice(dot + 1).toUpperCase();
  return ext.length > 4 ? ext.slice(0, 4) : ext;
}

function badgeLabelForStatus(status: TouchStatus): string | null {
  switch (status) {
    case 'reading':
      return 'Reading';
    case 'opened':
      return 'Opened';
    case 'editing':
      return 'Editing';
    case 'edited':
      return 'Edited';
    case 'committed':
      return 'Committed';
    default:
      return null;
  }
}

let toastTimer: number | undefined;
function showToast(msg: string): void {
  el.toast.textContent = msg;
  el.toast.hidden = false;
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.toast.hidden = true;
  }, 2400);
}

function formatSize(bytes?: number): string {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatShortDate(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

function toFileUri(absPosixPath: string): string {
  const norm = absPosixPath.replace(/\\/g, '/');
  const encoded = norm
    .split('/')
    .map((seg, i) => (i === 0 && /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  return encoded.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

function matchesStatusFilter(status: TouchStatus): boolean {
  if (!statusFilter) return true;
  if (statusFilter === 'read') return status === 'reading' || status === 'opened';
  if (statusFilter === 'edit') return status === 'editing' || status === 'edited' || status === 'uncommitted';
  if (statusFilter === 'commit') return status === 'committed';
  return true;
}

function autoExpandTouchedDirs(nodes: TreeNode[]): void {
  // Only expand directories on first paint if few touched dirs, keeping initial view calm
  for (const n of nodes) {
    if (n.type === 'dir') {
      if ((n.status === 'editing' || n.status === 'reading') && !collapsedByUser.has(n.relPath)) {
        expandedDirs.add(n.relPath);
      }
      if (n.children) autoExpandTouchedDirs(n.children);
    }
  }
}

function collectAllDirPaths(nodes: TreeNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.type === 'dir') {
      out.push(n.relPath);
      if (n.children) collectAllDirPaths(n.children, out);
    }
  }
  return out;
}

async function openFileInHost(absPath: string, relPath: string): Promise<void> {
  try {
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri: toFileUri(absPath) },
      },
      z.object({ isError: z.boolean().optional() }).passthrough(),
    );
    if (res?.isError) {
      showToast(`Could not open ${relPath} in side pane`);
    }
  } catch {
    showToast(`File: ${relPath}`);
  }
}

async function sendFileToChat(relPath: string): Promise<void> {
  if (!canMessageChat) return;
  try {
    await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: `Please inspect \`${relPath}\`.` }],
    });
    showToast(`Sent ${relPath} to chat`);
  } catch {
    showToast('Unable to send message from this view');
  }
}

function buildDiffNumsEl(added: number, deleted: number): HTMLElement | null {
  if (!added && !deleted) return null;
  const wrap = document.createElement('span');
  wrap.className = 'diff-nums';
  if (added > 0) {
    const a = document.createElement('span');
    a.className = 'diff-add';
    a.textContent = `+${added}`;
    wrap.appendChild(a);
  }
  if (deleted > 0) {
    const d = document.createElement('span');
    d.className = 'diff-del';
    d.textContent = `-${deleted}`;
    wrap.appendChild(d);
  }
  return wrap;
}

function renderDiffText(diff: FileDiffResult): void {
  el.diffBody.replaceChildren();
  const raw = diff.diffText || diff.previewText || 'No uncommitted changes for this path.';
  const frag = document.createDocumentFragment();
  for (const line of raw.split('\n')) {
    const span = document.createElement('span');
    if (diff.diffText) {
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) {
        span.className = 'diff-line-meta';
      } else if (line.startsWith('@@')) {
        span.className = 'diff-line-hunk';
      } else if (line.startsWith('+')) {
        span.className = 'diff-line-add';
      } else if (line.startsWith('-')) {
        span.className = 'diff-line-del';
      }
    }
    span.textContent = `${line}\n`;
    frag.appendChild(span);
  }
  el.diffBody.appendChild(frag);
}

async function openDiffModal(relPath: string, absPath: string, isDir: boolean): Promise<void> {
  if (!snapshot) return;
  activeDiffTarget = { relPath, absPath };
  el.diffTitle.textContent = isDir ? `Folder diff: ${relPath}` : relPath;
  el.diffStats.textContent = 'Loading...';
  el.diffBody.textContent = '';
  el.diffOpenBtn.hidden = isDir;
  el.diffSendBtn.hidden = !canMessageChat;
  el.diffDialog.showModal();

  try {
    const res = await app.callServerTool({
      name: 'get_file_diff',
      arguments: {
        workspaceRoot: snapshot.browseRoot,
        relPath,
      },
    });
    const diff = res.structuredContent as unknown as FileDiffResult | undefined;
    if (!diff) {
      el.diffStats.textContent = '';
      el.diffBody.textContent = 'No diff payload returned.';
      return;
    }
    el.diffStats.replaceChildren();
    if (diff.diffText) {
      const nums = buildDiffNumsEl(diff.added, diff.deleted);
      if (nums) el.diffStats.appendChild(nums);
      if (diff.isUntracked) el.diffStats.append(' (new)');
    } else {
      el.diffStats.textContent = 'Clean preview';
    }
    renderDiffText(diff);
  } catch (err) {
    el.diffStats.textContent = 'Error';
    el.diffBody.textContent = String(err);
  }
}

function liveKindForTouch(status: TouchStatus): LiveHighlightKind | null {
  if (status === 'editing') return 'editing';
  if (status === 'reading') return 'reading';
  return null;
}

function highlightPriority(h: RowHighlight | null): number {
  if (!h) return 0;
  if (h.stage === 'live') {
    return h.kind === 'editing' ? 6 : h.kind === 'reading' ? 5 : 4;
  }
  return h.kind === 'editing' ? 3 : h.kind === 'reading' ? 2 : 1;
}

function pickHigherHighlight(a: RowHighlight | null, b: RowHighlight | null): RowHighlight | null {
  return highlightPriority(b) > highlightPriority(a) ? b : a;
}

function highlightClass(h: RowHighlight | null): string {
  if (!h) return 'file-row';
  return h.stage === 'live' ? `file-row is-live-${h.kind}` : `file-row is-focus-${h.kind}`;
}

function getRowHighlightForPath(
  relPath: string,
  status: TouchStatus,
  focusSet: Set<string>,
): RowHighlight | null {
  // Stage 1: active in-flight or 5s shimmer window
  const direct = liveKindForTouch(status);
  if (direct) return { stage: 'live', kind: direct };
  const flash = liveFlashMap.get(relPath.toLowerCase());
  if (flash && flash.until > Date.now()) return { stage: 'live', kind: flash.kind };

  // Stage 2 (Option C): calm focus tint while agent is actively thinking/working on this file
  if (snapshot?.agentRunning && focusSet.has(relPath.toLowerCase())) {
    const kind: LiveHighlightKind =
      status === 'edited' || status === 'editing'
        ? 'editing'
        : status === 'committed'
          ? 'committed'
          : 'reading';
    return { stage: 'focus', kind };
  }
  return null;
}

function getTreeNodeHighlight(
  node: TreeNode,
  focusSet: Set<string>,
  searchDirSet: Set<string>,
): RowHighlight | null {
  if (node.type === 'dir' && searchDirSet.has(node.relPath.toLowerCase())) {
    return { stage: 'live', kind: 'reading' };
  }
  const direct = getRowHighlightForPath(node.relPath, node.status, focusSet);
  if (direct?.stage === 'live' && direct.kind === 'editing') return direct;

  let best: RowHighlight | null = direct;
  if (node.type === 'dir' && node.children) {
    for (const ch of node.children) {
      best = pickHigherHighlight(best, getTreeNodeHighlight(ch, focusSet, searchDirSet));
      if (best?.stage === 'live' && best.kind === 'editing') return best;
    }
  }
  return best;
}

function recordFreshTouches(next: FiletreeSnapshot): void {
  const now = Date.now();
  let addedFlash = false;
  const isFirstLoad = prevTouchedSig.size === 0;

  for (const f of next.touched) {
    const key = f.relPath.toLowerCase();
    const sig = `${f.status}|${f.readCount}|${f.editCount}|${f.lastTouchedAt}|${f.committedHash ?? ''}`;
    const prev = prevTouchedSig.get(key);
    prevTouchedSig.set(key, sig);

    // Trigger a brief shimmer when a file changes live, or on initial load if touched within last 6s
    const recentlyTouched = now - Date.parse(f.lastTouchedAt) < 6000;
    if ((!isFirstLoad && prev !== sig) || (isFirstLoad && recentlyTouched)) {
      const kind: LiveHighlightKind =
        f.status === 'committed'
          ? 'committed'
          : f.status === 'editing' || f.status === 'edited'
            ? 'editing'
            : 'reading';
      liveFlashMap.set(key, { kind, until: now + LIVE_FLASH_MS });
      addedFlash = true;
    }
  }

  // Prune expired flashes
  for (const [k, v] of liveFlashMap) {
    if (v.until <= now) liveFlashMap.delete(k);
  }

  if (addedFlash) {
    if (flashClearTimer) window.clearTimeout(flashClearTimer);
    flashClearTimer = window.setTimeout(() => {
      const t = Date.now();
      for (const [k, v] of liveFlashMap) {
        if (v.until <= t) liveFlashMap.delete(k);
      }
      renderCurrent();
    }, LIVE_FLASH_MS + 120);
  }
}

function renderTouched(items: TouchedFileEntry[], focusSet: Set<string>): void {
  const q = searchTerm.trim().toLowerCase();
  const filtered = items.filter((f) => {
    if (!matchesStatusFilter(f.status)) return false;
    if (q && !f.relPath.toLowerCase().includes(q)) return false;
    return true;
  });

  el.touchedCount.textContent = `${filtered.length} ${filtered.length === 1 ? 'FILE' : 'FILES'}`;
  el.touchedBody.hidden = touchedCollapsed;
  el.touchedChevron.textContent = touchedCollapsed ? '▸' : '▾';
  el.btnToggleTouched.setAttribute('aria-expanded', String(!touchedCollapsed));

  el.touchedList.replaceChildren();
  el.touchedEmpty.hidden = filtered.length > 0;

  // Keep TOUCHED clean by showing only recent 5 unless expanded or actively searching/filtering
  const showAll = showAllTouched || Boolean(q || statusFilter);
  const visible = showAll ? filtered : filtered.slice(0, DEFAULT_TOUCHED_VISIBLE);
  const hiddenCount = filtered.length - visible.length;

  if (!q && !statusFilter && filtered.length > DEFAULT_TOUCHED_VISIBLE) {
    el.touchedMoreWrap.hidden = false;
    el.btnTouchedMore.textContent = showAllTouched
      ? `Show recent ${DEFAULT_TOUCHED_VISIBLE}`
      : `Show all ${filtered.length} touched (+${hiddenCount} more)`;
  } else {
    el.touchedMoreWrap.hidden = true;
  }

  const frag = document.createDocumentFragment();
  for (const f of visible) {
    const li = document.createElement('li');
    const hl = getRowHighlightForPath(f.relPath, f.status, focusSet);
    li.className = highlightClass(hl);

    const mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = 'row-main';
    mainBtn.setAttribute('aria-label', `Open ${f.relPath}`);
    mainBtn.addEventListener('click', () => void openFileInHost(f.absPath, f.relPath));

    const ext = document.createElement('span');
    ext.className = 'ext-tag';
    ext.setAttribute('aria-hidden', 'true');
    ext.textContent = fileExtLabel(f.name);
    mainBtn.appendChild(ext);

    const nameEl = document.createElement('span');
    nameEl.className = 'file-name';
    nameEl.textContent = f.name;
    mainBtn.appendChild(nameEl);

    if (f.dir || (f.agentRole && f.agentRole !== 'Main Agent')) {
      const subEl = document.createElement('span');
      subEl.className = 'file-sub';
      subEl.textContent = [f.dir, f.agentRole !== 'Main Agent' ? f.agentRole : ''].filter(Boolean).join(' · ');
      mainBtn.appendChild(subEl);
    }

    const right = document.createElement('div');
    right.className = 'row-right';

    const diffNums = buildDiffNumsEl(f.added, f.deleted);
    if (diffNums) {
      diffNums.classList.add('hide-on-hover');
      right.appendChild(diffNums);
    }

    if (showSizes && f.sizeBytes != null) {
      const sz = document.createElement('span');
      sz.className = 'meta-dim hide-on-hover';
      sz.textContent = formatSize(f.sizeBytes);
      right.appendChild(sz);
    }

    const actions = document.createElement('div');
    actions.className = 'row-actions';

    const diffBtn = document.createElement('button');
    diffBtn.type = 'button';
    diffBtn.className = 'mini-btn';
    diffBtn.textContent = 'Diff';
    diffBtn.setAttribute('aria-label', `View diff for ${f.relPath}`);
    diffBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void openDiffModal(f.relPath, f.absPath, false);
    });
    actions.appendChild(diffBtn);

    if (canMessageChat) {
      const chatBtn = document.createElement('button');
      chatBtn.type = 'button';
      chatBtn.className = 'mini-btn';
      chatBtn.textContent = 'Chat';
      chatBtn.setAttribute('aria-label', `Send ${f.relPath} to chat`);
      chatBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void sendFileToChat(f.relPath);
      });
      actions.appendChild(chatBtn);
    }
    right.appendChild(actions);

    // Only the status text pill changes color (purple / amber / green)
    const badge = document.createElement('span');
    badge.className = `badge badge-${f.status}`;
    badge.textContent = f.committedHash ? `${f.badge}` : f.badge;
    right.appendChild(badge);

    li.appendChild(mainBtn);
    li.appendChild(right);
    frag.appendChild(li);
  }
  el.touchedList.appendChild(frag);
}

function filterTree(nodes: TreeNode[], query: string): TreeNode[] {
  const out: TreeNode[] = [];
  for (const n of nodes) {
    if (n.type === 'dir') {
      const children = filterTree(n.children ?? [], query);
      const nameHit = query && n.name.toLowerCase().includes(query);
      if (children.length > 0 || (nameHit && !statusFilter)) {
        out.push({ ...n, children });
      }
    } else {
      const matchText = !query || n.relPath.toLowerCase().includes(query);
      const matchFilter = matchesStatusFilter(n.status);
      if (matchText && matchFilter) out.push(n);
    }
  }
  return out;
}

function renderTreeNodes(
  nodes: TreeNode[],
  depth: number,
  forceExpand: boolean,
  focusSet: Set<string>,
  searchDirSet: Set<string>,
  container: HTMLElement | DocumentFragment,
): void {
  for (const n of nodes) {
    const li = document.createElement('li');
    li.setAttribute('role', 'treeitem');
    const isDir = n.type === 'dir';
    const isExpanded = isDir && (forceExpand || expandedDirs.has(n.relPath));
    if (isDir) li.setAttribute('aria-expanded', String(isExpanded));

    // Clean transparent row at rest; Stage 1 shimmers actively, Stage 2 holds calm focus while thinking
    const row = document.createElement('div');
    const hl = getTreeNodeHighlight(n, focusSet, searchDirSet);
    row.className = highlightClass(hl);
    row.style.paddingLeft = `${6 + depth * 15}px`;

    const mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = 'row-main';
    mainBtn.setAttribute('aria-label', isDir ? `Toggle folder ${n.relPath}` : `Open ${n.relPath}`);

    if (isDir) {
      mainBtn.addEventListener('click', () => {
        if (expandedDirs.has(n.relPath)) {
          expandedDirs.delete(n.relPath);
          collapsedByUser.add(n.relPath);
        } else {
          expandedDirs.add(n.relPath);
          collapsedByUser.delete(n.relPath);
        }
        renderCurrent();
      });
    } else {
      mainBtn.addEventListener('click', () => void openFileInHost(n.absPath, n.relPath));
    }

    const chev = document.createElement('span');
    chev.className = 'chevron';
    chev.setAttribute('aria-hidden', 'true');
    chev.textContent = isDir ? (isExpanded ? '▾' : '▸') : '';
    mainBtn.appendChild(chev);

    if (isDir) {
      mainBtn.appendChild(makeFolderSvg());
    } else {
      const ext = document.createElement('span');
      ext.className = 'ext-tag';
      ext.setAttribute('aria-hidden', 'true');
      ext.textContent = fileExtLabel(n.name);
      mainBtn.appendChild(ext);
    }

    const nameEl = document.createElement('span');
    nameEl.className = isDir ? 'file-name dir-name' : 'file-name';
    nameEl.textContent = n.name;
    mainBtn.appendChild(nameEl);

    const right = document.createElement('div');
    right.className = 'row-right';

    const diffNums = buildDiffNumsEl(n.added, n.deleted);
    if (diffNums) {
      diffNums.classList.add('hide-on-hover');
      right.appendChild(diffNums);
    }

    if (isDir && n.modifiedCount > 0) {
      const m = document.createElement('span');
      m.className = 'meta-dim hide-on-hover';
      m.textContent = `${n.modifiedCount} changed`;
      right.appendChild(m);
    } else if (!isDir) {
      const pillText = badgeLabelForStatus(n.status);
      if (pillText) {
        const pill = document.createElement('span');
        pill.className = `badge badge-${n.status}`;
        pill.textContent = pillText;
        right.appendChild(pill);
      } else if (showSizes) {
        const sz = document.createElement('span');
        sz.className = 'meta-dim hide-on-hover';
        sz.textContent = formatSize(n.sizeBytes);
        right.appendChild(sz);
      } else {
        const dt = document.createElement('span');
        dt.className = 'meta-dim hide-on-hover';
        dt.textContent = formatShortDate(n.mtimeIso);
        right.appendChild(dt);
      }
    }

    const actions = document.createElement('div');
    actions.className = 'row-actions';
    if (!isDir || n.modifiedCount > 0) {
      const diffBtn = document.createElement('button');
      diffBtn.type = 'button';
      diffBtn.className = 'mini-btn';
      diffBtn.textContent = 'Diff';
      diffBtn.setAttribute('aria-label', `View diff for ${n.relPath}`);
      diffBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void openDiffModal(n.relPath, n.absPath, isDir);
      });
      actions.appendChild(diffBtn);
    }
    if (!isDir && canMessageChat) {
      const chatBtn = document.createElement('button');
      chatBtn.type = 'button';
      chatBtn.className = 'mini-btn';
      chatBtn.textContent = 'Chat';
      chatBtn.setAttribute('aria-label', `Send ${n.relPath} to chat`);
      chatBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void sendFileToChat(n.relPath);
      });
      actions.appendChild(chatBtn);
    }
    if (actions.childElementCount > 0) right.appendChild(actions);

    row.appendChild(mainBtn);
    row.appendChild(right);
    li.appendChild(row);

    if (isDir && isExpanded && n.children && n.children.length > 0) {
      const group = document.createElement('ul');
      group.className = 'tree-list';
      group.setAttribute('role', 'group');
      renderTreeNodes(n.children, depth + 1, forceExpand, focusSet, searchDirSet, group);
      li.appendChild(group);
    }

    container.appendChild(li);
  }
}

function renderCurrent(): void {
  if (!snapshot) return;
  const savedScroll = el.scrollBody ? el.scrollBody.scrollTop : 0;

  el.workspaceTitle.textContent = `Files: ${snapshot.browseName}`;

  const prevVal = selectedSessionId;
  el.sessionSelect.replaceChildren();
  const autoOpt = document.createElement('option');
  autoOpt.value = '';
  autoOpt.textContent = 'Latest session';
  el.sessionSelect.appendChild(autoOpt);
  for (const s of snapshot.sessions) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = `${s.title} (${s.touchedCount})`;
    el.sessionSelect.appendChild(opt);
  }
  el.sessionSelect.value = prevVal;

  const mode = snapshot.rightNow.mode;
  setStatusIcon(mode);
  el.rightNowLabel.textContent = mode === 'done' ? 'DONE' : 'RIGHT NOW';
  el.rightNowHeadline.textContent = snapshot.rightNow.headline;
  el.rightNowDetail.textContent = snapshot.rightNow.detail;

  if (snapshot.git.isRepo) {
    el.gitBar.hidden = false;
    const syncPart =
      (snapshot.git.ahead ? ` ↑${snapshot.git.ahead}` : '') +
      (snapshot.git.behind ? ` ↓${snapshot.git.behind}` : '');
    el.gitBranch.textContent = `⎇ ${snapshot.git.branch}${syncPart}`;
    el.gitDiff.replaceChildren();
    const gitNums = buildDiffNumsEl(snapshot.git.totalAdded, snapshot.git.totalDeleted);
    if (gitNums) el.gitDiff.appendChild(gitNums);
    el.gitStatusPill.textContent = snapshot.git.isClean
      ? 'clean, nothing changed'
      : `${snapshot.git.changedCount} changed`;
    el.gitStatusPill.className = `git-status-text ${snapshot.git.isClean ? 'is-clean' : ''}`;
  } else {
    el.gitBar.hidden = true;
  }

  el.btnBack.hidden = snapshot.browseRoot === snapshot.workspaceRoot;

  const focusSet = new Set((snapshot.focusPaths ?? []).map((p) => p.toLowerCase()));
  const searchDirSet = new Set((snapshot.activeSearchDirs ?? []).map((p) => p.toLowerCase()));

  renderTouched(snapshot.touched, focusSet);

  const q = searchTerm.trim().toLowerCase();
  const filteredTree = q || statusFilter ? filterTree(snapshot.tree, q) : snapshot.tree;
  const forceExpand = Boolean(q || statusFilter);

  el.treeMeta.textContent = snapshot.browseName;
  el.fileTree.replaceChildren();
  el.treeEmpty.hidden = filteredTree.length > 0;
  el.treeTruncated.hidden = !snapshot.truncated;

  const frag = document.createDocumentFragment();
  renderTreeNodes(filteredTree, 0, forceExpand, focusSet, searchDirSet, frag);
  el.fileTree.appendChild(frag);
  if (el.scrollBody) el.scrollBody.scrollTop = savedScroll;
}

function applySnapshot(next: FiletreeSnapshot): void {
  snapshot = next;
  recordFreshTouches(next);
  if (!initializedTree) {
    autoExpandTouchedDirs(next.tree);
    initializedTree = true;
  } else {
    autoExpandTouchedDirs(next.tree);
  }
  renderCurrent();
}

async function pollState(): Promise<void> {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const res = await app.callServerTool({
      name: 'get_filetree_state',
      arguments: {
        ...(selectedSessionId ? { sessionId: selectedSessionId } : {}),
        ...(browseRootOverride ? { browseRoot: browseRootOverride } : {}),
        showHidden,
      },
    });
    const data = res.structuredContent as unknown as FiletreeSnapshot | undefined;
    if (data && data.workspaceRoot) {
      applySnapshot(data);
    }
  } catch {
    // Keep last good snapshot on transient poll errors
  } finally {
    pollInFlight = false;
  }
}

el.sessionSelect.addEventListener('change', () => {
  selectedSessionId = el.sessionSelect.value;
  initializedTree = false;
  showAllTouched = false;
  expandedDirs.clear();
  collapsedByUser.clear();
  void pollState();
});

el.fileSearch.addEventListener('input', () => {
  searchTerm = el.fileSearch.value;
  renderCurrent();
});

for (const btn of document.querySelectorAll<HTMLButtonElement>('.legend-item')) {
  btn.addEventListener('click', () => {
    const target = btn.dataset.filter as 'read' | 'edit' | 'commit';
    statusFilter = statusFilter === target ? '' : target;
    for (const b of document.querySelectorAll<HTMLButtonElement>('.legend-item')) {
      b.setAttribute('aria-pressed', String(b.dataset.filter === statusFilter));
    }
    el.filterClearWrap.hidden = !statusFilter;
    renderCurrent();
  });
}

el.btnClearFilter.addEventListener('click', () => {
  statusFilter = '';
  for (const b of document.querySelectorAll<HTMLButtonElement>('.legend-item')) {
    b.setAttribute('aria-pressed', 'false');
  }
  el.filterClearWrap.hidden = true;
  renderCurrent();
});

el.btnToggleTouched.addEventListener('click', () => {
  touchedCollapsed = !touchedCollapsed;
  renderCurrent();
});

el.btnTouchedMore.addEventListener('click', () => {
  showAllTouched = !showAllTouched;
  renderCurrent();
});

el.btnRefresh.addEventListener('click', () => void pollState());

el.btnCollapse.addEventListener('click', () => {
  if (!snapshot) return;
  if (expandedDirs.size > 0) {
    for (const p of collectAllDirPaths(snapshot.tree)) collapsedByUser.add(p);
    expandedDirs.clear();
    el.btnCollapse.textContent = 'Expand all';
  } else {
    collapsedByUser.clear();
    for (const p of collectAllDirPaths(snapshot.tree)) expandedDirs.add(p);
    el.btnCollapse.textContent = 'Collapse all';
  }
  renderCurrent();
});

el.btnSizes.addEventListener('click', () => {
  showSizes = !showSizes;
  el.btnSizes.setAttribute('aria-pressed', String(showSizes));
  el.btnSizes.textContent = showSizes ? 'Hide sizes' : 'Show sizes';
  renderCurrent();
});

el.btnHidden.addEventListener('click', () => {
  showHidden = !showHidden;
  el.btnHidden.setAttribute('aria-pressed', String(showHidden));
  el.btnHidden.textContent = showHidden ? 'Hide hidden' : 'Show hidden';
  void pollState();
});

el.btnUp.addEventListener('click', () => {
  if (!snapshot) return;
  const cur = snapshot.browseRoot.replace(/\/+$/, '');
  const idx = cur.lastIndexOf('/');
  if (idx <= 0) return;
  const parent = cur.slice(0, idx);
  browseRootOverride = /^[a-zA-Z]:$/.test(parent) ? `${parent}/` : parent;
  initializedTree = false;
  expandedDirs.clear();
  collapsedByUser.clear();
  void pollState();
});

el.btnBack.addEventListener('click', () => {
  browseRootOverride = '';
  initializedTree = false;
  expandedDirs.clear();
  collapsedByUser.clear();
  void pollState();
});

el.diffOpenBtn.addEventListener('click', () => {
  if (activeDiffTarget) void openFileInHost(activeDiffTarget.absPath, activeDiffTarget.relPath);
});

el.diffSendBtn.addEventListener('click', () => {
  if (activeDiffTarget) {
    void sendFileToChat(activeDiffTarget.relPath);
    el.diffDialog.close();
  }
});

// Fallback light-dismiss for browsers without native <dialog closedby="any">
if (!('closedBy' in HTMLDialogElement.prototype)) {
  const isOutside = (e: PointerEvent, dlg: HTMLDialogElement): boolean => {
    const r = dlg.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  el.diffDialog.addEventListener('pointerdown', (e) => {
    pressedOutside = isOutside(e, el.diffDialog);
  });
  el.diffDialog.addEventListener('pointerup', (e) => {
    if (pressedOutside && isOutside(e, el.diffDialog)) el.diffDialog.close();
  });
}

app.ontoolresult = (result) => {
  const data = result.structuredContent as unknown as FiletreeSnapshot | undefined;
  if (data && data.workspaceRoot) {
    applySnapshot(data);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init(): Promise<void> {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities();
  canMessageChat = Boolean(caps?.message);

  if (!snapshot) {
    await pollState();
  }
  window.setInterval(() => {
    if (!document.hidden) void pollState();
  }, 1500);
}

void init();
