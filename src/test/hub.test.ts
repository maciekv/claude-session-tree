/**
 * ProjectHub (sessionTree.showAllProjects) outside VS Code: the shared folder of one window, with a
 * small stand-in for the few vscode APIs it uses. Other windows are played by files written here.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as model from '../core/model';
import { hashKey, HEARTBEAT_MS, OpenRequest, readPublished, writePrivate, writeRequest } from '../core/projects';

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
const folderUri = (p: string) => ({ scheme: 'file', fsPath: p, path: p, toString: () => `file://${p}` });
const vscodeStub = {
  EventEmitter,
  workspace: {
    name: 'shop-app',
    workspaceFile: undefined as unknown,
    workspaceFolders: [] as { uri: ReturnType<typeof folderUri> }[],
  },
};
const load = (Module as any)._load;
(Module as any)._load = function (request: string, ...rest: unknown[]) {
  return request === 'vscode' ? vscodeStub : load.call(this, request, ...rest);
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ProjectHub } = require('../projects') as typeof import('../projects');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const nodeFs = require('fs') as typeof fs;

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'st-hub-')));
  const folder = path.join(root, 'shop-app');
  fs.mkdirSync(folder, { recursive: true });
  vscodeStub.workspace.workspaceFolders = [{ uri: folderUri(folder) }];
  const storage = path.join(root, 'globalStorage');
  const warnings: string[] = [];
  const log = { warn: (m: string) => warnings.push(m), info: () => undefined };
  const hub = new ProjectHub({ scheme: 'file', fsPath: storage } as any, log as any);
  return { root, folder, storage, hub, warnings };
}

/** Another window's published file. */
function publishOther(dir: string, name: string, over: Record<string, unknown> = {}) {
  const key = `f:/w/${name}`;
  const file = path.join(dir, `${hashKey(key)}.json`);
  writePrivate(file, JSON.stringify({ v: 1, key, name, folders: [`file:///w/${name}`], paths: [`/w/${name}`], dirs: [`-w-${name}`], state: model.emptyState(), at: Date.now(), ...over }));
  return { key, file };
}

test('hub: a request that waits before the mode is on is taken when it is turned on (a window opened for it)', () => {
  const e = setup();
  const own = e.hub.own!;
  const requests = path.join(e.storage, 'open');
  fs.mkdirSync(requests, { recursive: true });
  const id = writeRequest(requests, own.key, 'sess-1', Date.now());
  const taken: OpenRequest[] = [];
  e.hub.onDidRequestOpen((r) => taken.push(...r));
  e.hub.claimNow();
  assert.equal(taken.length, 0, 'off: nothing taken');
  // the start of a window with the mode on: no folder event comes for a file that is already there
  e.hub.setEnabled(true);
  e.hub.claimNow();
  assert.deepEqual(taken.map((r) => [r.id, r.session]), [[id, 'sess-1']]);
  assert.equal(e.hub.pending(id), false);
  e.hub.dispose();
});

test('hub: another window\'s change is read again; one that only writes its time is not a change; open while it keeps writing', () => {
  const e = setup();
  e.hub.setEnabled(true);
  const dir = e.hub.projectsDir!;
  const fresh = Date.now();
  const billing = publishOther(dir, 'billing', { pid: process.ppid, at: fresh });
  let p = e.hub.published().find((x) => x.key === billing.key)!;
  assert.equal(p.open, true, 'its process runs and its file is fresh');
  assert.deepEqual(Object.keys(p.state.folders), []);
  // the other window adds a folder: read again
  const state = model.emptyState();
  model.addFolder(state, 'Bugs', null);
  publishOther(dir, 'billing', { pid: process.ppid, at: fresh, state });
  p = e.hub.published().find((x) => x.key === billing.key)!;
  assert.deepEqual(Object.values(p.state.folders).map((f) => f.name), ['Bugs'], 'the change is seen');
  // a heartbeat (only its time) is no change for the tree; a change of the tree is
  const changed = (e.hub as any).changedMoreThanTime.bind(e.hub) as (f: string) => boolean;
  publishOther(dir, 'billing', { pid: process.ppid, at: fresh + 60_000, state });
  assert.equal(changed(billing.file), false, 'only its time');
  model.addFolder(state, 'Ideas', null);
  publishOther(dir, 'billing', { pid: process.ppid, at: fresh + 120_000, state });
  assert.equal(changed(billing.file), true);
  // a window that ended without closing: its pid is left behind, its file stops changing
  publishOther(dir, 'billing', { pid: process.ppid, at: Date.now() - 10 * 60_000, state });
  assert.equal(e.hub.published().find((x) => x.key === billing.key)!.open, false, 'not taken for open by its pid alone');
  e.hub.dispose();
});

test('hub: a publish that failed is written on the tick; an open window writes its time every minute', () => {
  const e = setup();
  e.hub.setEnabled(true);
  const own = e.hub.own!;
  const file = path.join(e.hub.projectsDir!, `${own.hash}.json`);
  const state = model.emptyState();
  const rename = nodeFs.renameSync;
  // a virus scanner holds the file while this window publishes
  nodeFs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === file) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    return rename(from, to);
  }) as typeof fs.renameSync;
  try {
    e.hub.publish(state, []);
  } finally {
    nodeFs.renameSync = rename;
  }
  assert.equal(fs.existsSync(file), false, 'not written');
  assert.equal(e.warnings.length, 1);
  model.addFolder(state, 'Work', null); // a change meanwhile: the tick writes the current tree
  (e.hub as any).tick();
  assert.ok(Object.values(readPublished(file)!.state.folders).some((f) => f.name === 'Work'), 'written on the tick');
  assert.equal(readPublished(file)!.pid, process.pid);
  // nothing changed for a minute: written again with a new time, so the others know it is open
  const at = readPublished(file)!.at;
  (e.hub as any).tick();
  assert.equal(readPublished(file)!.at, at, 'not before a minute has passed');
  (e.hub as any).written.at = Date.now() - HEARTBEAT_MS - 1;
  (e.hub as any).tick();
  assert.ok(readPublished(file)!.at > at - HEARTBEAT_MS, 'its time is new');
  assert.equal((e.hub as any).written.at > Date.now() - 5000, true);
  e.hub.dispose();
  assert.equal(readPublished(file)!.pid, undefined, 'closed: no pid');
});

test('hub: a warning names no folder under the home folder (the log is pasted into issues)', () => {
  const e = setup();
  const home = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = e.root;
  process.env.USERPROFILE = e.root;
  try {
    // the shared folder cannot be made: a file is in its place
    fs.mkdirSync(e.storage, { recursive: true });
    fs.writeFileSync(path.join(e.storage, 'projects'), 'x');
    e.hub.setEnabled(true);
  } finally {
    process.env.HOME = home.HOME;
    process.env.USERPROFILE = home.USERPROFILE;
    if (home.HOME === undefined) delete process.env.HOME;
    if (home.USERPROFILE === undefined) delete process.env.USERPROFILE;
  }
  assert.equal(e.warnings.length, 1);
  assert.match(e.warnings[0], /^All projects: cannot watch ~/);
  assert.ok(!e.warnings[0].includes(e.root), e.warnings[0]);
  e.hub.dispose();
});
