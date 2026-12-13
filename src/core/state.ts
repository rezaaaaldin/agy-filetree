import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LiveHookState } from './types.js';

const STATE_FILE = 'live-state.json';

const DEFAULT_FALLBACK_DIR = path.join(
  os.homedir(),
  '.gemini',
  'config',
  'plugins',
  'agy-filetree',
  '.data',
);

export function resolveDataDir(explicitDir?: string): string {
  if (explicitDir && explicitDir.trim()) return explicitDir.trim();
  if (process.env.AGY_FILETREE_DATA_DIR && process.env.AGY_FILETREE_DATA_DIR.trim()) {
    return process.env.AGY_FILETREE_DATA_DIR.trim();
  }
  if (process.env.PLUGIN_DATA && process.env.PLUGIN_DATA.trim()) {
    return process.env.PLUGIN_DATA.trim();
  }
  return DEFAULT_FALLBACK_DIR;
}

function readStateFromDir(dir: string): LiveHookState | null {
  const filePath = path.join(dir, STATE_FILE);
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as LiveHookState;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function readLiveHookState(dataDir?: string): LiveHookState | null {
  const primary = readStateFromDir(resolveDataDir(dataDir));
  if (primary) return primary;
  if (!dataDir) return readStateFromDir(DEFAULT_FALLBACK_DIR);
  return null;
}

function writeAtomic(dir: string, next: LiveHookState): void {
  const filePath = path.join(dir, STATE_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

export function writeLiveHookState(
  patchOrUpdater:
    | Partial<LiveHookState>
    | ((prev: LiveHookState | null) => LiveHookState),
  dataDir?: string,
): void {
  const primaryDir = resolveDataDir(dataDir);
  try {
    const prev = readStateFromDir(primaryDir);
    const next: LiveHookState =
      typeof patchOrUpdater === 'function'
        ? patchOrUpdater(prev)
        : {
            ...(prev ?? ({} as LiveHookState)),
            ...patchOrUpdater,
            updatedAt: new Date().toISOString(),
          };
    writeAtomic(primaryDir, next);
    // Mirror to default plugin data path so standalone CLI TUI sees hook state when PLUGIN_DATA differs
    if (!dataDir && path.resolve(primaryDir) !== path.resolve(DEFAULT_FALLBACK_DIR)) {
      try {
        writeAtomic(DEFAULT_FALLBACK_DIR, next);
      } catch {
        // Best-effort mirror
      }
    }
  } catch {
    // Hooks must always fail open and never disrupt agent execution
  }
}
