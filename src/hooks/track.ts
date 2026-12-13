import { writeLiveHookState } from '../core/state.js';
import type { HookConvStatus } from '../core/types.js';

interface HookInput {
  conversationId?: string;
  transcriptPath?: string;
  workspacePaths?: string[];
  cwd?: string;
  hookEventName?: string;
  fullyIdle?: boolean;
  error?: string;
  toolCall?: {
    name?: string;
    args?: Record<string, unknown>;
  };
}

function extractPath(args?: Record<string, unknown>): string | undefined {
  if (!args) return undefined;
  const candidate =
    args.Path ??
    args.TargetFile ??
    args.AbsolutePath ??
    args.FilePath ??
    args.DirectoryPath ??
    args.SearchPath ??
    args.SearchDirectory ??
    args.path ??
    args.file_path;
  return typeof candidate === 'string' && candidate.trim() ? candidate.replace(/\\/g, '/') : undefined;
}

function classify(name: string): 'read' | 'edit' | 'search' | 'command' {
  const n = name.toLowerCase();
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
  return 'read';
}

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw) {
    try {
      const payload = JSON.parse(raw) as HookInput;
      const now = new Date().toISOString();
      writeLiveHookState((prev) => {
        const convStatus: Record<string, HookConvStatus> = { ...(prev?.convStatus ?? {}) };
        if (payload.conversationId && payload.hookEventName) {
          const ev = payload.hookEventName;
          const nextState: 'running' | 'stopped' =
            ev === 'Stop' && payload.fullyIdle !== false ? 'stopped' : 'running';
          convStatus[payload.conversationId] = {
            state: nextState,
            event: ev,
            updatedAt: now,
          };
          const keys = Object.keys(convStatus);
          if (keys.length > 30) {
            keys
              .sort((a, b) => Date.parse(convStatus[a].updatedAt) - Date.parse(convStatus[b].updatedAt))
              .slice(0, keys.length - 30)
              .forEach((k) => delete convStatus[k]);
          }
        }

        const nextLastTool = payload.toolCall?.name
          ? {
              name: payload.toolCall.name,
              filePath: extractPath(payload.toolCall.args),
              kind: classify(payload.toolCall.name),
              timestamp: now,
              error: payload.error,
            }
          : payload.hookEventName === 'Stop'
            ? undefined
            : prev?.lastTool;

        return {
          updatedAt: now,
          conversationId: payload.conversationId ?? prev?.conversationId,
          transcriptPath: payload.transcriptPath ?? prev?.transcriptPath,
          workspacePaths: payload.workspacePaths ?? prev?.workspacePaths,
          cwd: payload.cwd ?? prev?.cwd,
          hookEventName: payload.hookEventName ?? prev?.hookEventName,
          convStatus,
          lastTool: nextLastTool,
        };
      });
    } catch {
      // Fail open on invalid JSON
    }
  }
  process.stdout.write('{}\n');
}

main().catch(() => {
  process.stdout.write('{}\n');
});
