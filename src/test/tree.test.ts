/**
 * The tree outside VS Code: SessionTreeProvider over a real SessionStore, with a small stand-in for
 * the vscode API it uses (tree items, icons, URIs, settings). Each test gets its own CLAUDE_CONFIG_DIR
 * and workspace folder — "Mark as Read / Unread" and "Hide Session" as the tree shows them.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as model from '../core/model';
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
const TreeItemCollapsibleState = { None: 0, Collapsed: 1, Expanded: 2 } as const;
class TreeItem {
  id?: string;
  description?: string;
  iconPath?: unknown;
  resourceUri?: unknown;
  tooltip?: unknown;
  command?: { command: string; arguments?: unknown[] };
  contextValue?: string;
  constructor(
    public label: string,
    public collapsibleState: number = TreeItemCollapsibleState.None,
  ) {}
}
class ThemeIcon {
  constructor(
    public id: string,
    public color?: unknown,
  ) {}
}
class ThemeColor {
  constructor(public id: string) {}
}
class MarkdownString {
  supportHtml?: boolean;
  constructor(
    public value = '',
    public supportThemeIcons = false,
  ) {}
  appendMarkdown(s: string): this {
    this.value += s;
    return this;
  }
}
class FileDecoration {
  constructor(
    public badge?: string,
    public tooltip?: string,
    public color?: ThemeColor,
  ) {}
}
const uri = (scheme: string, p: string) => ({ scheme, path: p, fsPath: p, toString: () => `${scheme}:${p}` });
class DataTransferItem {
  constructor(public value: unknown) {}
}
class DataTransfer {
  private items = new Map<string, DataTransferItem>();
  set(mime: string, item: DataTransferItem): void {
    this.items.set(mime, item);
  }
  get(mime: string): DataTransferItem | undefined {
    return this.items.get(mime);
  }
}
/** sessionTree.* settings of the current test (reset by setup); missing = the default. */
let settings: Record<string, unknown> = {};
const vscodeStub = {
  EventEmitter,
  TreeItem,
  TreeItemCollapsibleState,
  ThemeIcon,
  ThemeColor,
  MarkdownString,
  FileDecoration,
  DataTransfer,
  DataTransferItem,
  Uri: {
    from: (c: { scheme: string; path: string }) => uri(c.scheme, c.path),
    file: (p: string) => uri('file', p),
    joinPath: (base: { path: string }, ...parts: string[]) => uri('file', [base.path, ...parts].join('/')),
  },
  window: {
    setStatusBarMessage: () => ({ dispose: () => undefined }),
    showWarningMessage: () => Promise.resolve(undefined),
  },
  workspace: {
    workspaceFolders: [] as { uri: { scheme: string; fsPath: string } }[],
    onDidChangeConfiguration: () => ({ dispose: () => undefined }),
    getConfiguration: (section?: string) => ({
      get: <T>(key: string, fallback: T) => (section === 'sessionTree' && key in settings ? (settings[key] as T) : fallback),
    }),
  },
};
const load = (Module as any)._load;
(Module as any)._load = function (request: string, ...rest: unknown[]) {
  return request === 'vscode' ? vscodeStub : load.call(this, request, ...rest);
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { SessionStore, SORT_WINDOW_MS } = require('../store') as typeof import('../store');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { inColor, rowOfSession, SessionDecorations, SessionTreeProvider, sessionContext, sessionUri } = require('../tree') as typeof import('../tree');
type Node = import('../tree').Node;

const DAY = 24 * 3600_000;
const id = (n: number) => `33333333-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
/** Sessions of the tests: [n, title, last message (ms ago), hook event and its age, seen] */
const IDLE = id(1);
const DONE = id(2);
const IN_FOLDER = id(3);
const OLD = id(4);
const OLDER2 = id(5);
const WORKING = id(6);
const STALE = id(7);

function setup(opts: { allProjects?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-tree-'));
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
  const now = Date.now();
  const touch = (f: string, at: number) => fs.utimesSync(f, at / 1000, at / 1000);
  const session = (sid: string, title: string, ago: number, event?: string, eventAgo = 0) => {
    const f = path.join(proj, `${sid}.jsonl`);
    const ts = new Date(now - ago).toISOString();
    const rows = [{ type: 'user', timestamp: ts, message: { role: 'user', content: 'Work' } }, { type: 'ai-title', aiTitle: title }, { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text: `Reply of ${title}` }] } }];
    fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    touch(f, now - ago);
    if (event) {
      const ev = path.join(state, `${sid}.json`);
      fs.writeFileSync(ev, JSON.stringify({ session_id: sid, transcript_path: f, cwd: folder, hook_event_name: event, tool_name: 'Bash' }));
      touch(ev, now - eventAgo);
    }
  };
  session(IDLE, 'Quiet', 60_000, 'Stop', 50_000);
  session(DONE, 'Finished', 60_000, 'Stop', 30_000);
  session(IN_FOLDER, 'In folder', 60_000, 'Stop', 50_000);
  session(OLD, 'Old one', 30 * DAY);
  session(OLDER2, 'Old two', 20 * DAY);
  session(WORKING, 'Working', 10_000, 'PreToolUse', 5_000);
  session(STALE, 'No signal', 25 * 60_000, 'PreToolUse', 25 * 60_000);
  const ctx = { workspaceState: { get: () => undefined, update: () => Promise.resolve() } };
  const source = opts.allProjects ? { own: { key: `f:${folder}`, hash: 'own', name: 'shop-app', folders: [], paths: [folder] }, published: () => [], publish: () => undefined } : undefined;
  const store = new SessionStore(ctx as any, undefined, source as any);
  store.computeProjectDirs();
  const work = 'fwork';
  store.state.folders[work] = { name: 'Work', parent: null };
  store.state.placement[IN_FOLDER] = work;
  for (const sid of [IDLE, IN_FOLDER]) store.state.seen[sid] = now - 40_000;
  const tree = new SessionTreeProvider(store, vscodeStub.Uri.file('/ext') as any);
  if (opts.allProjects) {
    store.setAllProjects(true);
    tree.setAllProjects(true);
  }
  store.refresh();
  const kinds = (nodes: Node[]) => nodes.map((n) => n.kind);
  const ids = (nodes: Node[]) => nodes.map((n) => (n.kind === 'session' ? store.get(n.id)?.title : n.kind));
  const item = (n: Node) => tree.getTreeItem(n) as unknown as TreeItem;
  const icon = (n: Node) => path.basename(((item(n).iconPath as { dark?: { path: string } } | undefined)?.dark?.path ?? (item(n).iconPath as ThemeIcon | undefined)?.id) ?? '');
  const hiddenNode = () => tree.getChildren().find((n) => n.kind === 'hidden');
  return { store, tree, work, kinds, ids, item, icon, hiddenNode };
}

test('tree: "Hidden" — the last row, after "Older", only with a hidden session; a folder icon, the count, the order of "Older"', () => {
  const { store, tree, kinds, ids, item, icon, hiddenNode } = setup();
  assert.deepEqual(kinds(tree.getChildren()), ['folder', 'session', 'session', 'session', 'session', 'older'], 'no "Hidden" without a hidden session');
  store.hide([IDLE, OLD, WORKING]);
  assert.equal(store.get(WORKING)?.hidden, undefined, 'a working session is not hidden');
  const root = tree.getChildren();
  assert.deepEqual(kinds(root).slice(-2), ['older', 'hidden'], 'at the very bottom, after "Older"');
  const hidden = hiddenNode()!;
  const it = item(hidden);
  assert.deepEqual([it.label, it.id, it.description, it.contextValue], ['Hidden', 'hidden', '2', 'hidden']);
  assert.equal(it.collapsibleState, TreeItemCollapsibleState.Collapsed, 'collapsed by default');
  assert.equal(icon(hidden), 'closed-dark.svg', 'the folder icon of "Older" and folders (same indentation of the sessions)');
  assert.equal((it.resourceUri as { path: string }).path, '/hidden');
  assert.match(String(it.tooltip), /\/resume/, "it says the sessions stay in Claude Code's history");
  assert.deepEqual(ids(tree.getChildren(hidden)), ['Quiet', 'Old one'], 'by last activity, as "Older"');
  assert.deepEqual(ids(tree.getChildren({ kind: 'older' })), ['Old two'], 'out of "Older"');
  assert.equal(item({ kind: 'older' }).description, '1');
  assert.ok(!ids(root).includes('Quiet'), 'out of its place');
  assert.equal(tree.getParent(tree.sessionNode(IDLE))?.kind, 'hidden');
  assert.equal(tree.getParent(tree.sessionNode(OLD))?.kind, 'hidden', 'not under "Older"');
  assert.equal(tree.getParent(hidden), undefined, 'at the top level');
  // "Older" empty: gone; "Hidden" still last
  store.hide([OLDER2]);
  assert.deepEqual(kinds(tree.getChildren()), ['folder', 'session', 'session', 'session', 'hidden']);
  assert.equal(item(hiddenNode()!).description, '3');
  store.unhide([IDLE, OLD, OLDER2]);
  assert.deepEqual(kinds(tree.getChildren()), ['folder', 'session', 'session', 'session', 'session', 'older'], 'all back: no "Hidden"');
  assert.deepEqual(ids(tree.getChildren({ kind: 'older' })), ['Old two', 'Old one'], '"Older" as before');
});

test('tree: "Hidden" keeps its collapsed state; a row inside a collapsed one is not "unfolded" (no reveal opens it)', () => {
  const { store, tree, item, icon, hiddenNode } = setup();
  store.hide([IDLE]);
  const hidden = hiddenNode()!;
  const row = tree.sessionNode(IDLE);
  assert.equal(tree.isUnfolded(row), false, 'collapsed: a re-select or ⌥⌘J must not open it');
  tree.setCollapsed(hidden, false);
  assert.equal(store.state.collapsed[model.HIDDEN_KEY], false, 'remembered in the tree state');
  assert.equal(item(hidden).collapsibleState, TreeItemCollapsibleState.Expanded);
  assert.equal(icon(hidden), 'opened-dark.svg');
  assert.equal(tree.isUnfolded(row), true);
  assert.equal(model.isCollapsed(model.normalize(JSON.parse(JSON.stringify(store.state))), model.HIDDEN_KEY), false, 'after a reload too');
  tree.setCollapsed(hidden, true);
  assert.equal(model.isCollapsed(store.state, model.HIDDEN_KEY), true);
  assert.equal(tree.isUnfolded(row), false);
});

test('tree: a hidden session leaves its folder and every count; Unhide puts it back in its folder', () => {
  const { store, tree, work, ids, item, icon } = setup({ allProjects: true });
  const own = tree.ownProjectNode()!;
  const folder = tree.folderNode(work);
  model.placeSession(store.state, DONE, work);
  store.commit();
  assert.equal(item(folder).description, '1 done');
  assert.equal(item(own).description, '1 working · 1 done · 1 no signal');
  tree.setCollapsed(folder, true);
  store.state.collapsed[work] = true;
  assert.equal(icon(folder), 'done-dark.svg', 'collapsed: the most urgent state inside');
  store.hide([DONE, STALE]);
  assert.deepEqual(ids(tree.getChildren(folder)), ['In folder'], 'out of its folder');
  assert.equal(item(folder).description, '', 'its folder does not count it');
  assert.equal(icon(folder), 'closed-dark.svg', 'nor show its state when collapsed');
  assert.equal(item(own).description, '1 working', 'nor its project');
  assert.deepEqual(store.counts(), { running: 1, waiting: 0, done: 0 });
  assert.equal(store.get(DONE)?.folderId, work, 'its folder is kept');
  assert.equal(tree.getParent(tree.sessionNode(DONE))?.kind, 'hidden');
  assert.equal(tree.getParent(tree.getChildren(own).at(-1)!), own, '"Hidden" in this window\'s project');
  store.unhide([DONE, STALE]);
  assert.equal(tree.getParent(tree.sessionNode(DONE)), folder, 'back in its folder');
  assert.equal(item(folder).description, '1 done');
  assert.deepEqual(store.counts(), { running: 1, waiting: 0, done: 1 });
});

test('tree: rows under "Hidden" — their own menu, no second line, not dragged, nothing dropped there', () => {
  const { store, tree, work, item, hiddenNode } = setup();
  const ctx = (sid: string) => item(tree.sessionNode(sid)).contextValue;
  assert.deepEqual(
    [ctx(IDLE), ctx(DONE), ctx(WORKING), ctx(STALE)],
    ['sessionIdle', 'sessionDone', 'session', 'sessionStale'],
    'Mark as Unread / Read and Hide by its state',
  );
  settings.showSecondLine = true;
  tree.setSecondLine(true);
  const done = tree.sessionNode(DONE);
  assert.equal(tree.getChildren(done)[0]?.kind, 'line', 'a finished session has the second line');
  store.hide([DONE]);
  assert.equal(ctx(DONE), 'hiddenSession');
  assert.deepEqual(tree.getChildren(done), [], 'none under "Hidden" (as under "Older")');
  assert.equal(item(done).id, `s:${DONE}`);
  assert.equal(item(done).command?.command, 'sessionTree.open', 'a click opens it as everywhere');
  // not dragged; a drop onto "Hidden", a hidden session or a row under one changes nothing
  const dt = new DataTransfer();
  tree.handleDrag([done, tree.folderNode(work)], dt as any);
  assert.deepEqual((dt.get('application/vnd.code.tree.sessiontree.view')?.value as Node[]).map((n) => n.kind), ['folder'], 'only the folder');
  model.placeSession(store.state, IDLE, work);
  store.commit();
  const before = JSON.stringify(store.state);
  const drag = new DataTransfer();
  tree.handleDrag([tree.sessionNode(IDLE)], drag as any);
  for (const target of [hiddenNode()!, done, tree.agentNode(DONE, 'a1'), tree.lineNode(DONE)]) tree.handleDrop(target, drag as any);
  assert.equal(JSON.stringify(store.state), before, 'nothing moved');
  // a hidden session dragged onto a folder or the empty area: VS Code's own text under the tree's
  // type stays (handleDrag sets nothing) — nothing moves, nothing thrown
  const mime = 'application/vnd.code.tree.sessiontree.view';
  const fromVsCode = new DataTransfer();
  fromVsCode.set(mime, new DataTransferItem(JSON.stringify({ id: 'sessionTree.view', itemHandles: ['0/0:hidden', `0/0:s:${DONE}`] })));
  tree.handleDrag([done, hiddenNode()!, { kind: 'older' }], fromVsCode as any);
  assert.equal(typeof fromVsCode.get(mime)?.value, 'string', 'handleDrag set nothing');
  for (const target of [tree.folderNode(work), tree.sessionNode(IDLE), undefined]) {
    assert.doesNotThrow(() => tree.handleDrop(target, fromVsCode as any));
  }
  assert.equal(JSON.stringify(store.state), before, 'nothing moved');
  store.unhide([DONE]);
  assert.equal(tree.getChildren(done)[0]?.kind, 'line', 'back: its line again');
  assert.equal(ctx(DONE), 'sessionDone');
});

test('tree: a session placed by hand — pinned at its place, a pin on its icon; the others flow around; Unpin, "Older", another folder', () => {
  const { store, tree, work, item } = setup();
  // the folder of a row's icon: media/pinned for a pinned session
  const iconDir = (n: Node) => path.basename(path.dirname((item(n).iconPath as { dark?: { path: string } } | undefined)?.dark?.path ?? ''));
  const drop = (moving: string[], target: Node) => {
    const dt = new DataTransfer();
    tree.handleDrag(moving.map((sid) => tree.sessionNode(sid)), dt as any);
    tree.handleDrop(target, dt as any);
  };
  const top = () => tree.sessionOrder(null);
  const pinned = () => top().filter((sid) => store.get(sid)?.pinned);
  const [a, b, c, d] = top();
  assert.equal(top().length, 4, 'the four recent ones; the two old ones under "Older"');
  // dragged up onto the first: right above it, only it pinned
  drop([d], tree.sessionNode(a));
  assert.deepEqual(top(), [d, a, b, c]);
  assert.deepEqual(pinned(), [d]);
  assert.equal(iconDir(tree.sessionNode(d)), 'pinned', 'its icon with the pin, left of the title');
  assert.notEqual(iconDir(tree.sessionNode(a)), 'pinned');
  assert.ok(!String(item(tree.sessionNode(d)).description ?? '').includes('\u{1F4CC}'), 'nothing added to the description');
  assert.match(item(tree.sessionNode(d)).contextValue!, /Pinned$/);
  assert.match(String((tree.resolveTreeItem(item(tree.sessionNode(d)) as any, tree.sessionNode(d)).tooltip as MarkdownString).value), /\$\(pin\) Pinned — it keeps its place/);
  // dragged down onto an unpinned one: right below it, only it pinned (one moved, one pinned)
  drop([a], tree.sessionNode(b));
  assert.deepEqual(top(), [d, b, a, c]);
  assert.deepEqual(pinned(), [d, a]);
  assert.notEqual(iconDir(tree.sessionNode(b)), 'pinned');
  // the same from a sub-agent's or second line's row: its session
  settings.showSecondLine = true;
  tree.setSecondLine(true);
  drop([c], tree.lineNode(d));
  assert.deepEqual(top(), [c, d, b, a], 'dragged up onto the line of the first');
  // the order of the tree's rows
  const sessionsAtTop = () => tree.getChildren().flatMap((n) => (n.kind === 'session' ? [n.id] : []));
  assert.deepEqual(sessionsAtTop(), [c, d, b, a]);
  // Unpin: back among the others, by their activity
  model.unpin(store.state, [d, b, a]);
  store.commit();
  assert.deepEqual(top()[0], c);
  assert.deepEqual(pinned(), [c]);
  // from "Older": dropped onto a session at the top, it lands above it, pinned — and stays out of "Older"
  drop([OLD], tree.sessionNode(c));
  assert.deepEqual(top().slice(0, 2), [OLD, c]);
  assert.equal(tree.getParent(tree.sessionNode(OLD)), undefined, 'at the top level, not under "Older"');
  assert.ok(!tree.getChildren({ kind: 'older' }).some((n) => n.kind === 'session' && n.id === OLD));
  // onto a session of another folder: moved into that folder, as before — unpinned there
  drop([c], tree.sessionNode(IN_FOLDER));
  assert.equal(store.get(c)?.folderId, work);
  assert.equal(store.get(c)?.pinned, undefined);
  const folder = tree.folderNode(work);
  assert.equal(item(folder).contextValue, 'folder');
  drop([IN_FOLDER], tree.sessionNode(c));
  assert.equal(store.get(IN_FOLDER)?.pinned, true);
  assert.equal(item(folder).contextValue, 'folderPinned', 'Unpin All on the folder');
  // hidden: under "Hidden" without its pin; back in its place when unhidden
  const place = tree.sessionOrder(work).indexOf(IN_FOLDER);
  store.hide([IN_FOLDER]);
  assert.equal(store.get(IN_FOLDER)?.hidden, true);
  assert.equal(item(tree.sessionNode(IN_FOLDER)).contextValue, 'hiddenSession');
  assert.notEqual(iconDir(tree.sessionNode(IN_FOLDER)), 'pinned', 'no pin under "Hidden"');
  store.unhide([IN_FOLDER]);
  assert.equal(tree.sessionOrder(work).indexOf(IN_FOLDER), place, 'back in its place');
  assert.ok(model.unpinFolder(store.state, work) >= 1);
  store.commit();
  assert.equal(item(folder).contextValue, 'folder');
  // a folder dragged along, or a drop onto the session itself: no placing by hand
  const before = JSON.stringify(store.state.pins);
  const dt = new DataTransfer();
  tree.handleDrag([tree.sessionNode(OLD)], dt as any);
  tree.handleDrop(tree.sessionNode(OLD), dt as any);
  assert.equal(JSON.stringify(store.state.pins), before);
});

test('tree: every change of the pins redraws — a drop, a move within the pinned, Unpin, Unpin All of a folder with a hidden pinned session only', () => {
  const { store, tree, work, item } = setup();
  const fired: unknown[] = [];
  tree.onDidChangeTreeData((e) => fired.push(e));
  const redrawn = (what: string, node?: Node) => {
    assert.ok(fired.length > 0, `${what}: the tree is told`);
    if (node) assert.ok(fired.some((e) => e === undefined || (Array.isArray(e) && e.some((n) => JSON.stringify(n) === JSON.stringify(node)))), `${what}: that row`);
    fired.length = 0;
  };
  const [a, b, c] = tree.sessionOrder(null);
  const dt = new DataTransfer();
  tree.handleDrag([tree.sessionNode(c)], dt as any);
  tree.handleDrop(tree.sessionNode(a), dt as any);
  redrawn('a drop in place');
  model.moveBy(store.state, tree.sessionOrder(null), [a], 1);
  store.commit();
  assert.deepEqual(tree.sessionOrder(null).slice(0, 3), [c, b, a]);
  redrawn('one place down');
  model.unpin(store.state, [a]);
  store.commit();
  redrawn('Unpin');
  // a folder whose only pinned session is hidden: Unpin All leaves its menu
  model.placeSession(store.state, DONE, work);
  store.commit();
  model.placeAt(store.state, tree.sessionOrder(work), [IN_FOLDER], DONE, false);
  store.commit();
  store.hide([IN_FOLDER]);
  const folder = tree.folderNode(work);
  assert.equal(item(folder).contextValue, 'folderPinned');
  fired.length = 0;
  model.unpinFolder(store.state, work);
  store.commit();
  redrawn('Unpin All', folder);
  assert.equal(item(folder).contextValue, 'folder');
  // no change: nothing told
  store.commit();
  assert.equal(fired.length, 0, 'a commit without a change redraws nothing');
});

test('tree: a session marked as unread looks finished — the green check, out of "Older", in its folder\'s counts, the second line', () => {
  const { store, tree, work, item, icon, ids } = setup();
  settings.showSecondLine = true;
  tree.setSecondLine(true);
  const old = tree.sessionNode(OLD);
  assert.equal(tree.getParent(old)?.kind, 'older');
  assert.deepEqual(tree.getChildren(old), [], 'quiet: no line');
  store.markUnread([OLD, IN_FOLDER, WORKING]);
  assert.equal(store.get(WORKING)?.markedUnread, undefined, 'a working one is not marked');
  assert.equal(icon(old), 'done-dark.svg', 'the green check');
  assert.equal(item(old).contextValue, 'sessionDone', 'now with Mark as Read');
  assert.equal(tree.getParent(old), undefined, 'out of "Older", at the top level like a finished one');
  assert.ok(!ids(tree.getChildren({ kind: 'older' })).includes('Old one'));
  assert.equal(tree.getChildren(old)[0]?.kind, 'line', 'the second line of a finished session');
  assert.match(String((tree.resolveTreeItem(item(old) as any, old).tooltip as MarkdownString).value), /Finished — not seen yet \(marked as unread\)/);
  const folder = tree.folderNode(work);
  assert.equal(item(folder).description, '1 done');
  store.state.collapsed[work] = true;
  assert.equal(icon(folder), 'done-dark.svg', 'a collapsed folder shows it');
  assert.deepEqual(store.counts(), { running: 1, waiting: 0, done: 3 });
  store.markRead([OLD, IN_FOLDER]);
  assert.equal(tree.getParent(old)?.kind, 'older', 'back under "Older"');
  assert.equal(item(old).contextValue, 'sessionIdle');
  assert.deepEqual(store.counts(), { running: 1, waiting: 0, done: 1 });
});

test('tree: a mark that ends while the session stays finished (a new Stop) draws its row again — its tooltip no longer says "marked as unread"', () => {
  const { store, tree, item } = setup();
  const state = path.join(process.env.CLAUDE_CONFIG_DIR!, 'session-tree', 'state');
  // a whole 10-minute window in the past: its time stays in it, its place the same
  const base = (Math.floor(Date.now() / SORT_WINDOW_MS) - 1) * SORT_WINDOW_MS;
  // its last message before the mark (a message after it would end the mark too)
  const transcript = path.join(process.env.CLAUDE_CONFIG_DIR!, 'projects', encodeProjectPath(vscodeStub.workspace.workspaceFolders[0].uri.fsPath), `${IDLE}.jsonl`);
  const ts = new Date(base + 1000).toISOString();
  fs.writeFileSync(transcript, [{ type: 'user', timestamp: ts, message: { role: 'user', content: 'Work' } }, { type: 'ai-title', aiTitle: 'Quiet' }, { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text: 'Reply of Quiet' }] } }].map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.utimesSync(transcript, (base + 1000) / 1000, (base + 1000) / 1000);
  const stop = (at: number) => {
    const f = path.join(state, `${IDLE}.json`);
    fs.writeFileSync(f, JSON.stringify({ session_id: IDLE, hook_event_name: 'Stop' }));
    fs.utimesSync(f, at / 1000, at / 1000);
  };
  stop(base + 2000);
  store.state.seen[IDLE] = base + 3000;
  store.state.unread[IDLE] = base + 4000;
  store.refresh();
  const node = tree.sessionNode(IDLE);
  const tooltip = () => String((tree.resolveTreeItem(item(node) as any, node).tooltip as MarkdownString).value);
  assert.match(tooltip(), /\(marked as unread\)/);
  const fired: unknown[] = [];
  tree.onDidChangeTreeData((e) => fired.push(e));
  stop(base + 5000);
  store.refresh();
  assert.deepEqual([store.get(IDLE)?.status, store.get(IDLE)?.markedUnread], ['done', undefined]);
  assert.ok(fired.some((e) => e === undefined || (Array.isArray(e) && e.includes(node))), 'its row is drawn again');
  assert.doesNotMatch(tooltip(), /marked as unread/);
});

test('menus: Mark as Read / Unread and Hide only on this window\'s session rows that fit; under "Hidden" only Open, Copy Session ID and Unhide', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pkg = require('../../package.json');
  const c = pkg.contributes;
  type Entry = { command?: string; submenu?: string; when?: string; group?: string };
  const titles = Object.fromEntries(c.commands.map((x: { command: string; title: string }) => [x.command, x.title]));
  assert.deepEqual(
    ['markRead', 'markUnread', 'hideSession', 'unhideSession'].map((x) => titles[`sessionTree.${x}`]),
    ['Mark as Read', 'Mark as Unread', 'Hide Session', 'Unhide Session'],
  );
  const items = c.menus['view/item/context'] as Entry[];
  const keysOf = (cmd: string) => (c.keybindings as { command: string; key: string }[]).find((k) => k.command === `sessionTree.${cmd}`)?.key;
  const matches = (when: string | undefined, viewItem: string): boolean => {
    const eq = /viewItem == (\w+)/.exec(when ?? '');
    if (eq) return eq[1] === viewItem;
    const re = /viewItem =~ \/(.+)\/(?:\s|$)/.exec(when ?? '');
    return re ? new RegExp(re[1]).test(viewItem) : false;
  };
  const commandsFor = (viewItem: string) => [...new Set(items.filter((m) => m.command && matches(m.when, viewItem)).map((m) => m.command!.replace('sessionTree.', '')))].sort();
  const submenusFor = (viewItem: string) => items.filter((m) => m.submenu && matches(m.when, viewItem)).map((m) => m.submenu);
  // the context values the tree gives this window's session rows, by their state
  const ctx = (status: 'running' | 'waiting' | 'done' | 'idle' | 'stale', hidden?: boolean) => sessionContext({ status, hidden });
  const always = ['copyId', 'moveTo', 'open', 'openInTerminal', 'openToSide', 'rename', 'setColor', 'setLabel'];
  assert.deepEqual(commandsFor(ctx('running')), always, 'working: none of them');
  assert.deepEqual(commandsFor(ctx('waiting')), always, 'waiting for you: none of them');
  assert.deepEqual(commandsFor(ctx('idle')), [...always, 'hideSession', 'markUnread'].sort(), 'quiet: Mark as Unread, Hide');
  assert.deepEqual(commandsFor(ctx('done')), [...always, 'hideSession', 'markRead'].sort(), 'finished, not seen yet: Mark as Read, Hide');
  assert.deepEqual(commandsFor(ctx('stale')), [...always, 'hideSession'].sort(), 'no signal: Hide');
  for (const st of ['running', 'waiting', 'done', 'idle', 'stale'] as const) {
    assert.deepEqual(commandsFor(ctx(st, true)), ['copyId', 'open', 'unhideSession'], `under "Hidden" (${st})`);
    assert.deepEqual(submenusFor(ctx(st, true)), [], 'no Label submenu there');
    assert.deepEqual(submenusFor(ctx(st)), ['sessionTree.labelMenu']);
  }
  const added = ['markRead', 'markUnread', 'hideSession', 'unhideSession'];
  for (const row of ['otherSession', 'otherFolder', 'otherProject', 'otherAgent', 'agent', 'line', 'folder', 'project', 'older', 'hidden', 'setup']) {
    assert.deepEqual(commandsFor(row).filter((x) => added.includes(x)), [], `${row}: none of them`);
  }
  assert.deepEqual(commandsFor('hidden'), [], 'the "Hidden" row has no menu');
  // Open, to the Side, in Terminal; Rename… (the command F2 runs: the menu shows the key), Colour…, Label,
  // Move to…; Copy Session ID; Read / Unread and Hide together at the end (they change how it is counted)
  const group = (cmd: string) => items.find((m) => m.command === `sessionTree.${cmd}`)?.group;
  const sessionRow = (cmd: string) => items.find((m) => (m.command ?? m.submenu) === `sessionTree.${cmd}` && matches(m.when, 'sessionIdle'))?.group;
  assert.deepEqual(
    [group('open'), group('openToSide'), group('openInTerminal'), sessionRow('rename'), sessionRow('setColor'), sessionRow('labelMenu'), sessionRow('moveTo'), group('copyId'), group('markRead'), group('markUnread'), group('hideSession'), group('unhideSession')],
    ['1_open@1', '1_open@2', '1_open@3', '2_edit@1', '2_edit@2', '2_edit@3', '2_edit@4', '3_copy@1', '4_state@1', '4_state@1', '4_state@2', '4_state@2'],
  );
  assert.equal(keysOf('rename'), 'f2', 'Rename… in the menu is the command F2 runs');
  assert.ok(!items.some((m) => m.command === 'sessionTree.renameSession' || m.command === 'sessionTree.renameFolder' || m.command === 'sessionTree.setFolderColor'), 'one Rename… and one Colour… for folders and sessions');
  assert.deepEqual(
    ['renameSession', 'rename', 'setColor', 'openToSide', 'openInTerminal'].map((x) => [titles[`sessionTree.${x}`], c.menus.commandPalette.find((m: Entry) => m.command === `sessionTree.${x}`)?.when]),
    [['Rename…', 'false'], ['Rename…', 'false'], ['Colour…', 'false'], ['Open to the Side', 'false'], ['Open in Terminal', 'false']],
    'they need a row',
  );
  for (const cmd of added) assert.equal(c.menus.commandPalette.find((x: Entry) => x.command === `sessionTree.${cmd}`)?.when, 'false', `${cmd}: needs a row`);
  // a pinned row: the menu of its state, and Unpin right after Move to…; a folder with one: Unpin All
  for (const st of ['running', 'waiting', 'done', 'idle', 'stale'] as const) {
    const pinned = sessionContext({ status: st, pinned: true });
    assert.equal(pinned, `${ctx(st)}Pinned`);
    assert.deepEqual(commandsFor(pinned), [...commandsFor(ctx(st)), 'unpin'].sort(), `pinned (${st}): Unpin too`);
    assert.deepEqual(submenusFor(pinned), ['sessionTree.labelMenu']);
    assert.ok(!commandsFor(ctx(st)).includes('unpin'), `not pinned (${st}): no Unpin`);
    assert.equal(sessionContext({ status: st, hidden: true, pinned: true }), 'hiddenSession', 'under "Hidden" as any hidden one');
  }
  assert.deepEqual(commandsFor('folderPinned'), [...commandsFor('folder'), 'unpinAll'].sort());
  assert.ok(!commandsFor('folder').includes('unpinAll'));
  for (const m of items) if (m.group?.includes('@')) assert.ok(Number(m.group.split('@')[1]) > 0, `${m.command ?? m.submenu}: an order VS Code reads (${m.group})`);
  const sessionGroup = (cmd: string) => items.find((m) => m.command === `sessionTree.${cmd}` && matches(m.when, 'sessionIdlePinned'))?.group;
  const folderGroup = (cmd: string) => items.find((m) => m.command === `sessionTree.${cmd}` && matches(m.when, 'folderPinned'))?.group;
  assert.deepEqual(
    [folderGroup('rename'), folderGroup('setColor'), sessionGroup('moveTo'), sessionGroup('unpin'), folderGroup('moveTo'), folderGroup('unpinAll')],
    ['2_edit@1', '2_edit@2', '2_edit@4', '2_edit@5', '2_edit@4', '2_edit@5'],
  );
  assert.deepEqual(
    ['unpin', 'unpinAll', 'moveUp', 'moveDown'].map((x) => [titles[`sessionTree.${x}`], c.menus.commandPalette.find((m: Entry) => m.command === `sessionTree.${x}`)?.when]),
    [['Unpin', 'false'], ['Unpin All', 'false'], ['Move Session Up', 'false'], ['Move Session Down', 'false']],
  );
  // keys while the tree has the focus (not in its find field): Alt+↑ / Alt+↓, F2 and Delete on a folder
  const keys = Object.fromEntries((c.keybindings as { command: string; key: string; mac?: string; when: string }[]).map((k) => [k.command.replace('sessionTree.', ''), k]));
  const inTree = 'focusedView == sessionTree.view && !inputFocus';
  assert.deepEqual(
    ['moveUp', 'moveDown', 'rename', 'deleteFolder'].map((x) => [keys[x]?.key, keys[x]?.mac, keys[x]?.when]),
    [['alt+up', undefined, inTree], ['alt+down', undefined, inTree], ['f2', undefined, inTree], ['delete', 'cmd+backspace', inTree]],
  );
});

test('tree: a task started in the background — a row under its quiet session (no line of its own), the tooltip and the second line count it', () => {
  const { store, tree, item } = setup();
  const now = Date.now();
  const ts = new Date(now - 30_000).toISOString();
  fs.appendFileSync(
    path.join(store.transcriptDirs[0], `${IDLE}.jsonl`),
    [
      { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_bg1', name: 'Bash', input: { command: 'npm run dev', description: 'Start the dev server', run_in_background: true } }] } },
      { type: 'user', timestamp: ts, toolUseResult: { stdout: '', stderr: '', backgroundTaskId: 'bdev' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_bg1', content: 'started' }] } },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n',
  );
  const reg = path.join(process.env.CLAUDE_CONFIG_DIR!, 'sessions');
  fs.mkdirSync(reg, { recursive: true });
  fs.writeFileSync(path.join(reg, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: IDLE, startedAt: now - 120_000 }));
  store.refresh();
  const row = tree.sessionNode(IDLE);
  assert.equal(store.get(IDLE)?.status, 'idle');
  const kids = tree.getChildren(row);
  assert.deepEqual(kids.map((n) => n.kind), ['agent']);
  const it = item(kids[0]);
  assert.deepEqual([it.label, it.description, it.collapsibleState], ['Start the dev server', 'in the background', TreeItemCollapsibleState.None]);
  assert.match(path.basename((it.iconPath as { dark: { path: string } }).dark.path), /^r\d-dark\.svg$/, 'the icon of a working agent');
  assert.equal(it.command?.command, 'sessionTree.open');
  assert.equal(item(row).collapsibleState, TreeItemCollapsibleState.Expanded, 'the session row opens with it');
  const tip = (n: Node) => String((tree.resolveTreeItem(tree.getTreeItem(n), n).tooltip as MarkdownString).value);
  assert.match(tip(row), /1 task in the background/);
  assert.doesNotMatch(tip(row), /Sub-agent/, 'not counted as a sub-agent');
  assert.match(tip(kids[0]), /Running in the background/);
  assert.match(tip(kids[0]), /Shell command/);
  settings.showSessionActivity = false;
  assert.doesNotMatch(tip(kids[0]), /Shell command/, 'its tool only with showSessionActivity');
  delete settings.showSessionActivity;
  // the second line: a quiet session with a task gets one; the task none (also with agent lines)
  tree.setSecondLine(true);
  const lined = tree.getChildren(row);
  assert.deepEqual(lined.map((n) => n.kind), ['line', 'agent']);
  assert.deepEqual([item(lined[0]).label, (item(lined[0]).iconPath as ThemeIcon).id], ['1 task in the background', 'server-process']);
  assert.deepEqual(tree.getChildren(lined[1]), [], 'no line under the task');
  assert.equal(item(lined[1]).collapsibleState, TreeItemCollapsibleState.None);
  assert.equal(tree.getChildren(tree.sessionNode(IN_FOLDER))[0]?.kind, undefined, 'a quiet session without one: no line, as before');
  // its process is gone: no row, no line
  fs.writeFileSync(path.join(reg, `${process.pid}.json`), JSON.stringify({ pid: 2_147_483_000, sessionId: IDLE, startedAt: now - 120_000 }));
  store.refresh();
  assert.deepEqual(tree.getChildren(row), []);
  assert.doesNotMatch(tip(row), /in the background/);
});

test('tree: the rows of a session — its own, its sub-agents\', tasks\' and second lines (a tab coming to the front leaves such a selection)', () => {
  const S = IDLE;
  const own: Node[] = [
    { kind: 'session', id: S },
    { kind: 'agent', sessionId: S, id: 'a1' },
    { kind: 'agent', sessionId: S, id: 'toolu_bg1' },
    { kind: 'line', sessionId: S },
    { kind: 'aline', sessionId: S, id: 'a1' },
    { kind: 'xsession', project: 'p', id: S },
    { kind: 'xagent', project: 'p', sessionId: S, id: 'a1' },
  ];
  for (const n of own) assert.equal(rowOfSession(n, S), true, n.kind);
  const others: Node[] = [{ kind: 'session', id: DONE }, { kind: 'agent', sessionId: DONE, id: 'a1' }, { kind: 'folder', id: S }, { kind: 'older' }, { kind: 'hidden' }, { kind: 'project', key: S }];
  for (const n of others) assert.equal(rowOfSession(n, S), false, n.kind);
});

test('colours: a session\'s own colour wins over its label\'s (name and tooltip title); "No colour" gives back the label\'s', () => {
  const { store, tree, item } = setup();
  const deco = new SessionDecorations(store);
  const colorOf = (sid: string) => (deco.provideFileDecoration(sessionUri(sid) as any) as unknown as FileDecoration | undefined)?.color?.id;
  const tip = (sid: string) => {
    const n = tree.sessionNode(sid);
    return tree.resolveTreeItem(item(n) as any, n).tooltip as unknown as MarkdownString;
  };
  assert.equal(colorOf(IDLE), undefined, 'no label, no colour: the normal text');
  const l = model.addLabel(store.state, 'Review', 'pink');
  model.setLabel(store.state, IDLE, l.id);
  store.refresh();
  assert.equal(colorOf(IDLE), 'sessionTree.color.pink', "the label's colour");
  model.setSessionColor(store.state, IDLE, 'blue');
  model.setSessionColor(store.state, DONE, 'red');
  store.refresh();
  assert.equal(store.get(IDLE)?.color, 'blue');
  assert.equal(colorOf(IDLE), 'sessionTree.color.blue', 'its own colour over the label\'s');
  assert.equal(colorOf(DONE), 'sessionTree.color.red', 'a colour without a label');
  const t = tip(IDLE);
  assert.equal(t.supportHtml, true);
  assert.ok(t.value.startsWith(`<span style="color:var(--vscode-sessionTree-color-blue);">**Quiet**</span>  \n\`${IDLE}\`\n\n`), 'the title in its colour, the id right under it');
  assert.match(t.value, /<span style="color:var\(--vscode-sessionTree-color-pink\);">\$\(tag\) Review<\/span>/, 'the label in its colour');
  assert.ok(!t.value.trimEnd().endsWith(`\`${IDLE}\``), 'no longer at the bottom');
  assert.match(tip(DONE).value, /<span style="color:var\(--vscode-charts-green\);">\$\(pass-filled\) Finished — not seen yet<\/span>/, 'the status in its colour');
  // the tooltip is made on the first hover and kept until the row is drawn again: a colour redraws it
  const fired: unknown[] = [];
  tree.onDidChangeTreeData((e) => fired.push(e));
  const node = tree.sessionNode(IDLE);
  model.setSessionColor(store.state, IDLE, null);
  store.commit();
  assert.ok(fired.some((e) => e === undefined || (Array.isArray(e) && e.some((n) => JSON.stringify(n) === JSON.stringify(node)))), '"No colour" redraws that row');
  assert.equal(colorOf(IDLE), 'sessionTree.color.pink', '"No colour": the label\'s again');
  assert.ok(tip(IDLE).value.startsWith('<span style="color:var(--vscode-sessionTree-color-pink);">**Quiet**</span>'), 'its tooltip too');
  deco.dispose();
});

test('tooltips: inColor keeps only a theme colour id, the text stays escaped markdown', () => {
  assert.equal(inColor('charts.blue', 'x'), '<span style="color:var(--vscode-charts-blue);">x</span>');
  assert.equal(inColor(undefined, 'x'), 'x');
  assert.equal(inColor('red;background:url(x)', 'x'), 'x', 'nothing but a theme colour id');
  const { store, tree, item } = setup();
  const f = store.get(IDLE)!.file!;
  fs.appendFileSync(f, JSON.stringify({ type: 'custom-title', sessionId: IDLE, customTitle: '<img src=x onerror=alert(1)> *bold*' }) + '\n');
  store.refresh();
  const n = tree.sessionNode(IDLE);
  const v = String((tree.resolveTreeItem(item(n) as any, n).tooltip as unknown as MarkdownString).value);
  assert.doesNotMatch(v, /(^|[^\\])<img/, 'a title cannot bring its own HTML');
  assert.ok(v.includes('\\<img') && v.includes('\\*bold\\*'), 'it shows as text');
});

