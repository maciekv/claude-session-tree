import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as model from '../core/model';
import {
  claimRequests,
  cleanupRequests,
  comparePublished,
  compareProjects,
  displayNames,
  folderProjectKey,
  groupDirs,
  hashKey,
  normPath,
  parsePublished,
  OPEN_STALE_MS,
  parseRequest,
  processAlive,
  projectKey,
  projectListed,
  PublishedProject,
  publishedBody,
  publishedOpen,
  readPublished,
  REQUEST_TTL_MS,
  requestFile,
  requestPending,
  shownElsewhere,
  untitledWorkspaceFile,
  windowTarget,
  writePrivate,
  writeRequest,
} from '../core/projects';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'st-projects-'));
const file = (p: string, uri = `file://${p}`) => ({ scheme: 'file', path: p, uri });
const pub = (over: Partial<PublishedProject> & { key: string }): PublishedProject => ({
  v: 1,
  name: over.key,
  folders: [],
  paths: [],
  dirs: [],
  state: model.emptyState(),
  at: 1,
  ...over,
});

test('projects: paths are compared the way VS Code compares workspaces (case only on Linux)', () => {
  assert.equal(normPath('/Users/a/Shop-App/', 'darwin'), '/users/a/shop-app');
  assert.equal(normPath('/home/a/Shop-App/', 'linux'), '/home/a/Shop-App');
  assert.equal(normPath('C:/Work/Shop\\', 'win32'), 'c:\\work\\shop');
  assert.equal(normPath('C:\\', 'win32'), 'c:\\', 'a drive root keeps its separator');
  assert.equal(normPath('/', 'linux'), '/');
});

test('projects: the key of a window is its workspace file, else its single folder', () => {
  const one = { folders: [file('/w/shop-app')] };
  assert.equal(projectKey(one, 'linux'), 'f:/w/shop-app');
  assert.equal(projectKey(one, 'linux'), folderProjectKey('/w/shop-app/', 'linux'), 'a project that published nothing: the cwd of its sessions');
  assert.equal(projectKey({ folders: [file('/W/Shop-App')] }, 'darwin'), projectKey({ folders: [file('/w/shop-app')] }, 'darwin'), 'macOS: without case');
  assert.notEqual(projectKey({ folders: [file('/W/Shop-App')] }, 'linux'), projectKey({ folders: [file('/w/shop-app')] }, 'linux'));
  // a workspace file wins, also with one folder in it (VS Code finds such a window only by its file)
  const ws = { workspaceFile: file('/w/all.code-workspace'), folders: [file('/w/shop-app')] };
  assert.equal(projectKey(ws, 'linux'), 'w:/w/all.code-workspace');
  assert.equal(projectKey({ workspaceFile: { scheme: 'untitled', path: '1733316000000', uri: 'untitled:1733316000000' }, folders: [file('/a'), file('/b')] }, 'linux'), 'u:1733316000000');
  // nothing another window could tell apart
  assert.equal(projectKey({ folders: [] }), undefined);
  assert.equal(projectKey({ folders: [{ scheme: 'vscode-remote', path: '/srv/app', uri: 'vscode-remote://ssh-remote+box/srv/app' }] }), undefined);
  assert.equal(projectKey({ workspaceFile: { scheme: 'vscode-remote', path: '/x.code-workspace', uri: 'vscode-remote://x/x.code-workspace' }, folders: [] }), undefined);
  // several folders without a workspace file (VS Code always has one; still a stable key)
  assert.equal(projectKey({ folders: [file('/b'), file('/a')] }, 'linux'), projectKey({ folders: [file('/a'), file('/b')] }, 'linux'));
});

test('projects: file names come from a short hash of the key (no ":" or "\\", no long paths)', () => {
  const h = hashKey('f:c:\\work\\billing-service');
  assert.match(h, /^[0-9a-f]{16}$/);
  assert.equal(hashKey('f:c:\\work\\billing-service'), h);
  assert.notEqual(hashKey('f:c:\\work\\shop-app'), h);
});

test('projects: a published file is read defensively', () => {
  for (const raw of [undefined, null, 1, 'x', [], {}, { v: 2, key: 'f:/a' }, { v: 1 }, { v: 1, key: '' }, { v: 1, key: 3 }]) assert.equal(parsePublished(raw), undefined);
  const p = parsePublished({
    v: 1,
    key: 'f:/w/shop-app',
    name: '  Shop App ',
    folders: ['file:///w/shop-app', 7, ''],
    paths: ['/w/shop-app'],
    dirs: ['-w-shop-app', '../etc', 'a/b', 'c\\d', '..', '.'],
    state: { folders: { f1: { name: 'Bugs', parent: null, color: 'red' } }, placement: { s1: 'f1', s2: 'gone' }, seen: { s1: 5 } },
    pid: 123,
    at: 42,
  })!;
  assert.equal(p.name, 'Shop App');
  assert.deepEqual(p.folders, ['file:///w/shop-app']);
  assert.deepEqual(p.dirs, ['-w-shop-app'], 'folder names only, never a path');
  assert.deepEqual(p.state.placement, { s1: 'f1' }, 'the tree state is normalized');
  assert.equal(p.state.folders.f1.color, 'red');
  assert.equal(p.pid, 123);
  assert.equal(p.at, 42);
  for (const pid of [0, -1, 1.5, '1']) assert.equal(parsePublished({ v: 1, key: 'k', pid })?.pid, undefined);
  assert.equal(parsePublished({ v: 1, key: 'k', paths: ['/w/billing-service'] })?.name, 'billing-service', 'no name: its folder');
  // what decides a new write leaves the time out
  assert.equal(publishedBody({ ...p, at: 1 } as PublishedProject), publishedBody({ ...p, at: 2 } as PublishedProject));
  assert.notEqual(publishedBody(p), publishedBody({ ...p, pid: undefined }));
});

test('projects: published files are written whole and readable only by the user', () => {
  const dir = tmp();
  const f = path.join(dir, 'projects', 'abc.json');
  writePrivate(f, JSON.stringify(pub({ key: 'f:/w/a' })));
  assert.equal(readPublished(f)?.key, 'f:/w/a');
  assert.deepEqual(fs.readdirSync(path.dirname(f)), ['abc.json'], 'no temp file left');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(f)).mode & 0o777, 0o700);
  }
  fs.writeFileSync(f, '{"v":1,');
  assert.equal(readPublished(f), undefined, 'half a file');
  assert.equal(readPublished(path.join(dir, 'none.json')), undefined);
});

test('projects: whether the window of a published project still runs', () => {
  assert.equal(processAlive(process.pid), true);
  assert.equal(processAlive(undefined), false);
  assert.equal(processAlive(0), false);
  assert.equal(processAlive(2 ** 22 + 12345), false);
});

test('projects: every transcript folder belongs to one project — this window first, a folder open alone before a multi-root one', () => {
  const own = { dirs: ['-w-shop-app'], paths: ['/w/shop-app'] };
  const multi = pub({ key: 'w:/w/all.code-workspace', folders: ['file:///w/billing', 'file:///w/shop-app'], paths: ['/w/billing', '/w/shop-app'], dirs: ['-w-billing', '-w-shop-app'] });
  const single = pub({ key: 'f:/w/billing', folders: ['file:///w/billing'], paths: ['/w/billing'], dirs: ['-w-billing'] });
  const groups = groupDirs(own, [multi, single], [], 'linux');
  const byKey = new Map(groups.map((g) => [g.key, g.dirs]));
  assert.deepEqual(byKey.get('f:/w/billing'), ['-w-billing'], 'the folder open on its own wins');
  assert.deepEqual(byKey.get('w:/w/all.code-workspace'), [], "this window's folder is not listed again");
  // folders nobody published: one project per cwd; a cwd a published project has open joins it
  const found = [
    { dir: '-w-docs', cwd: '/w/docs' },
    { dir: '-w-docs-old', cwd: '/w/docs' },
    { dir: '-w-billing-2', cwd: '/w/billing' },
    { dir: '-w-shop-app-x', cwd: '/w/shop-app' },
    { dir: '-w-unknown' },
    { dir: '-w-shop-app' },
  ];
  const all = groupDirs(own, [multi, single], found, 'linux');
  const get = (k: string) => all.find((g) => g.key === k);
  assert.deepEqual(get('f:/w/docs')?.dirs, ['-w-docs', '-w-docs-old']);
  assert.equal(get('f:/w/docs')?.cwd, '/w/docs');
  assert.deepEqual(get('f:/w/billing')?.dirs, ['-w-billing', '-w-billing-2'], 'joined to the published project that has its cwd open');
  assert.ok(!all.some((g) => g.dirs.includes('-w-shop-app-x')), "a cwd open in this window is this window's");
  assert.ok(!all.some((g) => g.dirs.includes('-w-shop-app')), 'never twice');
  assert.deepEqual(get('d:-w-unknown')?.dirs, ['-w-unknown'], 'no cwd known: the folder alone');
  // Windows: folder names and paths without case
  const win = groupDirs({ dirs: ['C--W-Shop'], paths: ['C:\\W\\Shop'] }, [], [{ dir: 'c--w-shop' }, { dir: 'c--w-x', cwd: 'c:\\w\\shop' }], 'win32');
  assert.deepEqual(win, []);
});

test('projects: an open window\'s copy takes a folder before a closed one\'s, whatever is more specific', () => {
  const own = { dirs: ['-w-shop-app'], paths: ['/w/shop-app'] };
  // /w/app was once open on its own (that window is closed now); today it is part of the open workspace W
  const closedApp = { ...pub({ key: 'f:/w/app', folders: ['file:///w/app'], paths: ['/w/app'], dirs: ['-w-app'], at: 500 }), open: false };
  const openW = { ...pub({ key: 'w:/w/W.code-workspace', folders: ['file:///w/app', 'file:///w/lib'], paths: ['/w/app', '/w/lib'], dirs: ['-w-app', '-w-lib'], at: 100 }), open: true };
  const found = [{ dir: '-w-app-2', cwd: '/w/app' }];
  for (const order of [[closedApp, openW], [openW, closedApp]]) {
    const g = new Map(groupDirs(own, order, found, 'linux').map((x) => [x.key, x.dirs]));
    assert.deepEqual(g.get('w:/w/W.code-workspace'), ['-w-app', '-w-lib', '-w-app-2'], 'the open workspace takes the folder, and a cwd it has open');
    assert.deepEqual(g.get('f:/w/app'), [], 'the closed copy gets nothing another window has open');
  }
  // two open windows: the more specific one (the folder on its own), not the one that wrote last
  const openApp = { ...closedApp, open: true, at: 50 };
  assert.deepEqual(new Map(groupDirs(own, [openW, openApp], [], 'linux').map((x) => [x.key, x.dirs])).get('f:/w/app'), ['-w-app']);
  assert.ok(comparePublished(openApp, { ...openApp, at: 999 }) === 0, 'open windows are not ranked by time (they write in turn)');
  // two closed copies: the one written last
  const closedW = { ...openW, open: false, at: 900 };
  assert.deepEqual(new Map(groupDirs(own, [closedApp, closedW], [], 'linux').map((x) => [x.key, x.dirs])).get('w:/w/W.code-workspace'), ['-w-app', '-w-lib']);
  assert.deepEqual(new Map(groupDirs(own, [{ ...closedApp, at: 999 }, closedW], [], 'linux').map((x) => [x.key, x.dirs])).get('f:/w/app'), ['-w-app']);
});

test('projects: a window counts as open while its process runs and it keeps writing its file', () => {
  const now = 10_000_000;
  const alive = () => true;
  assert.equal(publishedOpen({ pid: 4242, at: now - 1000 }, now, 1, alive), true);
  assert.equal(publishedOpen({ pid: 4242, at: now - OPEN_STALE_MS - 1 }, now, 1, alive), false, 'it stopped writing: it ended without closing, the pid may be another program now');
  assert.equal(publishedOpen({ pid: 4242, at: now + OPEN_STALE_MS + 1 }, now, 1, alive), false, 'nor a time far ahead');
  assert.equal(publishedOpen({ pid: 4242, at: now }, now, 1, () => false), false, 'its process is gone');
  assert.equal(publishedOpen({ at: now }, now, 1, alive), false, 'closed: no pid');
  assert.equal(publishedOpen({ pid: 1, at: now }, now, 1, alive), false, 'this window');
  assert.equal(publishedOpen({ pid: process.pid, at: Date.now() }, Date.now(), process.pid + 1), true, 'a real process');
});

test('projects: listed only with recent activity or something going on; shown without "Older"', () => {
  const cutoff = 1000;
  assert.equal(projectListed([{ status: 'idle', lastActivity: 999 }], cutoff), false);
  assert.equal(projectListed([{ status: 'idle', lastActivity: 999, folderId: 'f1' }], cutoff), false, 'an old session in a folder alone does not list it');
  assert.equal(projectListed([{ status: 'idle', lastActivity: 1000 }], cutoff), true);
  for (const status of ['running', 'waiting', 'done', 'stale'] as const) assert.equal(projectListed([{ status, lastActivity: 1 }], cutoff), true, status);
  assert.equal(shownElsewhere({ status: 'idle', lastActivity: 1 }, cutoff), false, 'would be under "Older"');
  assert.equal(shownElsewhere({ status: 'idle', lastActivity: 1, folderId: 'f1' }, cutoff), true, 'a folder shows all its sessions');
  assert.equal(shownElsewhere({ status: 'waiting', lastActivity: 1 }, cutoff), true);
  assert.equal(shownElsewhere({ status: 'idle', lastActivity: 2000 }, cutoff), true);
  assert.equal(shownElsewhere({ status: 'idle', lastActivity: 1, pinned: true }, cutoff), true, 'a pinned one never goes under "Older"');
});

test('projects: alphabetical without case, numbers in order, a stable order for equal names', () => {
  const ps = [
    { key: 'b', name: 'shop-app' },
    { key: 'a', name: 'Billing' },
    { key: 'c', name: 'app10' },
    { key: 'd', name: 'app9' },
    { key: 'f', name: 'Shop-App' },
  ];
  assert.deepEqual([...ps].sort(compareProjects).map((p) => p.key), ['d', 'c', 'a', 'b', 'f']);
});

test('projects: two projects of one name are told apart by the folder above them', () => {
  const names = displayNames([
    { key: 'f:/work/app', name: 'app', path: '/work/app' },
    { key: 'f:/home/app', name: 'App', path: '/home/app' },
    { key: 'f:/x/one/app', name: 'tools', path: '/x/one/tools' },
  ]);
  assert.equal(names.get('f:/work/app'), 'app — work');
  assert.equal(names.get('f:/home/app'), 'App — home');
  assert.equal(names.get('f:/x/one/app'), 'tools');
  const same = displayNames([
    { key: 'f:/a/src/app', name: 'app', path: '/a/src/app' },
    { key: 'f:/b/src/app', name: 'app', path: '/b/src/app' },
  ]);
  assert.match(same.get('f:/a/src/app')!, /^app — [0-9a-f]{6}$/, 'the same folder above: a short id');
  assert.notEqual(same.get('f:/a/src/app'), same.get('f:/b/src/app'));
});

test('projects: which window to bring to the front — a workspace by its file, a folder window by its folder', () => {
  assert.deepEqual(windowTarget({ published: pub({ key: 'w', workspaceFile: 'file:///w/all.code-workspace', folders: ['file:///w/a'] }) }), { uri: 'file:///w/all.code-workspace' });
  assert.deepEqual(windowTarget({ published: pub({ key: 'f', folders: ['file:///w/a'] }) }), { uri: 'file:///w/a' });
  assert.equal(windowTarget({ published: pub({ key: 'm', folders: ['file:///w/a', 'file:///w/b'] }) }), undefined, 'a folder of several: VS Code would open a second window');
  assert.deepEqual(windowTarget({ cwd: '/w/docs' }), { path: '/w/docs' }, 'nothing published: the cwd of its sessions');
  assert.equal(windowTarget({}), undefined);
  const gs = path.join('/data', 'User', 'globalStorage', 'pub.ext');
  assert.equal(untitledWorkspaceFile(gs, '1733316000000'), path.join('/data', 'Workspaces', '1733316000000', 'workspace.json'));
  assert.equal(untitledWorkspaceFile(gs, '../../x'), undefined);
});

test('requests: only the window of the project takes it; written whole; a garbage file is left until it is old', () => {
  const dir = tmp();
  const now = Date.now();
  const id = writeRequest(dir, 'f:/w/billing', 'sess-1', now);
  assert.equal(requestPending(dir, id), true);
  assert.deepEqual(fs.readdirSync(dir), [`${id}.json`], 'no temp file');
  assert.deepEqual(claimRequests(dir, 'f:/w/shop-app', now).claimed, [], 'not ours');
  assert.equal(requestPending(dir, id), true);
  const r = claimRequests(dir, 'f:/w/billing', now + 1000);
  assert.deepEqual(r.claimed.map((x) => [x.id, x.session, x.project]), [[id, 'sess-1', 'f:/w/billing']]);
  assert.equal(requestPending(dir, id), false);
  assert.deepEqual(fs.readdirSync(dir), [`${id}.json.taken`], 'claimed and removed; its mark stays until the cleanup');
  assert.deepEqual(claimRequests(dir, 'f:/w/billing', now).claimed, [], 'once');
  // a file that is not a request
  fs.writeFileSync(path.join(dir, 'junk.json'), 'not json');
  claimRequests(dir, 'f:/w/billing', now);
  assert.ok(fs.existsSync(path.join(dir, 'junk.json')), 'fresh: left');
  claimRequests(dir, 'f:/w/billing', now + REQUEST_TTL_MS + 5000);
  assert.ok(!fs.existsSync(path.join(dir, 'junk.json')), 'old: dropped');
  assert.equal(parseRequest({ v: 1, id: 'a', project: 'p', session: 'x y', at: 1 }), undefined, 'a session id is an id');
  assert.equal(parseRequest({ v: 1, id: 'a', project: 'p', session: 's', at: '1' }), undefined);
});

test('requests: a file that cannot be removed does not stop the claim (a virus scanner holds it)', () => {
  const dir = tmp();
  const now = Date.now();
  // an old "request" that is a folder: removing it fails
  fs.mkdirSync(path.join(dir, '0-old.json'));
  fs.utimesSync(path.join(dir, '0-old.json'), (now - REQUEST_TTL_MS - 5000) / 1000, (now - REQUEST_TTL_MS - 5000) / 1000);
  const id = writeRequest(dir, 'f:/w/billing', 'sess-1', now);
  // the request itself is held: taken (its mark is made), not removed
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeFs = require('fs') as typeof fs;
  const rm = nodeFs.rmSync;
  nodeFs.rmSync = ((p: fs.PathLike, o?: fs.RmOptions) => {
    if (String(p) === requestFile(dir, id)) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return rm(p, o);
  }) as typeof fs.rmSync;
  let r: ReturnType<typeof claimRequests>;
  let again: ReturnType<typeof claimRequests>;
  try {
    r = claimRequests(dir, 'f:/w/billing', now);
    again = claimRequests(dir, 'f:/w/billing', now + 1000);
  } finally {
    nodeFs.rmSync = rm;
  }
  assert.deepEqual(r.claimed.map((x) => x.id), [id], 'taken all the same: it is opened');
  assert.deepEqual(again.claimed, [], 'the request left behind is not taken a second time: its mark is there');
  assert.equal(requestPending(dir, id), false);
  assert.ok(fs.existsSync(requestFile(dir, id)), 'the request file is left');
  claimRequests(dir, 'f:/w/billing', now + REQUEST_TTL_MS + 5000);
  assert.ok(!fs.existsSync(requestFile(dir, id)), '…and dropped once it expired');
  assert.equal(cleanupRequests(dir, now + 2 * REQUEST_TTL_MS + 60_000), 1, 'its mark goes after the request');
});

test('requests: one older than two minutes is dropped by any window, also one from the future', () => {
  const dir = tmp();
  const now = Date.now();
  const old = writeRequest(dir, 'f:/w/billing', 'sess-1', now - REQUEST_TTL_MS - 1000);
  const future = writeRequest(dir, 'f:/w/billing', 'sess-2', now + REQUEST_TTL_MS + 1000);
  const fresh = writeRequest(dir, 'f:/w/billing', 'sess-3', now - 1000);
  assert.deepEqual(claimRequests(dir, 'f:/w/other', now).claimed, []);
  assert.equal(requestPending(dir, old), false, 'expired: dropped by a window it is not for');
  assert.equal(requestPending(dir, future), false);
  assert.equal(requestPending(dir, fresh), true);
});

test('requests: leftovers of killed writers and claimers go once they are old', () => {
  const dir = tmp();
  const now = Date.now();
  const touch = (name: string, at: number) => {
    fs.writeFileSync(path.join(dir, name), '{}');
    fs.utimesSync(path.join(dir, name), at / 1000, at / 1000);
  };
  touch('a.json.1.ab.tmp', now - REQUEST_TTL_MS - 1000);
  touch('b.json.claimed-1-ab', now - REQUEST_TTL_MS - 1000); // an earlier version's claim
  touch('c.json.1.cd.tmp', now);
  touch('d.json', now - REQUEST_TTL_MS - 1000);
  touch('e.json.taken', now - 2 * REQUEST_TTL_MS - 1000);
  touch('f.json.taken', now - REQUEST_TTL_MS - 1000);
  assert.equal(cleanupRequests(dir, now), 3);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['c.json.1.cd.tmp', 'd.json', 'f.json.taken'], 'requests are left to the claim; a mark outlives its request');
});

test('requests: windows racing for the same requests — each request is taken exactly once', async () => {
  const dir = tmp();
  const now = Date.now();
  const ids = Array.from({ length: 60 }, (_, i) => writeRequest(dir, 'f:/w/billing', `sess-${i}`, now));
  const mod = path.resolve(__dirname, '..', 'core', 'projects.js');
  const script = `const p = require(${JSON.stringify(mod)}); const out = []; for (let i = 0; i < 20; i++) out.push(...p.claimRequests(${JSON.stringify(dir)}, 'f:/w/billing', Date.now()).claimed.map((r) => r.id)); console.log(JSON.stringify(out));`;
  const run = () =>
    new Promise<string[]>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
      let text = '';
      child.stdout.on('data', (d) => (text += d));
      child.on('error', reject);
      child.on('close', () => resolve(JSON.parse(text || '[]')));
    });
  const results = await Promise.all([run(), run(), run(), run()]);
  const taken = results.flat();
  assert.equal(taken.length, ids.length, 'none twice, none lost');
  assert.deepEqual([...taken].sort(), [...ids].sort());
  assert.deepEqual(fs.readdirSync(dir).sort(), ids.map((id) => `${id}.json.taken`).sort(), 'only the marks are left');
  assert.equal(cleanupRequests(dir, Date.now() + 2 * REQUEST_TTL_MS + 1000), ids.length);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(requestFile(dir, 'x'), path.join(dir, 'x.json'));
});

test('all projects: the setting is off by default; the "…" menu shows one of a pair (no check marks in VS Code 1.90); other projects only open and copy', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pkg = require('../../package.json');
  const c = pkg.contributes;
  assert.equal(c.configuration.properties['sessionTree.showAllProjects'].default, false);
  const titles = Object.fromEntries(c.commands.map((x: { command: string; title: string }) => [x.command, x.title]));
  assert.equal(titles['sessionTree.showAllProjects'], 'Show All Projects');
  assert.equal(titles['sessionTree.hideAllProjects'], 'Show Only This Project');
  type Entry = { command: string; when?: string; group?: string };
  const menu = (list: Entry[], command: string) => list.find((m) => m.command === command);
  // in "…" → View (sessionTree.viewMenu, checked with the second line's test)
  const show = menu(c.menus['sessionTree.viewMenu'], 'sessionTree.showAllProjects')!;
  const hide = menu(c.menus['sessionTree.viewMenu'], 'sessionTree.hideAllProjects')!;
  assert.equal(show.group, hide.group);
  assert.equal(show.when, '!config.sessionTree.showAllProjects');
  assert.equal(hide.when, 'config.sessionTree.showAllProjects');
  assert.equal(menu(c.menus.commandPalette, 'sessionTree.showAllProjects')?.when, '!config.sessionTree.showAllProjects');
  assert.equal(menu(c.menus.commandPalette, 'sessionTree.hideAllProjects')?.when, 'config.sessionTree.showAllProjects');
  // which row menus a contextValue gets (the two forms package.json uses: == and =~ /…/)
  const matches = (when: string | undefined, viewItem: string): boolean => {
    const eq = /viewItem == (\w+)/.exec(when ?? '');
    if (eq) return eq[1] === viewItem;
    const re = /viewItem =~ \/(.+)\/(?:\s|$)/.exec(when ?? '');
    return re ? new RegExp(re[1]).test(viewItem) : false;
  };
  const commandsFor = (viewItem: string) => [...new Set((c.menus['view/item/context'] as Entry[]).filter((m) => matches(m.when, viewItem)).map((m) => m.command))].sort();
  assert.deepEqual(commandsFor('otherSession'), ['sessionTree.copyId', 'sessionTree.open'], 'read-only: open and copy the id');
  for (const ro of ['otherProject', 'otherFolder', 'otherAgent', 'line']) assert.deepEqual(commandsFor(ro), [], `${ro}: no menu`);
  assert.deepEqual(commandsFor('project'), ['sessionTree.newFolder', 'sessionTree.newSession'], "this window's project row: new session / folder at its top");
  assert.ok(commandsFor('session').includes('sessionTree.setLabel') && commandsFor('folder').includes('sessionTree.deleteFolder'), 'own rows as before');
  const submenusFor = (viewItem: string) => (c.menus['view/item/context'] as (Entry & { submenu?: string })[]).filter((m) => m.submenu && matches(m.when, viewItem)).map((m) => m.submenu);
  assert.deepEqual(submenusFor('session'), ['sessionTree.labelMenu'], 'Label ▸ on own sessions');
  for (const ro of ['otherProject', 'otherFolder', 'otherSession', 'otherAgent', 'line']) assert.deepEqual(submenusFor(ro), [], `${ro}: no submenu`);
});
