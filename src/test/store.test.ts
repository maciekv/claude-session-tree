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
import * as model from '../core/model';
import { attentionOrder } from '../core/attention';
import { encodeProjectPath, pathKey } from '../core/paths';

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
const { SessionStore, SORT_WINDOW_MS } = require('../store') as typeof import('../store');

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
  a.state.labelDefs.push({ id: 'progress', name: 'In progress', color: 'blue' }); // a default label of 0.14 it kept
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

test('store: a tree stored before 0.16 loses its unused default labels once — written back at once', () => {
  setup();
  const hash = fs.mkdtempSync(path.join(os.tmpdir(), 'st-ws-'));
  const mem = new Map<string, unknown>([['sessionTree.state.v1', { v: 2, labels: { [SID]: 'done' }, labelDefs: model.DEFAULT_LABELS }]]);
  const s = new SessionStore(carryCtx(hash, NEW_ID, mem).ctx as any);
  assert.deepEqual(s.state.labelDefs.map((l) => l.id), ['done'], 'the one a session has stays');
  const stored = mem.get('sessionTree.state.v1') as model.TreeState;
  assert.deepEqual([stored.labelDefs.map((l) => l.id), stored.defaultLabelsPruned], [['done'], true], 'written back, marked');
  // its session gets another label later: "Done" stays
  model.setLabel(s.state, SID, null);
  s.persist();
  s.dispose();
  const t = new SessionStore(carryCtx(hash, NEW_ID, mem).ctx as any);
  assert.deepEqual(t.state.labelDefs.map((l) => l.id), ['done'], 'not removed on a later load');
  t.dispose();
  // a tree of this version: nothing written on load
  let writes = 0;
  const fresh = carryCtx(hash, NEW_ID, new Map([['sessionTree.state.v1', JSON.parse(JSON.stringify(model.emptyState()))]]));
  const update = fresh.ctx.workspaceState.update;
  fresh.ctx.workspaceState.update = (k: string, v: unknown) => (writes++, update(k, v));
  new SessionStore(fresh.ctx as any).dispose();
  assert.equal(writes, 0);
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

test('store: a notification keeps only its own request\'s line; a question asked through the permission flow stays a question', () => {
  const e = setup();
  const now = Date.now();
  e.session(now - 60_000);
  const event = path.join(e.state, `${SID}.json`);
  const hook = (payload: Record<string, unknown>, at: number) => {
    fs.writeFileSync(event, JSON.stringify({ session_id: SID, ...payload }));
    e.touch(event, at);
  };
  const row = (s: InstanceType<typeof SessionStore>) => [s.get(SID)?.status, s.get(SID)?.action, s.get(SID)?.actionKind];
  const s = e.store();
  hook({ hook_event_name: 'PermissionRequest', tool_name: 'Write', tool_input: { file_path: '/x/.env' } }, now - 40_000);
  s.refresh();
  assert.deepEqual(row(s), ['waiting', 'Allow? Write .env', 'permission']);
  // approved; a later request (Bash) was not read in time — the notification about it is the latest event
  hook({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }, now - 30_000);
  s.refresh();
  assert.deepEqual(row(s), ['waiting', 'Allow? Bash', 'permission'], 'not the earlier request, which was answered');
  // a request of the same tool, but long ago: not the one the notification is about
  hook({ hook_event_name: 'PermissionRequest', tool_name: 'Write', tool_input: { file_path: '/x/.env' } }, now - 200_000);
  s.refresh();
  hook({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Write' }, now - 20_000);
  s.refresh();
  assert.deepEqual(row(s), ['waiting', 'Allow? Write', 'permission']);
  // a question: PreToolUse, then Claude Code's permission request for it, then its notification
  const question = { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which login?', header: 'Auth method' }] } };
  hook({ hook_event_name: 'PreToolUse', ...question }, now - 12_000);
  s.refresh();
  assert.deepEqual(row(s), ['waiting', 'Question: Auth method', 'question']);
  hook({ hook_event_name: 'PermissionRequest', ...question }, now - 11_000);
  s.refresh();
  assert.deepEqual(row(s), ['waiting', 'Question: Auth method', 'question'], 'not "Allow? AskUserQuestion"');
  hook({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use AskUserQuestion' }, now - 8_000);
  s.refresh();
  assert.deepEqual(row(s), ['waiting', 'Question: Auth method', 'question'], 'the header stays while it waits');
  hook({ hook_event_name: 'PermissionRequest', tool_name: 'ExitPlanMode', tool_input: { plan: 'x' } }, now - 5_000);
  s.refresh();
  assert.deepEqual(row(s), ['waiting', 'Plan to approve', 'plan']);
  s.dispose();
});

test('store: a notification that names an MCP tool as Claude Code shows it keeps the request\'s line', () => {
  const e = setup();
  const now = Date.now();
  e.session(now - 60_000);
  const event = path.join(e.state, `${SID}.json`);
  const hook = (payload: Record<string, unknown>, at: number) => {
    fs.writeFileSync(event, JSON.stringify({ session_id: SID, ...payload }));
    e.touch(event, at);
  };
  const row = (s: InstanceType<typeof SessionStore>) => [s.get(SID)?.status, s.get(SID)?.action, s.get(SID)?.actionKind];
  const notify = (tool: string, at: number) => hook({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: `Claude needs your permission to use ${tool}` }, at);
  const s = e.store();
  hook({ hook_event_name: 'PermissionRequest', tool_name: 'mcp__chrome-devtools__click', tool_input: { uid: '1_2' } }, now - 40_000);
  s.refresh();
  assert.deepEqual(row(s), ['waiting', 'Allow? chrome-devtools: click', 'permission']);
  // what Claude Code 2.1.336 sends 6 s later: the part after the last "__", capitalised
  notify('Click', now - 34_000);
  s.refresh();
  assert.deepEqual(row(s), ['waiting', 'Allow? chrome-devtools: click', 'permission'], 'the server stays in the line');
  // a name of more than one word
  hook({ hook_event_name: 'PermissionRequest', tool_name: 'mcp__issues__get_issue', tool_input: { id: 'X-1' } }, now - 30_000);
  s.refresh();
  notify('Get Issue', now - 24_000);
  s.refresh();
  assert.deepEqual(row(s), ['waiting', 'Allow? issues: get_issue', 'permission']);
  // a later request of another tool, not read in time: the notification's own line
  notify('Bash', now - 20_000);
  s.refresh();
  assert.deepEqual(row(s), ['waiting', 'Allow? Bash', 'permission']);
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

// ---------------------------------------------------------------------------------------------
// All projects (sessionTree.showAllProjects): the other projects' sessions, by the same rules

const OTHER = (n: number) => `22222222-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;

function allProjects() {
  const e = setup();
  const now = Date.now();
  const ownFolder = vscodeStub.workspace.workspaceFolders[0].uri.fsPath;
  const projects = path.join(path.dirname(e.proj));
  /** A project's transcript folder with sessions written `ago` ms ago. */
  const project = (cwd: string, sessions: { n: number; title: string; ago: number }[]) => {
    const dir = path.join(projects, encodeProjectPath(cwd));
    fs.mkdirSync(dir, { recursive: true });
    for (const s of sessions) {
      const f = path.join(dir, `${OTHER(s.n)}.jsonl`);
      const ts = new Date(now - s.ago).toISOString();
      fs.writeFileSync(
        f,
        [
          { type: 'user', cwd, timestamp: ts, message: { role: 'user', content: 'Do it' } },
          { type: 'ai-title', aiTitle: s.title },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
      );
      e.touch(f, now - s.ago);
    }
    return dir;
  };
  const hook = (dir: string, n: number, event: string, ago: number) => {
    const f = path.join(e.state, `${OTHER(n)}.json`);
    fs.writeFileSync(f, JSON.stringify({ session_id: OTHER(n), transcript_path: path.join(dir, `${OTHER(n)}.jsonl`), cwd: '/x', hook_event_name: event }));
    e.touch(f, now - ago);
  };
  const published: any[] = [];
  const source = {
    own: { key: `f:${ownFolder}`, hash: 'own', name: 'shop-app', folders: [], paths: [ownFolder] },
    published: () => published,
    publish: () => undefined,
  };
  const store = () => {
    const ctx = { workspaceState: { get: () => undefined, update: () => Promise.resolve() } };
    const s = new SessionStore(ctx as any, undefined, source as any);
    s.computeProjectDirs();
    s.setAllProjects(true); // not started: only the flag
    return s;
  };
  return { ...e, now, ownFolder, project, hook, published, source, store };
}

test('store, all projects: another project with a published file — its folders, labels, "seen"; no "Older"', () => {
  const e = allProjects();
  const cwd = path.join(e.root, 'billing-service');
  const dir = e.project(cwd, [
    { n: 1, title: 'Fix invoices', ago: 60_000 },
    { n: 2, title: 'Old idea', ago: 30 * DAY },
    { n: 3, title: 'Archived in a folder', ago: 30 * DAY },
    { n: 4, title: 'Finished, seen', ago: 120_000 },
  ]);
  e.hook(dir, 1, 'PermissionRequest', 10_000);
  e.hook(dir, 4, 'Stop', 100_000);
  const state = model.emptyState();
  state.folders.fb = { name: 'Backlog', parent: null };
  state.placement[OTHER(3)] = 'fb';
  state.labelDefs = model.DEFAULT_LABELS.map((l) => ({ ...l }));
  model.setLabel(state, OTHER(1), 'review');
  state.seen[OTHER(4)] = e.now;
  e.published.push({ v: 1, key: `f:${cwd}`, name: 'billing-service', folders: [`file://${cwd}`], paths: [cwd], dirs: [path.basename(dir)], state, at: 1, open: false });
  const s = e.store();
  s.refresh();
  assert.equal(s.others().length, 1);
  const p = s.others()[0];
  assert.equal(p.name, 'billing-service');
  assert.equal(p.published, true);
  assert.deepEqual([...p.sessions.keys()].sort(), [OTHER(1), OTHER(3), OTHER(4)], 'no "Older": the old loose session is left out, the one in a folder stays');
  assert.equal(p.sessions.get(OTHER(1))?.status, 'waiting');
  assert.equal(p.sessions.get(OTHER(1))?.label?.name, 'In review');
  assert.equal(p.sessions.get(OTHER(3))?.folderId, 'fb');
  assert.equal(p.sessions.get(OTHER(4))?.status, 'idle', 'seen in its window');
  assert.deepEqual(p.target, { uri: `file://${cwd}` });
  assert.equal(s.get(OTHER(1)), undefined, "not one of this window's sessions");
  assert.equal(s.lookup(OTHER(1))?.title, 'Fix invoices');
  assert.equal(s.projectOf(OTHER(1)), p);
  assert.deepEqual(s.counts(), { running: 0, waiting: 1, done: 0 }, 'counters cover the whole tree');
  s.setAllProjects(false);
  assert.deepEqual(s.others(), []);
  assert.deepEqual(s.counts(), { running: 0, waiting: 0, done: 0 }, 'off: this window only');
  s.dispose();
});

test('store, all projects: a project that published nothing is named after its cwd; a finished session there is not "new"', () => {
  const e = allProjects();
  const cwd = path.join(e.root, 'docs-site');
  const dir = e.project(cwd, [
    { n: 5, title: 'Write the guide', ago: 60_000 },
    { n: 6, title: 'Asks', ago: 60_000 },
  ]);
  e.hook(dir, 5, 'Stop', 30_000);
  e.hook(dir, 6, 'PermissionRequest', 10_000);
  const s = e.store();
  s.refresh();
  const p = s.others()[0];
  assert.equal(p.name, 'docs-site');
  assert.equal(p.published, false);
  assert.deepEqual(p.paths, [cwd]);
  assert.deepEqual(p.target, { path: cwd });
  assert.equal(p.sessions.get(OTHER(5))?.status, 'idle', 'nothing known about what was seen there');
  assert.equal(p.sessions.get(OTHER(6))?.status, 'waiting');
  s.dispose();
});

test('store, all projects: only projects with recent activity or something going on; never this window\'s sessions twice', () => {
  const e = allProjects();
  const quiet = e.project(path.join(e.root, 'quiet'), [{ n: 7, title: 'Long ago', ago: 30 * DAY }]);
  const waiting = e.project(path.join(e.root, 'still-waiting'), [{ n: 8, title: 'Waits', ago: 30 * DAY }]);
  e.hook(waiting, 8, 'PermissionRequest', 20 * DAY);
  // this window's own folder, under another name too (a cwd open here)
  e.project(e.ownFolder, [{ n: 9, title: 'Mine', ago: 60_000 }]);
  const s = e.store();
  s.refresh();
  assert.deepEqual(s.others().map((p) => p.name), ['still-waiting'], 'the quiet one is not listed; one waiting for weeks is');
  assert.equal(s.get(OTHER(9))?.title, 'Mine');
  assert.equal(s.projectOf(OTHER(9)), undefined);
  assert.ok(quiet);
  s.dispose();
});

test('store, all projects: a session opened from here counts as seen at once; a new hook event shows without waiting for the 20 s listing', () => {
  const e = allProjects();
  const cwd = path.join(e.root, 'api-gateway');
  const dir = e.project(cwd, [{ n: 10, title: 'Ship it', ago: 60_000 }]);
  e.hook(dir, 10, 'Stop', 30_000);
  e.published.push({ v: 1, key: `f:${cwd}`, name: 'api-gateway', folders: [], paths: [cwd], dirs: [path.basename(dir)], state: model.emptyState(), at: 1, open: true });
  const s = e.store();
  s.refresh();
  assert.equal(s.lookup(OTHER(10))?.status, 'done', 'finished, not seen yet in its window');
  let fired = 0;
  s.onDidChange(() => fired++);
  s.markSeenElsewhere(OTHER(10));
  assert.equal(s.lookup(OTHER(10))?.status, 'idle');
  assert.equal(fired, 1);
  // its next prompt: working at the next refresh (a hook event, not the tick)
  e.hook(dir, 10, 'UserPromptSubmit', 0);
  s.refresh();
  assert.equal(s.lookup(OTHER(10))?.status, 'running');
  // a session that started since the last listing shows with its first event
  e.project(cwd, [{ n: 11, title: 'Brand new there', ago: 1000 }]);
  e.hook(dir, 11, 'UserPromptSubmit', 0);
  s.refresh();
  assert.equal(s.lookup(OTHER(11))?.title, 'Brand new there');
  // so does a project whose transcript folder did not exist at the last listing (no 20 s wait)
  const fresh = e.project(path.join(e.root, 'edge-proxy'), [{ n: 12, title: 'Cache headers', ago: 1000 }]);
  s.refresh();
  assert.equal(s.lookup(OTHER(12)), undefined, 'without a hook event: found at the next listing');
  e.hook(fresh, 12, 'UserPromptSubmit', 0);
  s.refresh();
  assert.equal(s.lookup(OTHER(12))?.status, 'running', 'its first hook event lists it at once');
  assert.ok(s.others().some((p) => p.name === 'edge-proxy'));
  s.dispose();
});

test('store, all projects: a transcript that cannot show is not read (a project\'s old loose sessions)', () => {
  const e = allProjects();
  const cwd = path.join(e.root, 'billing-service');
  const dir = e.project(cwd, [
    { n: 20, title: 'Now', ago: 60_000 },
    { n: 21, title: 'Old, loose', ago: 30 * DAY },
    { n: 22, title: 'Old, in a folder', ago: 30 * DAY },
    { n: 23, title: 'Old, waiting', ago: 30 * DAY },
    { n: 24, title: 'Old, finished and seen', ago: 30 * DAY },
  ]);
  e.hook(dir, 23, 'PermissionRequest', 20 * DAY);
  e.hook(dir, 24, 'Stop', 20 * DAY);
  const state = model.emptyState();
  state.folders.fb = { name: 'Backlog', parent: null };
  state.placement[OTHER(22)] = 'fb';
  state.seen[OTHER(24)] = e.now;
  e.published.push({ v: 1, key: `f:${cwd}`, name: 'billing-service', folders: [`file://${cwd}`], paths: [cwd], dirs: [path.basename(dir)], state, at: 1, open: false });
  // a project that published nothing: named from its newest transcripts, the old ones are not read
  const docs = path.join(e.root, 'docs-site');
  const docsDir = e.project(docs, [{ n: 30, title: 'Guide', ago: 60_000 }, ...Array.from({ length: 8 }, (_, i) => ({ n: 31 + i, title: `Old ${i}`, ago: (40 + i) * DAY }))]);
  const s = e.store();
  const read: string[] = [];
  const cache = (s as any).transcripts;
  const realRead = cache.read.bind(cache);
  cache.read = (file: string) => {
    read.push(path.basename(file, '.jsonl'));
    return realRead(file);
  };
  s.refresh();
  const billing = s.others().find((p) => p.name === 'billing-service')!;
  assert.deepEqual([...billing.sessions.keys()].sort(), [OTHER(20), OTHER(22), OTHER(23)], 'what shows: as before');
  assert.equal(billing.sessions.get(OTHER(23))?.status, 'waiting');
  assert.ok(!read.includes(OTHER(21)), 'an old loose session is not read');
  assert.ok(!read.includes(OTHER(24)), 'nor one finished and seen long ago');
  for (const n of [20, 22, 23]) assert.ok(read.includes(OTHER(n)), `read: ${n}`);
  const docsProject = s.others().find((p) => p.name === 'docs-site')!;
  assert.deepEqual([...docsProject.sessions.keys()], [OTHER(30)]);
  assert.ok(read.filter((id) => fs.existsSync(path.join(docsDir, `${id}.jsonl`))).length <= 1, `only the newest transcript of docs-site: ${read.join(', ')}`);
  // nothing changed: no change event (a refresh that is not one redraws rows)
  let fired = 0;
  s.onDidChange(() => fired++);
  s.refresh();
  (s as any).othersListedAt = 0; // the next one lists the folders again, as the 20 s tick does
  s.refresh();
  assert.equal(fired, 0, 'no change on a refresh, nor on a full listing');
  // the old loose one gets a hook event (a prompt): read and shown at once
  read.length = 0;
  e.hook(dir, 21, 'UserPromptSubmit', 0);
  s.refresh();
  assert.equal(s.lookup(OTHER(21))?.status, 'running');
  assert.ok(read.includes(OTHER(21)));
  s.dispose();
});

test('store, all projects: a folder belongs to the window that has it open, not to an old copy of a closed one', () => {
  const e = allProjects();
  const cwd = path.join(e.root, 'billing-service');
  const lib = path.join(e.root, 'billing-lib');
  const dir = e.project(cwd, [{ n: 40, title: 'Fix invoices', ago: 60_000 }]);
  e.hook(dir, 40, 'Stop', 30_000);
  // billing-service was once open on its own (that window is closed); now it is in the open workspace "billing"
  const closed = model.emptyState();
  closed.folders.fo = { name: 'Old folder', parent: null };
  closed.placement[OTHER(40)] = 'fo';
  const open = model.emptyState();
  open.folders.fn = { name: 'Current folder', parent: null };
  open.placement[OTHER(40)] = 'fn';
  open.seen[OTHER(40)] = e.now;
  const ws = path.join(e.root, 'billing.code-workspace');
  e.published.push({ v: 1, key: `f:${cwd}`, name: 'billing-service', folders: [`file://${cwd}`], paths: [cwd], dirs: [path.basename(dir)], state: closed, at: e.now - DAY, open: false });
  e.published.push({ v: 1, key: `w:${ws}`, name: 'billing (Workspace)', workspaceFile: `file://${ws}`, folders: [`file://${cwd}`, `file://${lib}`], paths: [cwd, lib], dirs: [path.basename(dir), encodeProjectPath(lib)], state: open, at: e.now, open: true });
  const s = e.store();
  s.refresh();
  const p = s.projectOf(OTHER(40))!;
  assert.equal(p.key, `w:${ws}`, 'the open workspace');
  assert.equal(s.lookup(OTHER(40))?.folderId, 'fn', 'its folders');
  assert.equal(s.lookup(OTHER(40))?.status, 'idle', 'seen there');
  assert.deepEqual(p.target, { uri: `file://${ws}` }, 'a click shows that window, not a new one on the folder');
  s.dispose();
});

// ---------------------------------------------------------------------------------------------
// Mark as Read / Unread and Hide Session

const SID2 = '11111111-2222-4333-8444-666666666666';

/** A session of this window: a transcript whose last message is at `at`, a title, nothing else. */
function marks() {
  const e = setup();
  const transcript = (id: string, title: string, at: number, extra: unknown[] = []) => {
    const f = path.join(e.proj, `${id}.jsonl`);
    const ts = new Date(at).toISOString();
    const rows = [{ type: 'user', timestamp: ts, message: { role: 'user', content: 'Work' } }, { type: 'ai-title', aiTitle: title }, { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } }, ...extra];
    fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    e.touch(f, at);
    return f;
  };
  /** The hook's state file of a session (its latest event), written at `at`. */
  const hook = (id: string, event: string, at: number, extra: Record<string, unknown> = {}) => {
    const f = path.join(e.state, `${id}.json`);
    fs.writeFileSync(f, JSON.stringify({ session_id: id, transcript_path: path.join(e.proj, `${id}.jsonl`), cwd: '/x', hook_event_name: event, ...extra }));
    e.touch(f, at);
  };
  /** A sub-agent's hook file (state/<session>.agents/<agent>.json). */
  const agentHook = (id: string, agent: string, event: string, at: number) => {
    const f = path.join(e.state, `${id}.agents`, `${agent}.json`);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ session_id: id, agent_id: agent, agent_type: 'Explore', hook_event_name: event }));
    e.touch(f, at);
  };
  return { ...e, transcript, hook, agentHook };
}

test('store: Mark as Unread — a quiet session shows as finished, not seen yet, until it is seen', () => {
  const e = marks();
  const now = Date.now();
  e.transcript(SID, 'Quiet one', now - 120_000);
  e.hook(SID, 'Stop', now - 110_000);
  const s = e.store();
  s.state.seen[SID] = now - 100_000;
  s.refresh();
  assert.equal(s.get(SID)?.status, 'idle');
  let fired = 0;
  s.onDidChange(() => fired++);
  s.markUnread([SID]);
  const v = s.get(SID)!;
  assert.equal(v.status, 'done', 'the green check, as a finished session not seen yet');
  assert.ok(v.markedUnread && v.markedUnread >= now, 'when it was marked');
  assert.equal(s.state.unread[SID], v.markedUnread, 'kept in the tree state');
  assert.equal(fired, 1, 'the tree, the badge and the status bar follow');
  assert.deepEqual(s.counts(), { running: 0, waiting: 0, done: 1 });
  assert.deepEqual(attentionOrder(s.counted()), [SID], 'in the ⌥⌘J queue');
  // its tab already in front when it was marked: a change of the tree does not make it seen
  s.markSeenByTabLabel('Quiet one', false);
  assert.equal(s.get(SID)?.status, 'done');
  // its tab becoming active does
  s.markSeenByTabLabel('Quiet one', true);
  assert.equal(s.get(SID)?.status, 'idle');
  assert.equal(s.state.unread[SID], undefined, 'seen: the mark is gone');
  // Mark as Read, and opening it (markSeen)
  s.markUnread([SID]);
  assert.equal(s.get(SID)?.status, 'done');
  s.markRead([SID]);
  assert.deepEqual([s.get(SID)?.status, s.state.unread[SID]], ['idle', undefined]);
  s.markUnread([SID]);
  s.markSeen([SID]);
  assert.deepEqual([s.get(SID)?.status, s.state.unread[SID]], ['idle', undefined]);
  s.dispose();
});

test('store: Mark as Unread — a new hook event ends the mark (not the SessionStart of a reload, nor a SessionEnd); also a sub-agent\'s', () => {
  const e = marks();
  const now = Date.now();
  e.transcript(SID, 'Quiet one', now - 120_000);
  e.hook(SID, 'Stop', now - 110_000);
  const s = e.store();
  s.state.seen[SID] = now - 100_000;
  s.refresh();
  s.markUnread([SID]);
  s.state.unread[SID] = now - 90_000; // marked a while ago
  s.refresh();
  assert.equal(s.get(SID)?.status, 'done');
  // VS Code reloads, Claude Code restores the tab: SessionStart is no work
  e.hook(SID, 'SessionStart', now - 80_000);
  s.refresh();
  assert.equal(s.get(SID)?.status, 'done', 'still marked');
  assert.equal(s.state.unread[SID], now - 90_000);
  // its tab closed (or a terminal quit) without a prompt: SessionEnd is no work either
  e.hook(SID, 'SessionEnd', now - 75_000);
  s.refresh();
  assert.deepEqual([s.get(SID)?.status, s.state.unread[SID]], ['done', now - 90_000], 'still marked after a SessionEnd');
  // a prompt: the mark goes, the normal rules alone decide
  e.hook(SID, 'UserPromptSubmit', now - 70_000);
  s.refresh();
  assert.deepEqual([s.get(SID)?.status, s.get(SID)?.markedUnread, s.state.unread[SID]], ['running', undefined, undefined]);
  e.hook(SID, 'Stop', now - 60_000);
  s.refresh();
  assert.equal(s.get(SID)?.status, 'done', 'a new finish is green anyway: not seen yet');
  s.markSeen([SID]);
  assert.equal(s.get(SID)?.status, 'idle');
  // a sub-agent's event after the mark ends it too
  s.state.seen[SID] = now - 55_000;
  s.state.unread[SID] = now - 50_000;
  s.refresh();
  assert.equal(s.get(SID)?.status, 'done');
  e.agentHook(SID, 'a1', 'SubagentStop', now - 40_000);
  s.refresh();
  assert.deepEqual([s.get(SID)?.status, s.state.unread[SID]], ['idle', undefined]);
  s.dispose();
});

test('store: Mark as Unread only on a quiet session; Mark as Read only on a finished one; without hooks every session can be marked', () => {
  const e = marks();
  const now = Date.now();
  e.transcript(SID, 'No hooks', now - 60_000);
  e.transcript(SID2, 'Asks', now - 60_000);
  const s = e.store();
  s.refresh();
  assert.equal(s.get(SID)?.status, 'idle', 'no state file: idle');
  s.markUnread([SID]);
  assert.equal(s.get(SID)?.status, 'done', 'without hooks too');
  s.markUnread([SID]); // already green: unchanged
  e.hook(SID2, 'PermissionRequest', now - 10_000, { tool_name: 'Bash' });
  s.refresh();
  s.markUnread([SID2]);
  assert.deepEqual([s.get(SID2)?.status, s.state.unread[SID2]], ['waiting', undefined], 'waiting: not marked');
  s.markRead([SID2]);
  assert.equal(s.state.seen[SID2], undefined, 'Mark as Read: only a finished one');
  s.markRead([SID, SID2]);
  assert.deepEqual([s.get(SID)?.status, s.get(SID2)?.status], ['idle', 'waiting'], 'several at once: each where it fits');
  s.dispose();
});

test('store: Hide Session — counted nowhere, folder and label kept; Unhide brings it back where it was', () => {
  const e = marks();
  const now = Date.now();
  e.transcript(SID, 'Finished', now - 120_000);
  e.hook(SID, 'Stop', now - 110_000);
  e.transcript(SID2, 'Asks', now - 60_000);
  e.hook(SID2, 'PermissionRequest', now - 50_000, { tool_name: 'Bash' });
  const s = e.store();
  s.state.folders.fw = { name: 'Work', parent: null };
  s.state.placement[SID] = 'fw';
  model.addLabel(s.state, 'In review');
  model.setLabel(s.state, SID, s.state.labelDefs[0].id);
  s.refresh();
  assert.deepEqual(s.counts(), { running: 0, waiting: 1, done: 1 });
  let fired = 0;
  s.onDidChange(() => fired++);
  s.hide([SID, SID2]);
  assert.equal(fired, 1, 'the tree follows (the signature has it)');
  assert.equal(s.get(SID)?.hidden, true);
  assert.equal(s.get(SID2)?.hidden, undefined, 'waiting for you: not hidden');
  assert.ok(s.state.hidden[SID] >= now);
  assert.equal(s.get(SID)?.status, 'done', 'its status stays as it is');
  assert.deepEqual(s.counts(), { running: 0, waiting: 1, done: 0 }, 'counted nowhere');
  assert.deepEqual(attentionOrder(s.counted()), [SID2], 'not in the ⌥⌘J queue');
  assert.ok(s.shown().some((v) => v.id === SID), 'still shown (its row keeps its time badge)');
  assert.equal(s.get(SID)?.folderId, 'fw', 'its folder is kept');
  assert.equal(s.get(SID)?.label?.name, 'In review', 'its label too');
  assert.equal(model.hasContent(s.state), true);
  s.refresh();
  assert.equal(fired, 1, 'no change on a refresh');
  s.unhide([SID2, SID]);
  assert.deepEqual([s.get(SID)?.hidden, s.state.hidden[SID], s.get(SID)?.folderId], [undefined, undefined, 'fw']);
  assert.deepEqual(s.counts(), { running: 0, waiting: 1, done: 1 });
  assert.equal(fired, 2);
  // a folder deleted meanwhile: as for any session in it
  s.hide([SID]);
  model.deleteFolder(s.state, 'fw');
  s.commit();
  s.unhide([SID]);
  assert.equal(s.get(SID)?.folderId, undefined, 'its folder is gone: the top level');
  s.dispose();
});

test('store: a hidden session comes back with new work — a hook event, a message, a sub-agent — not with a reload or a SessionEnd', () => {
  const e = marks();
  const now = Date.now();
  const f = e.transcript(SID, 'Quiet', now - 120_000);
  e.hook(SID, 'Stop', now - 110_000);
  const s = e.store();
  s.state.seen[SID] = now - 100_000;
  s.refresh();
  s.hide([SID]);
  assert.equal(s.get(SID)?.hidden, true);
  e.hook(SID, 'SessionStart', Date.now() + 1000);
  s.refresh();
  assert.equal(s.get(SID)?.hidden, true, 'a reload is no work');
  e.hook(SID, 'SessionEnd', Date.now() + 1500);
  s.refresh();
  assert.deepEqual([s.get(SID)?.hidden, s.state.hidden[SID] !== undefined], [true, true], 'nor its end (a terminal quit without a prompt)');
  // a hook event of its own
  e.hook(SID, 'UserPromptSubmit', Date.now() + 2000);
  s.refresh();
  assert.deepEqual([s.get(SID)?.hidden, s.state.hidden[SID], s.get(SID)?.status], [undefined, undefined, 'running']);
  // a message in its transcript (no hooks in that session)
  e.hook(SID, 'Stop', Date.now() + 3000);
  s.refresh();
  s.markSeen([SID]);
  s.hide([SID]);
  assert.equal(s.get(SID)?.hidden, true);
  const later = Date.now() + 10_000;
  fs.appendFileSync(f, JSON.stringify({ type: 'user', timestamp: new Date(later).toISOString(), message: { role: 'user', content: 'More' } }) + '\n');
  e.touch(f, later);
  s.refresh();
  assert.equal(s.get(SID)?.hidden, undefined, 'a newer message');
  assert.equal(s.state.hidden[SID], undefined);
  // a sub-agent's event
  s.hide([SID]);
  assert.equal(s.get(SID)?.hidden, true);
  e.agentHook(SID, 'a1', 'SubagentStop', Date.now() + 20_000);
  s.refresh();
  assert.equal(s.get(SID)?.hidden, undefined, "a sub-agent's event");
  s.dispose();
});

test('store: a hidden session keeps its mark "unread", but counts nowhere while hidden', () => {
  const e = marks();
  const now = Date.now();
  e.transcript(SID, 'Quiet', now - 120_000);
  const s = e.store();
  s.refresh();
  s.markUnread([SID]);
  s.hide([SID]);
  assert.deepEqual([s.get(SID)?.status, s.get(SID)?.hidden], ['done', true]);
  assert.ok(s.state.unread[SID], 'the mark stays');
  assert.deepEqual(s.counts(), { running: 0, waiting: 0, done: 0 });
  s.markUnread([SID]); // not offered on hidden rows: a mixed selection changes nothing here
  s.markRead([SID]);
  assert.ok(s.state.unread[SID]);
  s.unhide([SID]);
  assert.deepEqual(s.counts(), { running: 0, waiting: 0, done: 1 }, 'back: green and counted');
  s.dispose();
});

test('store, all projects: a session hidden in its window is not shown here, a project with only hidden sessions not listed; one marked unread there is finished here', () => {
  const e = allProjects();
  let published: model.TreeState | undefined;
  e.source.publish = ((state: model.TreeState) => {
    published = state;
  }) as any;
  const billing = path.join(e.root, 'billing-service');
  const dir = e.project(billing, [
    { n: 50, title: 'Marked unread there', ago: 60_000 },
    { n: 51, title: 'Hidden there', ago: 60_000 },
    { n: 52, title: 'Hidden, then worked', ago: 5_000 },
    { n: 53, title: 'Old, marked unread there', ago: 30 * DAY },
  ]);
  e.hook(dir, 50, 'Stop', 50_000);
  e.hook(dir, 53, 'Stop', 30 * DAY - 1000);
  const state = model.emptyState();
  state.seen[OTHER(50)] = e.now - 40_000;
  state.unread[OTHER(50)] = e.now - 30_000;
  state.seen[OTHER(53)] = e.now - 20 * DAY;
  state.unread[OTHER(53)] = e.now - 20_000;
  state.hidden[OTHER(51)] = e.now - 20_000;
  state.hidden[OTHER(52)] = e.now - 20_000; // its message came 5 s ago: its window will unhide it
  e.published.push({ v: 1, key: `f:${billing}`, name: 'billing-service', folders: [`file://${billing}`], paths: [billing], dirs: [path.basename(dir)], state, at: 1, open: true });
  const quiet = path.join(e.root, 'only-hidden');
  const qdir = e.project(quiet, [{ n: 54, title: 'Hidden alone', ago: 60_000 }]);
  // a state of an older version: no "unread" or "hidden" maps at all
  const old: any = model.emptyState();
  delete old.unread;
  old.hidden = { [OTHER(54)]: e.now - 10_000 };
  e.published.push({ v: 1, key: `f:${quiet}`, name: 'only-hidden', folders: [`file://${quiet}`], paths: [quiet], dirs: [path.basename(qdir)], state: old, at: 1, open: true });
  const s = e.store();
  s.refresh();
  assert.deepEqual(s.others().map((p) => p.name), ['billing-service'], 'a project with only hidden sessions is not listed');
  const p = s.others()[0];
  assert.deepEqual([...p.sessions.keys()].sort(), [OTHER(50), OTHER(52), OTHER(53)], 'hidden there: not here; one that woke up shows before its window says so');
  assert.equal(s.lookup(OTHER(51)), undefined);
  assert.equal(p.sessions.get(OTHER(50))?.status, 'done', 'marked unread in its window: finished, not seen yet, here too');
  assert.equal(p.sessions.get(OTHER(53))?.status, 'done', 'also an old loose one (it leaves "Older" there)');
  assert.deepEqual(s.counts(), { running: 0, waiting: 0, done: 2 });
  s.markSeenElsewhere(OTHER(50));
  assert.equal(s.lookup(OTHER(50))?.status, 'idle', 'opened from here: seen');
  // this window publishes its hidden sessions and marks along with its folders
  s.state.hidden[SID] = 1;
  s.state.unread[SID2] = 2;
  s.publish();
  assert.deepEqual([published?.hidden, published?.unread], [{ [SID]: 1 }, { [SID2]: 2 }]);
  s.dispose();
});

test('store: a mark that ends while the session stays finished (a new Stop, its prompt not seen) changes the tree, so its tab in front makes it seen', () => {
  const e = marks();
  // a whole 10-minute window in the past: the row's time stays in it (its order does not change)
  const base = (Math.floor(Date.now() / SORT_WINDOW_MS) - 1) * SORT_WINDOW_MS;
  e.transcript(SID, 'Quick one', base + 1000);
  e.hook(SID, 'Stop', base + 2000);
  const s = e.store();
  s.state.seen[SID] = base + 3000;
  s.state.unread[SID] = base + 4000; // marked while its Claude tab was in front
  s.refresh();
  assert.deepEqual([s.get(SID)?.status, s.get(SID)?.markedUnread], ['done', base + 4000]);
  s.markSeenByTabLabel('Quick one', false);
  assert.equal(s.get(SID)?.status, 'done', 'its tab stays in front: still marked');
  let fired = 0;
  s.onDidChange(() => fired++);
  // a quick prompt in that tab, answered between two refreshes (only the 20 s tick runs): only the new Stop is read
  e.hook(SID, 'Stop', base + 5000);
  s.refresh();
  assert.deepEqual([s.get(SID)?.status, s.get(SID)?.markedUnread, s.state.unread[SID]], ['done', undefined, undefined]);
  assert.equal(fired, 1, 'the mark is over: a change, though the status stays "done" (the extension then checks the tab in front)');
  s.markSeenByTabLabel('Quick one', false);
  assert.equal(s.get(SID)?.status, 'idle', 'its tab is in front: seen');
  s.dispose();
});

test('store: Claude Code compacting a session on its own is no new work — a hidden one stays hidden, an interrupted one stays quiet and marked', () => {
  const e = marks();
  const now = Date.now();
  const iso = (at: number) => new Date(at).toISOString();
  // finished and seen
  const f = e.transcript(SID, 'Long one', now - 120_000);
  e.hook(SID, 'Stop', now - 110_000);
  // stopped with Esc an hour ago: no Stop, its last event is the tool call before
  const g = e.transcript(SID2, 'Stopped with Esc', now - 3600_000, [{ type: 'user', timestamp: iso(now - 3600_000), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }]);
  e.hook(SID2, 'PostToolUse', now - 3600_000 - 1000, { tool_name: 'Bash' });
  const s = e.store();
  s.state.seen[SID] = now - 100_000;
  s.refresh();
  assert.deepEqual([s.get(SID)?.status, s.get(SID2)?.status], ['idle', 'idle']);
  s.markUnread([SID2]);
  s.hide([SID, SID2]);
  assert.deepEqual([s.get(SID)?.hidden, s.get(SID2)?.hidden, s.get(SID2)?.status], [true, true, 'done']);
  // the idle compaction in the background a while later (also on /compact or on a resume): no hook event
  const later = Date.now() + 5000;
  const compact = (file: string, meta: boolean) => {
    const rows: unknown[] = [
      { type: 'system', subtype: 'compact_boundary', timestamp: iso(later) },
      { type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, timestamp: iso(later + 1), message: { role: 'user', content: 'This session is being continued from a previous conversation.' } },
    ];
    if (meta) rows.push({ type: 'user', isMeta: true, timestamp: iso(later + 2), message: { role: 'user', content: '<system-reminder>x</system-reminder>' } });
    fs.appendFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    e.touch(file, later + 2);
  };
  compact(f, true);
  compact(g, true);
  s.refresh();
  assert.deepEqual([s.get(SID)?.hidden, s.state.hidden[SID] !== undefined], [true, true], 'compacted: still hidden');
  assert.deepEqual([s.get(SID2)?.status, s.get(SID2)?.hidden, s.state.unread[SID2] !== undefined, s.state.hidden[SID2] !== undefined], ['done', true, true, true], 'interrupted, then compacted: quiet underneath, still marked and hidden');
  assert.deepEqual(s.counts(), { running: 0, waiting: 0, done: 0 });
  s.unhide([SID2]);
  assert.deepEqual([s.get(SID2)?.status, s.get(SID2)?.markedUnread !== undefined], ['done', true], 'not "no signal": the interruption still counts');
  // a real prompt (no hooks in that session): back
  fs.appendFileSync(f, JSON.stringify({ type: 'user', timestamp: iso(later + 10_000), message: { role: 'user', content: 'More' } }) + '\n');
  e.touch(f, later + 10_000);
  s.refresh();
  assert.deepEqual([s.get(SID)?.hidden, s.state.hidden[SID]], [undefined, undefined], 'a prompt of yours');
  s.dispose();
});

test('store: a mark "unread" stays while the session shows otherwise for a moment — only seen or new work ends it', () => {
  const e = marks();
  const now = Date.now();
  const iso = (at: number) => new Date(at).toISOString();
  const interrupt = { type: 'user', timestamp: iso(now - 3600_000), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } };
  const g = e.transcript(SID, 'Stopped with Esc', now - 3600_000, [interrupt]);
  e.hook(SID, 'PostToolUse', now - 3600_000 - 1000, { tool_name: 'Bash' });
  const s = e.store();
  s.refresh();
  s.markUnread([SID]);
  assert.equal(s.get(SID)?.status, 'done');
  const marked = s.state.unread[SID];
  // a line the interruption is not read through, with no time of its own (no work of the conversation):
  // the old event shows as "no signal" for a moment
  const original = fs.readFileSync(g, 'utf8');
  fs.appendFileSync(g, JSON.stringify({ type: 'user', message: { role: 'user', content: 'x' } }) + '\n');
  e.touch(g, now - 3600_000);
  s.refresh();
  assert.deepEqual([s.get(SID)?.status, s.get(SID)?.markedUnread, s.state.unread[SID]], ['stale', undefined, marked], 'not shown as marked, but kept');
  fs.writeFileSync(g, original);
  e.touch(g, now - 3600_000 + 1);
  s.refresh();
  assert.deepEqual([s.get(SID)?.status, s.get(SID)?.markedUnread], ['done', marked], 'marked again');
  s.dispose();
});

test('store: a mark "unread" ends with work done while no window read its events — resumed in a terminal and exited, its state file holds only the SessionEnd', () => {
  const e = marks();
  const now = Date.now();
  const iso = (at: number) => new Date(at).toISOString();
  const f = e.transcript(SID, 'Resumed in a terminal', now - 600_000);
  e.hook(SID, 'Stop', now - 590_000);
  const marked = (s: InstanceType<typeof SessionStore>) => {
    s.state.seen[SID] = now - 580_000;
    s.state.unread[SID] = now - 300_000; // marked, then the window was closed
  };
  const s = e.store();
  marked(s);
  s.refresh();
  assert.equal(s.get(SID)?.status, 'done');
  s.dispose();
  // claude --resume: a prompt, the answer, /exit — each hook event replaces the state file
  fs.appendFileSync(f, [{ type: 'user', timestamp: iso(now - 200_000), message: { role: 'user', content: 'More' } }, { type: 'assistant', timestamp: iso(now - 190_000), message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } }].map((r) => JSON.stringify(r)).join('\n') + '\n');
  e.touch(f, now - 190_000);
  e.hook(SID, 'SessionEnd', now - 180_000);
  // the window opens again
  const r = e.store();
  marked(r);
  r.refresh();
  assert.deepEqual([r.get(SID)?.status, r.get(SID)?.markedUnread, r.state.unread[SID]], ['idle', undefined, undefined], 'the normal rules decide');
  assert.deepEqual(r.counts(), { running: 0, waiting: 0, done: 0 });
  assert.deepEqual(attentionOrder(r.counted()), []);
  // a reload alone (SessionStart, no message) does not end a mark
  r.markUnread([SID]);
  e.hook(SID, 'SessionStart', Date.now() + 1000);
  r.refresh();
  assert.equal(r.get(SID)?.status, 'done', 'still marked');
  r.dispose();
});

test('store: Hide Session and Mark as Unread read what was written since the last refresh — a session that asks for permission or works now is not hidden or marked', () => {
  const e = marks();
  const now = Date.now();
  e.transcript(SID, 'Asks now', now - 120_000);
  e.hook(SID, 'Stop', now - 110_000);
  e.transcript(SID2, 'Works now', now - 120_000);
  e.hook(SID2, 'Stop', now - 110_000);
  const s = e.store();
  s.state.seen[SID] = now - 100_000;
  s.state.seen[SID2] = now - 100_000;
  s.refresh();
  assert.deepEqual([s.get(SID)?.status, s.get(SID2)?.status], ['idle', 'idle'], 'what the tree shows');
  // a prompt, and Claude asks for permission at once (or starts a long tool call); no refresh yet (the
  // watcher has not fired, or failed: only the 20 s tick runs)
  const asked = Date.now() - 2000;
  e.hook(SID, 'PermissionRequest', asked, { tool_name: 'Bash' });
  e.hook(SID2, 'PreToolUse', asked, { tool_name: 'Bash' });
  s.hide([SID, SID2]);
  assert.deepEqual([s.get(SID)?.status, s.get(SID)?.hidden, s.state.hidden[SID]], ['waiting', undefined, undefined], 'waiting for you: not hidden');
  assert.deepEqual([s.get(SID2)?.status, s.get(SID2)?.hidden, s.state.hidden[SID2]], ['running', undefined, undefined], 'working: not hidden');
  assert.deepEqual(s.counts(), { running: 1, waiting: 1, done: 0 }, 'counted');
  assert.deepEqual(attentionOrder(s.counted()), [SID], 'in the ⌥⌘J queue');
  // the same for Mark as Unread
  e.hook(SID, 'Stop', Date.now() - 1000);
  e.hook(SID2, 'Stop', Date.now() - 1000);
  s.refresh();
  s.markSeen([SID, SID2]);
  assert.deepEqual([s.get(SID)?.status, s.get(SID2)?.status], ['idle', 'idle']);
  e.hook(SID, 'PermissionRequest', Date.now() - 500, { tool_name: 'Bash' });
  s.markUnread([SID]);
  assert.deepEqual([s.get(SID)?.status, s.get(SID)?.markedUnread, s.state.unread[SID]], ['waiting', undefined, undefined]);
  s.dispose();
});

test('store: a hidden or marked session comes back with work done in a terminal while no window read it, also after Claude Code compacted it in the background (a long summary, files attached again)', () => {
  const e = marks();
  const now = Date.now();
  const iso = (at: number) => new Date(at).toISOString();
  const start = now - 4 * 3600_000;
  // long sessions: the start of the conversation alone fills more than the head and the tail read
  const filler = { type: 'assistant', timestamp: iso(start), message: { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(1000) }] } };
  const files = [SID, SID2].map((id) => e.transcript(id, 'Long one', start, Array.from({ length: 300 }, () => filler)));
  e.hook(SID, 'Stop', start + 1000);
  e.hook(SID2, 'Stop', start + 1000);
  const at = now - 3 * 3600_000; // SID hidden, SID2 marked as unread, then the window was closed
  const state = (s: InstanceType<typeof SessionStore>) => {
    s.state.seen[SID] = s.state.seen[SID2] = start + 2000;
    s.state.hidden[SID] = at;
    s.state.unread[SID2] = at;
  };
  const s = e.store();
  state(s);
  s.refresh();
  assert.deepEqual([s.get(SID)?.hidden, s.get(SID2)?.status], [true, 'done']);
  s.dispose();
  // claude --resume in a terminal: an hour of work; an hour later the compaction in the background
  // (no hook event); then the exit — each hook event replaces the state file: only SessionEnd is left
  for (const [i, f] of files.entries()) {
    const id = [SID, SID2][i];
    const compaction = [
      { type: 'user', timestamp: iso(now - 2 * 3600_000), message: { role: 'user', content: 'Go on' } },
      { type: 'assistant', timestamp: iso(now - 3600_000 - 60_000), message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
      { type: 'system', subtype: 'compact_boundary', timestamp: iso(now - 600_000) },
      { type: 'user', timestamp: iso(now - 600_000), isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: 'This session is being continued from a previous conversation.' } },
      ...Array.from({ length: 3 }, () => ({ type: 'user', timestamp: iso(now - 600_000), isMeta: true, message: { role: 'user', content: `<system-reminder>${'z'.repeat(120 * 1024)}</system-reminder>` } })),
    ];
    fs.appendFileSync(f, compaction.map((r) => JSON.stringify(r)).join('\n') + '\n');
    e.touch(f, now - 600_000);
    e.hook(id, 'SessionEnd', now - 300_000);
  }
  // the window opens again
  const r = e.store();
  state(r);
  r.refresh();
  assert.deepEqual([r.get(SID)?.hidden, r.state.hidden[SID]], [undefined, undefined], 'the work in the terminal brings it back');
  assert.deepEqual([r.get(SID2)?.status, r.get(SID2)?.markedUnread, r.state.unread[SID2]], ['idle', undefined, undefined], 'and ends the mark');
  assert.ok(r.get(SID)!.workAt! >= now - 3600_000 - 60_000, 'its last work: the end of the terminal session, not the start of the file');
  r.dispose();
});

/** Waits `ms` without giving up the thread: a refresh in progress, a moment later. */
function spin(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    /* busy */
  }
}

test('store: Hide Session and Mark as Unread are stamped as of before their refresh — an event written while it runs (after it read the state folder) is newer', () => {
  const e = marks();
  const now = Date.now();
  e.transcript(SID, 'Works now', now - 120_000);
  e.hook(SID, 'Stop', now - 110_000);
  const s = e.store();
  s.state.seen[SID] = now - 100_000;
  s.refresh();
  /** Writes the session's event in the next refresh only, once that refresh has read everything. */
  const during = (event: string, extra: Record<string, unknown> = {}) => {
    let once = true;
    const sub = s.onDidRefresh(() => {
      if (!once) return;
      once = false;
      spin(5);
      e.hook(SID, event, Date.now(), extra); // the hook's own time: after the command started
      spin(5);
    });
    return () => sub.dispose();
  };
  // a prompt sent the moment the session is hidden
  let done = during('UserPromptSubmit');
  s.hide([SID]);
  done();
  assert.deepEqual([s.get(SID)?.status, s.get(SID)?.hidden, s.state.hidden[SID]], ['running', undefined, undefined], 'working: back at once, not hidden until its next event');
  assert.deepEqual(s.counts(), { running: 1, waiting: 0, done: 0 });
  // the same for Mark as Unread: the mark is over, not kept for when the session is quiet again
  e.hook(SID, 'Stop', Date.now() - 1000);
  s.refresh();
  s.markSeen([SID]);
  done = during('PreToolUse', { tool_name: 'Bash' });
  s.markUnread([SID]);
  done();
  assert.deepEqual([s.get(SID)?.status, s.get(SID)?.markedUnread, s.state.unread[SID]], ['running', undefined, undefined]);
  s.dispose();
});

test('store: a session that waits for you is never hidden — an event with a time before the hide, read after it (the hook renames a file it wrote a moment before); also a sub-agent that asks', () => {
  const e = marks();
  const now = Date.now();
  e.transcript(SID, 'Asks', now - 120_000);
  e.hook(SID, 'Stop', now - 110_000);
  e.transcript(SID2, 'Its agent asks', now - 120_000);
  e.hook(SID2, 'Stop', now - 110_000);
  const s = e.store();
  s.state.seen[SID] = s.state.seen[SID2] = now - 100_000;
  s.refresh();
  s.hide([SID, SID2]);
  assert.deepEqual([s.get(SID)?.hidden, s.get(SID2)?.hidden], [true, true]);
  assert.deepEqual(s.counts(), { running: 0, waiting: 0, done: 0 });
  const stamp = Math.min(s.state.hidden[SID], s.state.hidden[SID2]);
  // written before the stamp, in place only after the hide read the state folder
  e.hook(SID, 'PermissionRequest', stamp - 50, { tool_name: 'Bash' });
  e.agent(path.join(e.proj, SID2, 'subagents'), 'a1', { agentType: 'general-purpose', description: 'asks', requestShape: 'background' }, stamp - 2000);
  e.agentHook(SID2, 'a1', 'PermissionRequest', stamp - 50);
  s.refresh();
  assert.deepEqual([s.get(SID)?.status, s.get(SID)?.hidden, s.state.hidden[SID]], ['waiting', undefined, undefined], 'waiting for you: not hidden, the entry gone');
  assert.deepEqual([s.get(SID2)?.status, s.get(SID2)?.hidden, s.state.hidden[SID2]], ['waiting', undefined, undefined], 'a sub-agent asks: the same');
  assert.deepEqual(s.counts(), { running: 0, waiting: 2, done: 0 }, 'counted');
  assert.deepEqual(attentionOrder(s.counted()).sort(), [SID, SID2].sort(), 'in the ⌥⌘J queue');
  // answered: it stays where it is, as any session that comes back
  e.hook(SID, 'Stop', Date.now() + 1000);
  s.refresh();
  assert.deepEqual([s.get(SID)?.status, s.get(SID)?.hidden], ['done', undefined]);
  s.dispose();
});

test('store: a hidden "no signal" session stays hidden when its old event shows as working again (a larger staleMinutes); a sub-agent that writes after the hide brings it back', () => {
  const e = marks();
  const now = Date.now();
  e.transcript(SID, 'Died mid-turn', now - 21 * 60_000);
  e.hook(SID, 'PostToolUse', now - 20 * 60_000, { tool_name: 'Bash' });
  const s = e.store();
  s.refresh();
  assert.equal(s.get(SID)?.status, 'stale');
  s.hide([SID]);
  assert.equal(s.get(SID)?.hidden, true);
  settings.staleMinutes = 60;
  s.refresh();
  assert.deepEqual([s.get(SID)?.status, s.get(SID)?.hidden, s.state.hidden[SID] !== undefined], ['running', true, true], 'the same old event: no new work');
  assert.deepEqual(s.counts(), { running: 0, waiting: 0, done: 0 });
  settings.staleMinutes = 15;
  s.refresh();
  assert.deepEqual([s.get(SID)?.status, s.get(SID)?.hidden], ['stale', true], 'and hidden still once it is "no signal" again');
  // a sub-agent found by its transcript (no hook event of it) that writes after the hide
  e.agent(e.sub, 'w1', { agentType: 'general-purpose', description: 'bg', requestShape: 'background' }, Date.now() + 2000);
  s.refresh();
  assert.deepEqual([s.get(SID)?.hidden, s.state.hidden[SID], s.get(SID)?.status], [undefined, undefined, 'running']);
  s.dispose();
});

test('store, all projects: a session hidden there stays out of view here when this window takes its old event as working (a larger staleMinutes)', () => {
  const e = allProjects();
  settings.staleMinutes = 60;
  const cwd = path.join(e.root, 'billing-service');
  const dir = e.project(cwd, [
    { n: 70, title: 'Died mid-turn', ago: 21 * 60_000 },
    { n: 71, title: 'Visible', ago: 60_000 },
  ]);
  e.hook(dir, 70, 'PostToolUse', 20 * 60_000);
  const state = model.emptyState();
  state.hidden[OTHER(70)] = e.now - 10 * 60_000; // hidden there while it showed "no signal" (15 minutes)
  e.published.push({ v: 1, key: `f:${cwd}`, name: 'billing-service', folders: [`file://${cwd}`], paths: [cwd], dirs: [path.basename(dir)], state, at: 1, open: true });
  const s = e.store();
  s.refresh();
  assert.deepEqual([...s.others()[0].sessions.keys()], [OTHER(71)]);
  assert.equal(s.lookup(OTHER(70)), undefined);
  assert.deepEqual(s.counts(), { running: 0, waiting: 0, done: 0 });
  s.dispose();
});

test('store, all projects: a session marked as unread in a quiet project shows and counts here however old the mark, also with recentDays 0; a mark of a session gone does not list a project', () => {
  for (const [recentDays, markedAgo] of [
    [0, 60_000],
    [7, 8 * DAY],
  ]) {
    const e = allProjects();
    settings.recentDays = recentDays;
    const cwd = path.join(e.root, 'shop-admin');
    const dir = e.project(cwd, [
      { n: 60, title: 'Marked there', ago: 20 * DAY },
      { n: 61, title: 'Quiet', ago: 20 * DAY },
    ]);
    e.hook(dir, 60, 'Stop', 20 * DAY);
    const state = model.emptyState();
    state.seen[OTHER(60)] = e.now - 19 * DAY; // its finish was seen long ago, then it was marked
    state.unread[OTHER(60)] = e.now - markedAgo;
    e.published.push({ v: 1, key: `f:${cwd}`, name: 'shop-admin', folders: [`file://${cwd}`], paths: [cwd], dirs: [path.basename(dir)], state, at: 1, open: true });
    // the marked session's transcript is gone (Claude Code removes old ones)
    const gone = path.join(e.root, 'gone-app');
    const goneDir = e.project(gone, [{ n: 62, title: 'Old', ago: 20 * DAY }]);
    const goneState = model.emptyState();
    goneState.unread[OTHER(63)] = e.now - 60_000;
    e.published.push({ v: 1, key: `f:${gone}`, name: 'gone-app', folders: [`file://${gone}`], paths: [gone], dirs: [path.basename(goneDir)], state: goneState, at: 1, open: true });
    const s = e.store();
    s.refresh();
    assert.deepEqual(s.others().map((p) => p.name), ['shop-admin'], `recentDays ${recentDays}: listed for the mark`);
    assert.deepEqual([...s.others()[0].sessions.keys()], [OTHER(60)]);
    assert.equal(s.lookup(OTHER(60))?.status, 'done', 'finished, not seen yet — as in its window');
    assert.deepEqual(s.counts(), { running: 0, waiting: 0, done: 1 });
    assert.deepEqual(attentionOrder(s.counted()), [OTHER(60)], 'in the ⌥⌘J queue');
    assert.equal((s as any).otherFiles.has(pathKey(path.basename(goneDir))), false, 'a mark of a session gone: its folder is not even listed');
    // opened from here: seen, nothing going on there any more
    s.markSeenElsewhere(OTHER(60));
    s.refresh();
    assert.deepEqual(s.others().map((p) => p.name), []);
    assert.deepEqual(s.counts(), { running: 0, waiting: 0, done: 0 });
    s.dispose();
  }
});

/** Lines of a task the session started in the background (a shell command), `at` ms. */
function backgroundStart(id: string, taskId: string, at: number, input: Record<string, unknown> = { command: 'npm run dev', description: 'Start the dev server', run_in_background: true }) {
  const ts = new Date(at).toISOString();
  return [
    { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input }] } },
    { type: 'user', timestamp: ts, toolUseResult: { stdout: '', stderr: '', interrupted: false, isImage: false, backgroundTaskId: taskId }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'Running in the background' }] } },
  ];
}
/** Claude Code's registry entry of a process of the session (<config dir>/sessions/<pid>.json). */
function registryEntry(sessionId: string, pid: number, startedAt: number): string {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR!, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${pid}.json`);
  fs.writeFileSync(f, JSON.stringify({ pid, sessionId, cwd: '/x', startedAt, procStart: 'x', status: 'idle', updatedAt: startedAt }));
  return f;
}
/** A pid no process has (above every system's limit, still a 32-bit number). */
const GONE_PID = 2_147_483_000;

test('store: a task started in the background — a row after the agents while the process of the session runs; the session itself as it was', async () => {
  const e = marks();
  const now = Date.now();
  const f = e.transcript(SID, 'Dev server', now - 60_000, backgroundStart('toolu_bg1', 'bdev', now - 50_000));
  e.hook(SID, 'Stop', now - 40_000);
  const entry = registryEntry(SID, process.pid, now - 120_000);
  const s = e.store();
  s.refresh();
  const v = () => s.get(SID)!;
  assert.equal(v().status, 'done', 'finished, not seen yet: the task does not make it work');
  assert.deepEqual(s.counts(), { running: 0, waiting: 0, done: 1 });
  assert.equal(v().backgroundTasks, 1);
  assert.deepEqual(v().agents.map((a) => [a.id, a.task, a.description, a.status, a.background, a.startedAt]), [['toolu_bg1', 'Bash', 'Start the dev server', 'running', true, Date.parse(new Date(now - 50_000).toISOString())]]);
  s.markSeen([SID]);
  assert.equal(v().status, 'idle', 'quiet, with its task');
  assert.equal(v().backgroundTasks, 1);
  // by the privacy rules of the session's activity
  settings.showSessionActivity = false;
  s.refresh();
  assert.equal(v().agents[0].description, 'Task');
  delete settings.showSessionActivity;
  // rows with the sub-agents' switch; the count stays (the tooltip, the second line)
  settings.showSubagents = false;
  s.refresh();
  assert.deepEqual([v().agents, v().backgroundTasks], [[], 1]);
  delete settings.showSubagents;
  // a hidden session: none — but its transcript is read all the same, so a task started long before
  // is still known when it comes back (a first look reads only the end of a transcript)
  s.hide([SID]);
  assert.deepEqual([v().hidden, v().agents, v().backgroundTasks], [true, [], undefined]);
  const asked = () => (s as any).tasks.asked.get(f) as number;
  const before = asked();
  await new Promise((r) => setTimeout(r, 5));
  s.refresh();
  assert.ok(asked() > before, 'read while hidden');
  s.unhide([SID]);
  assert.equal(v().backgroundTasks, 1);
  // the session was resumed: its process started after the task — the task died with the earlier one
  fs.writeFileSync(entry, JSON.stringify({ pid: process.pid, sessionId: SID, startedAt: now - 10_000 }));
  s.refresh();
  assert.equal(v().backgroundTasks, undefined);
  // its process is gone (killed: its file is left behind)
  fs.writeFileSync(entry, JSON.stringify({ pid: GONE_PID, sessionId: SID, startedAt: now - 120_000 }));
  s.refresh();
  assert.deepEqual([v().agents, v().backgroundTasks], [[], undefined]);
  // running again: a notification ends it
  fs.writeFileSync(entry, JSON.stringify({ pid: process.pid, sessionId: SID, startedAt: now - 120_000 }));
  s.refresh();
  assert.equal(v().backgroundTasks, 1);
  const ts = new Date(now - 1000).toISOString();
  fs.appendFileSync(f, JSON.stringify({ type: 'user', timestamp: ts, origin: { kind: 'task-notification', producer: 'session-task' }, message: { role: 'user', content: '<task-notification><task-id>bdev</task-id><tool-use-id>toolu_bg1</tool-use-id><status>completed</status></task-notification>' } }) + '\n');
  s.refresh();
  assert.deepEqual([v().agents, v().backgroundTasks], [[], undefined]);
  s.dispose();
});

test('store: background tasks without the registry of processes (older Claude Code) — until a SessionEnd of the session', () => {
  const e = marks();
  const now = Date.now();
  e.transcript(SID, 'Dev server', now - 60_000, backgroundStart('toolu_bg1', 'bdev', now - 50_000));
  e.hook(SID, 'Stop', now - 40_000);
  const s = e.store();
  s.refresh();
  assert.equal(s.get(SID)?.backgroundTasks, 1, 'no registry folder: no process known to be gone');
  e.hook(SID, 'SessionEnd', now - 1000);
  s.refresh();
  assert.equal(s.get(SID)?.backgroundTasks, undefined, 'the session ended after the task started');
  // an empty registry: no process of the session runs
  e.hook(SID, 'Stop', now - 500);
  const t = e.store();
  t.refresh();
  assert.equal(t.get(SID)?.backgroundTasks, 1);
  fs.mkdirSync(path.join(process.env.CLAUDE_CONFIG_DIR!, 'sessions'));
  t.refresh();
  assert.equal(t.get(SID)?.backgroundTasks, undefined);
  s.dispose();
  t.dispose();
});

test('store: a background agent shown as a sub-agent is not listed again as a task', () => {
  const e = marks();
  const now = Date.now();
  const ts = new Date(now - 50_000).toISOString();
  e.transcript(SID, 'Review', now - 60_000, [
    { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_ag', name: 'Agent', input: { description: 'Review the change', prompt: 'p', run_in_background: true } }] } },
    { type: 'user', timestamp: ts, toolUseResult: { status: 'async_launched', agentId: 'a12f', isAsync: true }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_ag', content: 'launched' }] } },
    ...backgroundStart('toolu_bg1', 'bdev', now - 45_000),
  ]);
  e.hook(SID, 'Stop', now - 40_000);
  registryEntry(SID, process.pid, now - 120_000);
  const s = e.store();
  s.refresh();
  assert.deepEqual(s.get(SID)!.agents.map((a) => [a.id, a.task]), [['toolu_ag', 'Agent'], ['toolu_bg1', 'Bash']], 'no agent files: the agent as a task');
  e.agent(e.sub, 'a12f', { agentType: 'general-purpose', description: 'Review the change', requestShape: 'background' }, now - 5000);
  s.refresh();
  assert.deepEqual(s.get(SID)!.agents.map((a) => [a.id, a.task]), [['a12f', undefined], ['toolu_bg1', 'Bash']], 'its sub-agent row only');
  assert.equal(s.get(SID)!.backgroundTasks, 1);
  assert.equal(s.get(SID)!.status, 'running', 'the agent works: the session through it (as before)');
  s.dispose();
});

test('store, all projects: a session of another project shows its background tasks the same way', () => {
  const e = allProjects();
  const cwd = path.join(e.root, 'billing-service');
  const dir = e.project(cwd, [{ n: 1, title: 'Dev server', ago: 60_000 }]);
  fs.appendFileSync(path.join(dir, `${OTHER(1)}.jsonl`), backgroundStart('toolu_x', 'bx', e.now - 50_000).map((r) => JSON.stringify(r)).join('\n') + '\n');
  e.hook(dir, 1, 'Stop', 40_000);
  registryEntry(OTHER(1), process.pid, e.now - 120_000);
  const s = e.store();
  s.refresh();
  const v = s.lookup(OTHER(1));
  assert.ok(v, 'listed');
  assert.equal(v.backgroundTasks, 1);
  assert.deepEqual(v.agents.map((a) => [a.id, a.description]), [['toolu_x', 'Start the dev server']]);
  s.dispose();
});
