import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getFileDiff } from './git.js';
import { buildFiletreeSnapshot, clearMonitorCache } from './monitor.js';

function createFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-filetree-test-'));
  const ws = path.join(tmp, 'workspace');
  const brain = path.join(tmp, 'brain');
  const dataDir = path.join(tmp, 'data');

  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'package.json'), '{"name":"demo"}\n');
  fs.writeFileSync(path.join(ws, 'src', 'app.ts'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(ws, 'src', 'utils.ts'), 'export const y = 2;\n');
  fs.writeFileSync(path.join(ws, '.env.local'), 'SECRET=1\n');

  const convId = '11111111-1111-1111-1111-111111111111';
  const subId = '22222222-2222-2222-2222-222222222222';
  const logDir = path.join(brain, convId, '.system_generated', 'logs');
  const subLogDir = path.join(brain, subId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(subLogDir, { recursive: true });

  const now = new Date().toISOString();
  const mainLines = [
    {
      type: 'USER_INPUT',
      created_at: now,
      content: '<USER_REQUEST>Build the live filetree monitor</USER_REQUEST>',
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: now,
      tool_calls: [
        { name: 'read_file', args: { Path: path.join(ws, 'src', 'app.ts') } },
        { name: 'invoke_subagent', args: { Role: 'Code Reviewer', TypeName: 'research' } },
      ],
    },
    {
      type: 'GENERIC',
      created_at: now,
      content: `Created the following subagent with conversation ID ${subId}`,
    },
    {
      type: 'GENERIC',
      created_at: now,
      content: 'File read OK',
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: now,
      tool_calls: [{ name: 'edit_file', args: { Path: path.join(ws, 'src', 'utils.ts') } }],
    },
  ];
  fs.writeFileSync(
    path.join(logDir, 'transcript.jsonl'),
    mainLines.map((l) => JSON.stringify(l)).join('\n') + '\n',
  );

  const subLines = [
    { type: 'USER_INPUT', source: 'SUBAGENT', created_at: now, content: `Parent ${convId}` },
    {
      type: 'PLANNER_RESPONSE',
      created_at: now,
      tool_calls: [{ name: 'read_file', args: { Path: path.join(ws, 'package.json') } }],
    },
    { type: 'GENERIC', created_at: now, content: 'ok' },
  ];
  fs.writeFileSync(
    path.join(subLogDir, 'transcript.jsonl'),
    subLines.map((l) => JSON.stringify(l)).join('\n') + '\n',
  );

  return { tmp, ws, brain, dataDir, convId };
}

test('tracks main + subagent touches, in-flight editing, hidden toggle, and path safety', () => {
  clearMonitorCache();
  const { tmp, ws, brain, dataDir, convId } = createFixture();
  try {
    const snap = buildFiletreeSnapshot(
      { sessionId: convId, workspaceRoot: ws, showHidden: false, dataDir },
      [{ surface: 'antigravity', dir: brain }],
    );

    assert.equal(snap.sessionTitle, 'Build the live filetree monitor');
    assert.equal(snap.touched.length, 3);

    // utils.ts is in-flight editing because the last PLANNER_RESPONSE has no matching result yet
    const utils = snap.touched.find((t) => t.relPath === 'src/utils.ts');
    assert.ok(utils);
    assert.equal(utils.status, 'editing');
    assert.equal(utils.badge, 'Editing');
    assert.equal(snap.rightNow.mode, 'editing');
    assert.equal(snap.agentRunning, true);
    assert.ok(snap.focusPaths.includes('src/utils.ts'));

    // app.ts was read by Main Agent; package.json was read by subagent "Code Reviewer"
    const app = snap.touched.find((t) => t.relPath === 'src/app.ts');
    const pkg = snap.touched.find((t) => t.relPath === 'package.json');
    assert.equal(app?.status, 'opened');
    assert.equal(pkg?.status, 'opened');
    assert.equal(pkg?.agentRole, 'Code Reviewer');

    // Folder status bubbles up editing status onto src/
    const srcNode = snap.tree.find((n) => n.name === 'src');
    assert.equal(srcNode?.status, 'editing');

    // Hidden files excluded when showHidden=false, included when true
    assert.equal(snap.tree.some((n) => n.name === '.env.local'), false);
    const withHidden = buildFiletreeSnapshot(
      { sessionId: convId, workspaceRoot: ws, showHidden: true, dataDir },
      [{ surface: 'antigravity', dir: brain }],
    );
    assert.equal(withHidden.tree.some((n) => n.name === '.env.local'), true);

    // Diff preview blocks traversal outside workspace and previews safe files
    const blocked = getFileDiff(ws, '../../outside.txt');
    assert.match(blocked.previewText ?? '', /Access denied/);
    const okPreview = getFileDiff(ws, 'src/app.ts');
    assert.match(okPreview.previewText ?? '', /export const x = 1/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('detects thinking state between tools, clears focus on Stop hook, and tracks search folders without polluting touched files', () => {
  clearMonitorCache();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-filetree-think-'));
  const ws = path.join(tmp, 'workspace');
  const brain = path.join(tmp, 'brain');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'index.ts'), 'export const a = 1;\n');

  const convId = '33333333-3333-3333-3333-333333333333';
  const logDir = path.join(brain, convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });

  const now = new Date().toISOString();
  const lines = [
    { type: 'USER_INPUT', created_at: now, content: '<USER_REQUEST>Explore src</USER_REQUEST>' },
    {
      type: 'PLANNER_RESPONSE',
      created_at: now,
      tool_calls: [
        { name: 'grep_search', args: { SearchPath: path.join(ws, 'src') } },
        { name: 'read_file', args: { Path: path.join(ws, 'src', 'index.ts') } },
      ],
    },
    { type: 'GENERIC', created_at: now, content: 'search ok' },
    { type: 'GENERIC', created_at: now, content: 'read ok' },
  ];
  fs.writeFileSync(
    path.join(logDir, 'transcript.jsonl'),
    lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
  );

  try {
    // Mid-loop after tool results -> Agent is thinking, focusPaths holds src/index.ts, activeSearchDirs holds src
    const thinkingSnap = buildFiletreeSnapshot(
      { sessionId: convId, workspaceRoot: ws, dataDir },
      [{ surface: 'antigravity', dir: brain }],
    );
    assert.equal(thinkingSnap.agentRunning, true);
    assert.equal(thinkingSnap.rightNow.mode, 'thinking');
    assert.deepEqual(thinkingSnap.focusPaths, ['src/index.ts']);
    assert.deepEqual(thinkingSnap.activeSearchDirs, ['src']);
    // grep_search must NOT pollute touched files list
    assert.equal(thinkingSnap.touched.length, 1);
    assert.equal(thinkingSnap.touched[0].relPath, 'src/index.ts');

    // Write authoritative Stop hook state -> immediately Done and focus cleared
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'live-state.json'),
      JSON.stringify({
        updatedAt: new Date(Date.now() + 2000).toISOString(),
        conversationId: convId,
        hookEventName: 'Stop',
        convStatus: {
          [convId]: { state: 'stopped', event: 'Stop', updatedAt: new Date(Date.now() + 2000).toISOString() },
        },
      }),
    );

    const stoppedSnap = buildFiletreeSnapshot(
      { sessionId: convId, workspaceRoot: ws, dataDir },
      [{ surface: 'antigravity', dir: brain }],
    );
    assert.equal(stoppedSnap.agentRunning, false);
    assert.equal(stoppedSnap.rightNow.mode, 'done');
    assert.deepEqual(stoppedSnap.focusPaths, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
