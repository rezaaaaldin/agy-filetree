export type TouchStatus =
  | 'editing'
  | 'reading'
  | 'edited'
  | 'committed'
  | 'opened'
  | 'uncommitted'
  | 'none';

export type TouchBadge = 'Reading' | 'Opened' | 'Editing' | 'Edited' | 'Committed';

export interface RightNowState {
  mode: 'reading' | 'editing' | 'searching' | 'command' | 'thinking' | 'done' | 'idle';
  headline: string;
  detail: string;
  activeFileRelPath?: string;
  commitHash?: string;
}

export interface GitSummary {
  isRepo: boolean;
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  totalAdded: number;
  totalDeleted: number;
  changedCount: number;
  isClean: boolean;
  lastCommitHash?: string;
  lastCommitSubject?: string;
  lastCommitTime?: string;
}

export interface TouchedFileEntry {
  relPath: string;
  absPath: string;
  name: string;
  dir: string;
  status: TouchStatus;
  badge: TouchBadge;
  lastTouchedAt: string;
  readCount: number;
  editCount: number;
  added: number;
  deleted: number;
  gitCode: string;
  committedHash?: string;
  sizeBytes?: number;
  mtimeIso?: string;
  exists: boolean;
  agentRole: string;
}

export interface TreeNode {
  name: string;
  relPath: string;
  absPath: string;
  type: 'dir' | 'file';
  isHidden: boolean;
  sizeBytes: number;
  mtimeIso: string;
  status: TouchStatus;
  added: number;
  deleted: number;
  modifiedCount: number;
  gitCode: string;
  children?: TreeNode[];
}

export interface SessionSummary {
  id: string;
  title: string;
  surface: string;
  lastActive: string;
  touchedCount: number;
}

export interface FiletreeSnapshot {
  generatedAt: string;
  workspaceRoot: string;
  browseRoot: string;
  workspaceName: string;
  browseName: string;
  sessionId: string | null;
  sessionTitle: string;
  surface: string;
  sessions: SessionSummary[];
  rightNow: RightNowState;
  agentRunning: boolean;
  focusPaths: string[];
  activeSearchDirs: string[];
  git: GitSummary;
  touched: TouchedFileEntry[];
  tree: TreeNode[];
  totalFiles: number;
  truncated: boolean;
  hookSynced: boolean;
}

export interface FileDiffResult {
  relPath: string;
  absPath: string;
  isDir: boolean;
  isUntracked: boolean;
  added: number;
  deleted: number;
  diffText: string;
  previewText?: string;
}

export interface HookConvStatus {
  state: 'running' | 'stopped';
  event: string;
  updatedAt: string;
}

export interface LiveHookState {
  updatedAt: string;
  conversationId?: string;
  transcriptPath?: string;
  workspacePaths?: string[];
  cwd?: string;
  hookEventName?: string;
  convStatus?: Record<string, HookConvStatus>;
  lastTool?: {
    name: string;
    filePath?: string;
    kind: 'read' | 'edit' | 'search' | 'command';
    phase?: 'start' | 'end';
    timestamp: string;
    error?: string;
  };
}

export interface MonitorQuery {
  sessionId?: string;
  workspaceRoot?: string;
  browseRoot?: string;
  showHidden?: boolean;
  dataDir?: string;
}
