/**
 * SessionStore outside VS Code: a small stand-in for the few vscode APIs it uses. Each test gets
 * its own CLAUDE_CONFIG_DIR and workspace folder, and a fresh store — as after a reload.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { encodeProjectPath } from '../core/paths';

class EventEmitter<T> {
  private listeners: ((e: T) => void)[] = [];
  event = (l: (e: T) => void) => {
    this.listeners.push(l);
    return { dispose: () => (this.listeners = this.listeners.filter((x) => x !== l)) };
  };
  fire(e: T): void {
    for (const l of this.listeners) l(e);
  }
  dispose(): void {
    this.listeners = [];
  }
}
/** sessionTree.* settings of the current test (reset by setup); missing = the default. */
let settings: Record<string, unknown> = {};
const vscodeStub = {
  EventEmitter,
  workspace: {
    workspaceFolders: [] as { uri: { scheme: string; fsPath: string } }[],
    getConfiguration: () => ({ get: <T>(key: string, fallback: T) => (key in settings ? (settings[key] as T) : fallback) }),
  },
};
const load = (Module as any)._load;
(Module as any)._load = function (request: string, ...rest: unknown[]) {
  return request === 'vscode' ? vscodeStub : load.call(this, request, ...rest);
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { SessionStore } = require('../store') as typeof import('../store');

const SID = '11111111-2222-4333-8444-555555555555';
const DAY = 24 * 3600_000;

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-store-'));
  const home = path.join(root, 'claude');
  const folder = path.join(root, 'ws');
  fs.mkdirSync(folder, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = home;
  settings = {};
  vscodeStub.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: folder } }];
  const proj = path.join(home, 'projects', encodeProjectPath(folder));
  const state = path.join(home, 'session-tree', 'state');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  const touch = (f: string, at: number) => fs.utimesSync(f, at / 1000, at / 1000);
  const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const session = (at: number, extra: unknown[] = []) => {
    const f = path.join(proj, `${SID}.jsonl`);
    const ts = new Date(at).toISOString();
    fs.writeFileSync(f, jsonl([{ type: 'user', timestamp: ts, message: { role: 'user', content: 'Work' } }, { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Agent', input: {} }] } }, ...extra]));
    touch(f, at);
  };
  const agent = (folderPath: string, id: string, meta: Record<string, unknown>, at: number) => {
    fs.mkdirSync(folderPath, { recursive: true });
    const m = path.join(folderPath, `agent-${id}.meta.json`);
    const t = path.join(folderPath, `agent-${id}.jsonl`);
    fs.writeFileSync(m, JSON.stringify(meta));
    fs.writeFileSync(t, jsonl([{ type: 'user', isMeta: true, message: { content: 'go' } }, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } }]));
    touch(m, at);
    touch(t, at);
    return t;
  };
  const store = () => {
    const ctx = { workspaceState: { get: () => undefined, update: () => Promise.resolve() } };
    const s = new SessionStore(ctx as any);
    s.computeProjectDirs();
    return s;
  };
  return { root, proj, state, touch, session, agent, store, sub: path.join(proj, SID, 'subagents') };
}

test('store: a fresh store sees the end of a killed workflow run and a task notification', () => {
  const e = setup();
  const now = Date.now();
  const lastAt = now - 60_000; // finished ones stay listed for 3 minutes
  const ts = new Date(lastAt + 2000).toISOString();
  e.session(lastAt, [{ type: 'user', timestamp: ts, origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification><task-id>b1</task-id><status>killed</status></task-notification>' } }]);
  e.agent(e.sub, 'b1', { agentType: 'general-purpose', description: 'bg', requestShape: 'background' }, lastAt);
  e.agent(path.join(e.sub, 'workflows', 'wf_1'), 'w1', { agentType: 'workflow-subagent', description: 'review', inWorkflowRun: true }, lastAt);
  const s = e.store();
  s.refresh();
  const by = () => new Map(s.get(SID)!.agents.map((a) => [a.id, a.status]));
  assert.equal(by().get('b1'), 'done');
  assert.equal(by().get('w1'), 'running', 'its run goes on');
  const runFile = path.join(e.proj, SID, 'workflows', 'wf_1.json');
  fs.mkdirSync(path.dirname(runFile), { recursive: true });
  fs.writeFileSync(runFile, '{"status":"killed"}');
  e.touch(runFile, lastAt + 1000);
  s.refresh();
  assert.equal(by().get('w1'), 'done');
  s.dispose();
});

test('store: a fresh store finds an agent moved to the background and a task notification far back in the session', () => {
  const e = setup();
  const now = Date.now();
  const ts = (at: number) => new Date(at).toISOString();
  const filler = Array.from({ length: 300 }, (_, i) => ({ type: 'assistant', timestamp: ts(now - 3 * 60_000), message: { role: 'assistant', content: [{ type: 'tool_use', id: `r${i}`, name: 'Read', input: { file_path: 'x'.repeat(1000) } }] } }));
  e.session(now - 60_000, [
    { type: 'user', timestamp: ts(now - 9 * 60_000), toolUseResult: { status: 'async_launched', agentId: 'f1' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'moved' }] } },
    { type: 'user', timestamp: ts(now - 8 * 60_000), origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification><task-id>k1</task-id><status>killed</status></task-notification>' } },
    ...filler,
  ]);
  assert.ok(fs.statSync(path.join(e.proj, `${SID}.jsonl`)).size > 300 * 1024, 'both lines are out of the tail the session list reads');
  // the session's own turn ended after both agents last wrote
  fs.writeFileSync(path.join(e.state, `${SID}.json`), JSON.stringify({ session_id: SID, hook_event_name: 'Stop' }));
  e.touch(path.join(e.state, `${SID}.json`), now - 60_000);
  e.agent(e.sub, 'f1', { agentType: 'general-purpose', description: 'moved', requestShape: 'foreground', spawnDepth: 1 }, now - 4 * 60_000);
  e.agent(e.sub, 'k1', { agentType: 'general-purpose', description: 'killed', requestShape: 'background' }, now - 8.5 * 60_000);
  const s = e.store();
  s.refresh();
  const by = new Map(s.get(SID)!.agents.map((a) => [a.id, a.status]));
  assert.equal(by.get('f1'), 'running', "moved to the background: the session's Stop does not end it");
  assert.equal(by.get('k1') ?? 'done', 'done', 'killed: ended by the notification');
  assert.notEqual(by.get('k1'), 'running');
  s.dispose();
});

test('store: an agent of a session idle for hours is found after a reload by its transcript writes', () => {
  const e = setup();
  const now = Date.now();
  e.session(now - 5 * 3600_000);
  const t = e.agent(e.sub, 'l1', { agentType: 'general-purpose', description: 'long', requestShape: 'background' }, now - 5 * 3600_000);
  e.touch(e.sub, now - 5 * 3600_000);
  e.touch(t, now - 60_000);
  const s = e.store();
  s.refresh();
  assert.deepEqual(
    s.get(SID)!.agents.map((a) => [a.id, a.status]),
    [['l1', 'running']],
  );
  s.dispose();
});

test("store: temp files of killed hooks go after 10 minutes; an empty agents folder goes after a day", () => {
  const e = setup();
  const now = Date.now();
  const agents = path.join(e.state, `${SID}.agents`);
  fs.mkdirSync(agents, { recursive: true });
  const old1 = path.join(e.state, `${SID}.123.tmp`);
  const old2 = path.join(agents, 'a1.456.tmp');
  const fresh = path.join(e.state, `${SID}.789.tmp`);
  for (const f of [old1, old2, fresh]) fs.writeFileSync(f, '{}');
  e.touch(old1, now - 11 * 60_000);
  e.touch(old2, now - 11 * 60_000);
  e.touch(fresh, now - 60_000);
  const s = e.store();
  s.refresh();
  assert.ok(!fs.existsSync(old1) && !fs.existsSync(old2), 'old temp files removed');
  assert.ok(fs.existsSync(fresh), 'a hook may be writing this one');
  // now empty, but changed a moment ago: kept (the hook's mkdir -p does not touch an existing folder)
  assert.ok(fs.existsSync(agents));
  e.touch(agents, now - DAY - 60_000);
  s.refresh();
  assert.ok(!fs.existsSync(agents), 'empty for over a day: removed');
  fs.mkdirSync(agents);
  e.touch(agents, now - 2 * 60_000);
  s.refresh();
  assert.ok(fs.existsSync(agents), 'empty for two minutes: kept');
  s.dispose();
});

test('store: a watched folder that is removed loses its watcher, so the folder made again is watched anew', () => {
  const e = setup();
  const now = Date.now();
  e.session(now - 60_000);
  const agents = path.join(e.state, `${SID}.agents`);
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, 'a1.json'), JSON.stringify({ session_id: SID, agent_id: 'a1', hook_event_name: 'PreToolUse', tool_name: 'Bash' }));
  const s = e.store();
  s.refresh();
  const watchers: Map<string, fs.FSWatcher> = (s as any).watchers;
  const w = watchers.get(agents);
  assert.ok(w, 'the agents folder is watched');
  // what Linux reports when the watched folder itself goes (ext4 may give the new one the same inode)
  w!.emit('change', 'rename', path.basename(agents));
  assert.ok(!watchers.has(agents), 'the dead watcher is dropped');
  s.refresh();
  assert.ok(watchers.get(agents) && watchers.get(agents) !== w, 'watched again');
  // a file of another name inside it does not drop the watcher
  watchers.get(agents)!.emit('change', 'rename', 'a2.json');
  assert.ok(watchers.has(agents));
  s.dispose();
});

test('store: on start, files the hook wrote before 0.6.3 are made private', { skip: process.platform === 'win32' }, () => {
  const e = setup();
  const parent = path.dirname(e.state);
  const agents = path.join(e.state, `${SID}.agents`);
  fs.mkdirSync(agents, { recursive: true });
  const sessionFile = path.join(e.state, `${SID}.json`);
  const agentFile = path.join(agents, 'a1.json');
  fs.writeFileSync(sessionFile, '{}');
  fs.writeFileSync(agentFile, '{}');
  for (const d of [parent, e.state, agents]) fs.chmodSync(d, 0o755);
  for (const f of [sessionFile, agentFile]) fs.chmodSync(f, 0o644);
  const s = e.store();
  s.start();
  s.dispose();
  const mode = (p: string) => fs.statSync(p).mode & 0o777;
  for (const d of [e.state, agents]) assert.equal(mode(d), 0o700, d);
  for (const f of [sessionFile, agentFile]) assert.equal(mode(f), 0o600, f);
});

test('store: an agent out of view after an hour of quiet shows again in the same window when it goes on', () => {
  const e = setup();
  const now = Date.now();
  e.session(now - 90 * 60_000);
  const t = e.agent(e.sub, 'q1', { agentType: 'general-purpose', description: 'long build', requestShape: 'background' }, now - 70 * 60_000);
  const s = e.store();
  s.refresh();
  assert.deepEqual(s.get(SID)!.agents, [], 'quiet for over an hour: out of view');
  fs.appendFileSync(t, JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'done' }] } }) + '\n');
  (s as any).agentIndex.get(SID).transcriptScanAt = 0; // a minute later
  s.refresh();
  assert.deepEqual(
    s.get(SID)!.agents.map((a) => [a.id, a.status]),
    [['q1', 'running']],
  );
  s.dispose();
});

test('store: a workflow agent of a session quiet for hours is found after a reload by its transcript writes', () => {
  const e = setup();
  const now = Date.now();
  e.session(now - 4 * 3600_000);
  const run = path.join(e.sub, 'workflows', 'wf_1');
  const t = e.agent(run, 'w1', { agentType: 'workflow-subagent', description: 'phase', inWorkflowRun: true }, now - 20 * 60_000);
  for (const d of [run, path.dirname(run), e.sub]) e.touch(d, now - 20 * 60_000);
  e.touch(t, now - 5000);
  const s = e.store();
  s.refresh();
  assert.deepEqual(s.get(SID)!.agents.map((a) => [a.id, a.status]), [['w1', 'running']]);
  s.dispose();
});

test('store: in a quiet stretch after a reload, an agent that writes again is listed within a minute', () => {
  const e = setup();
  const realNow = Date.now;
  const now = realNow();
  try {
    e.session(now - 4 * 3600_000);
    const run = path.join(e.sub, 'workflows', 'wf_1');
    const t = e.agent(run, 'w1', { agentType: 'workflow-subagent', description: 'phase', inWorkflowRun: true }, now - 30 * 60_000);
    for (const d of [run, path.dirname(run), e.sub]) e.touch(d, now - 30 * 60_000);
    e.touch(t, now - 15 * 60_000); // inside a long command: nothing written for 15 min
    const s = e.store();
    s.refresh();
    assert.deepEqual(s.get(SID)!.agents, [], 'silent for 15 min: not found yet');
    Date.now = () => now + 61_000;
    e.touch(t, now + 60_000); // the command returned, the agent writes again
    s.refresh();
    assert.deepEqual(s.get(SID)!.agents.map((a) => [a.id, a.status]), [['w1', 'running']]);
    s.dispose();
  } finally {
    Date.now = realNow;
  }
});

test('store: a background agent killed when its session ended stays done after the session resumes', () => {
  const e = setup();
  const now = Date.now();
  e.session(now - 30_000);
  e.agent(e.sub, 'b1', { agentType: 'general-purpose', description: 'bg', requestShape: 'background' }, now - 4 * 60_000);
  const hook = (event: string, at: number) => {
    const f = path.join(e.state, `${SID}.json`);
    fs.writeFileSync(f, JSON.stringify({ session_id: SID, hook_event_name: event }));
    e.touch(f, at);
  };
  hook('SessionEnd', now - 3 * 60_000);
  const s = e.store();
  s.refresh();
  const status = () => s.get(SID)!.agents.find((a) => a.id === 'b1')?.status ?? 'done';
  assert.equal(status(), 'done', 'the session ended');
  hook('Stop', now - 30_000); // resumed, a new turn ended; the agent wrote nothing since
  s.refresh();
  assert.equal(status(), 'done', 'it died with the old process');
  s.dispose();
});

test('store: an agent waiting for permission stays listed while the user is away for hours', () => {
  const e = setup();
  const now = Date.now();
  e.session(now - 3 * 3600_000);
  const t = e.agent(e.sub, 'p1', { agentType: 'general-purpose', description: 'asks', requestShape: 'background' }, now - 3 * 3600_000);
  e.touch(e.sub, now - 3 * 3600_000);
  const agents = path.join(e.state, `${SID}.agents`);
  fs.mkdirSync(agents, { recursive: true });
  const ev = path.join(agents, 'p1.json');
  fs.writeFileSync(ev, JSON.stringify({ session_id: SID, agent_id: 'p1', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } }));
  fs.writeFileSync(path.join(agents, 'p1.ask'), '');
  for (const f of [ev, path.join(agents, 'p1.ask'), agents, t]) e.touch(f, now - 3 * 3600_000);
  const s = e.store();
  s.refresh();
  assert.deepEqual(s.get(SID)!.agents.map((a) => [a.id, a.status]), [['p1', 'waiting']]);
  assert.ok(fs.existsSync(ev), 'its hook file is kept up to a day');
  s.dispose();
});

test('store: without hooks, a found agent of a session quiet for hours shows "no signal" when it goes silent', () => {
  const e = setup();
  const realNow = Date.now;
  const now = realNow();
  try {
    e.session(now - 5 * 3600_000);
    const t = e.agent(e.sub, 'l1', { agentType: 'general-purpose', description: 'long', requestShape: 'background' }, now - 5 * 3600_000);
    e.touch(e.sub, now - 5 * 3600_000);
    e.touch(t, now - 60_000);
    const s = e.store();
    s.refresh();
    assert.deepEqual(s.get(SID)!.agents.map((a) => [a.id, a.status]), [['l1', 'running']]);
    Date.now = () => now + 21 * 60_000; // a long think or tool: nothing written for 22 minutes
    s.refresh();
    assert.deepEqual(s.get(SID)!.agents.map((a) => [a.id, a.status]), [['l1', 'stale']]);
    s.dispose();
  } finally {
    Date.now = realNow;
  }
});

/** An extension context with workspace storage, as VS Code gives it to an extension of this id. */
function carryCtx(hashDir: string, id: string, mem = new Map<string, unknown>()) {
  return {
    mem,
    ctx: {
      extension: { id },
      storageUri: { scheme: 'file', fsPath: path.join(hashDir, id) },
      workspaceState: { get: (k: string) => mem.get(k), update: (k: string, v: unknown) => (mem.set(k, v), Promise.resolve()) },
    },
  };
}
const OLD_ID = 'local-dev.session-tree-for-claude-code';
const NEW_ID = 'maciekv.session-tree-for-claude-code';
const copyOf = (hashDir: string, id: string) => JSON.parse(fs.readFileSync(path.join(hashDir, id, 'tree.json'), 'utf8'));

test('store: folders and labels move from the .vsix id to the Marketplace id', () => {
  setup();
  const hash = fs.mkdtempSync(path.join(os.tmpdir(), 'st-ws-'));
  // the .vsix copy: a folder, a placed and labelled session; its copy is written on start
  const old = carryCtx(hash, OLD_ID);
  const a = new SessionStore(old.ctx as any);
  a.start();
  const work = 'f-work';
  a.state.folders[work] = { name: 'Work', parent: null };
  a.state.placement[SID] = work;
  a.state.labels[SID] = 'progress';
  a.persist();
  a.dispose(); // a pending copy is written when the window closes
  assert.equal(copyOf(hash, OLD_ID).placement[SID], work);
  assert.equal(old.mem.get('sessionTree.carried.v1'), 'own', 'its own tree: nothing to carry over later');

  // the Marketplace copy starts with them, and keeps them
  const now = carryCtx(hash, NEW_ID);
  const b = new SessionStore(now.ctx as any);
  assert.equal(b.carriedFrom, OLD_ID);
  assert.equal(b.state.folders[work]?.name, 'Work');
  assert.equal(b.state.labels[SID], 'progress');
  assert.deepEqual((now.mem.get('sessionTree.state.v1') as any).placement, { [SID]: work }, 'stored under the new id at once');
  assert.equal(now.mem.get('sessionTree.carried.v1'), OLD_ID);
  b.dispose();

  // emptied on purpose later: the old copy does not come back
  const again = new SessionStore(carryCtx(hash, NEW_ID, now.mem).ctx as any);
  delete again.state.folders[work];
  delete again.state.placement[SID];
  delete again.state.labels[SID];
  again.persist();
  again.dispose();
  const third = new SessionStore(carryCtx(hash, NEW_ID, now.mem).ctx as any);
  assert.equal(third.carriedFrom, undefined);
  assert.deepEqual(third.state.folders, {});
  third.dispose();
});

test('store: a tree of its own is never replaced, and an empty one waits for the earlier copy', () => {
  setup();
  const hash = fs.mkdtempSync(path.join(os.tmpdir(), 'st-ws-'));
  // the Marketplace copy started first, the .vsix one had not written its copy yet: nothing to take
  const now = carryCtx(hash, NEW_ID);
  const b = new SessionStore(now.ctx as any);
  b.start();
  b.state.seen[SID] = Date.now(); // seen / collapsed only: still no tree of its own
  b.persist();
  b.dispose();
  assert.equal(b.carriedFrom, undefined);
  assert.equal(now.mem.get('sessionTree.carried.v1'), undefined);

  // a .vsix copy with no tree in this workspace (only "seen") is not taken: it would block the real one
  const blank = new SessionStore(carryCtx(hash, OLD_ID, new Map([['sessionTree.state.v1', { v: 2, seen: { [SID]: 1 } }]])).ctx as any);
  blank.start();
  blank.dispose();
  const still = new SessionStore(carryCtx(hash, NEW_ID, now.mem).ctx as any);
  assert.equal(still.carriedFrom, undefined);
  assert.equal(now.mem.get('sessionTree.carried.v1'), undefined);
  still.dispose();

  // the .vsix copy writes it in the meantime → taken on the next start
  const old = carryCtx(hash, OLD_ID, new Map([['sessionTree.state.v1', { v: 2, folders: { f: { name: 'Old', parent: null } } }]]));
  const a = new SessionStore(old.ctx as any);
  a.start();
  a.dispose();
  const next = new SessionStore(carryCtx(hash, NEW_ID, now.mem).ctx as any);
  assert.equal(next.carriedFrom, OLD_ID);
  assert.equal(next.state.folders.f?.name, 'Old');
  next.dispose();

  // a folder made under the new id first: the earlier copy is left alone
  const mine = carryCtx(hash, NEW_ID, new Map([['sessionTree.state.v1', { v: 2, folders: { m: { name: 'Mine', parent: null } } }]]));
  const c = new SessionStore(mine.ctx as any);
  assert.equal(c.carriedFrom, undefined);
  assert.deepEqual(Object.keys(c.state.folders), ['m']);
  assert.equal(mine.mem.get('sessionTree.carried.v1'), 'own');
  c.dispose();
});

test('store: no workspace storage (no folder open) → no copy, nothing carried', () => {
  setup();
  const mem = new Map<string, unknown>();
  const ctx = { extension: { id: NEW_ID }, workspaceState: { get: (k: string) => mem.get(k), update: (k: string, v: unknown) => (mem.set(k, v), Promise.resolve()) } };
  const s = new SessionStore(ctx as any);
  s.start();
  s.persist();
  s.dispose();
  assert.equal(s.carriedFrom, undefined);
  assert.equal(s.storageDir(), undefined);
});

test('store: what a session does comes with its kind; the reply of a finished one counts only with the second line', () => {
  const e = setup();
  const now = Date.now();
  const transcript = path.join(e.proj, `${SID}.jsonl`);
  const ts = new Date(now - 60_000).toISOString();
  const write = (reply: string) => {
    fs.writeFileSync(
      transcript,
      [
        { type: 'user', timestamp: ts, message: { role: 'user', content: 'Check the form' } },
        { type: 'assistant', timestamp: ts, gitBranch: 'main', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );
    e.touch(transcript, now - 60_000);
  };
  write('First answer');
  const event = path.join(e.state, `${SID}.json`);
  const hook = (payload: Record<string, unknown>, at: number) => {
    fs.writeFileSync(event, JSON.stringify({ session_id: SID, transcript_path: transcript, ...payload }));
    e.touch(event, at);
  };
  hook({ hook_event_name: 'PermissionRequest', tool_name: 'Write', tool_input: { file_path: '/x/.env' } }, now - 30_000);
  const s = e.store();
  s.refresh();
  assert.equal(s.get(SID)?.action, 'Allow? Write .env');
  assert.equal(s.get(SID)?.actionKind, 'permission');
  // the notification that follows names only the tool: the request's line and kind stay
  hook({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Write' }, now - 20_000);
  s.refresh();
  assert.deepEqual([s.get(SID)?.action, s.get(SID)?.actionKind], ['Allow? Write .env', 'permission']);
  hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test', description: 'Run the tests' } }, now - 10_000);
  s.refresh();
  assert.deepEqual([s.get(SID)?.status, s.get(SID)?.action, s.get(SID)?.actionKind], ['running', 'Run the tests', 'shell']);
  // the turn ends: no action, no kind
  hook({ hook_event_name: 'Stop' }, now - 5_000);
  s.refresh();
  assert.deepEqual([s.get(SID)?.status, s.get(SID)?.action, s.get(SID)?.actionKind], ['done', undefined, undefined]);
  let fired = 0;
  s.onDidChange(() => fired++);
  write('Second answer');
  s.refresh();
  assert.equal(fired, 0, 'without the second line nothing shows the reply');
  settings.showSecondLine = true;
  s.refresh(); // the setting itself changes what counts (the extension refreshes on it)
  fired = 0;
  write('Third answer');
  s.refresh();
  assert.equal(s.get(SID)?.resume?.lastReply, 'Third answer');
  assert.equal(fired, 1, 'with it, the new reply of a finished session is a change');
  s.refresh();
  assert.equal(fired, 1, 'and only once');
  s.dispose();
});

test('store: no action and no kind with showSessionActivity off', () => {
  const e = setup();
  const now = Date.now();
  e.session(now - 60_000);
  fs.writeFileSync(path.join(e.state, `${SID}.json`), JSON.stringify({ session_id: SID, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: '/x/a.ts' } }));
  e.touch(path.join(e.state, `${SID}.json`), now - 10_000);
  settings.showSessionActivity = false;
  const s = e.store();
  s.refresh();
  assert.equal(s.get(SID)?.status, 'running');
  assert.deepEqual([s.get(SID)?.action, s.get(SID)?.actionKind], [undefined, undefined]);
  s.dispose();
});
