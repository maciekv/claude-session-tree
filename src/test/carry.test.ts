import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as carry from '../core/carry';
import * as model from '../core/model';
import { pathKey } from '../core/paths';

const OLD = 'local-dev.session-tree-for-claude-code';
const NEW = 'maciekv.session-tree-for-claude-code';

/** <workspaceStorage>/<workspace hash>/<extension id>, as VS Code names ExtensionContext.storageUri. */
function storage() {
  const hash = fs.mkdtempSync(path.join(os.tmpdir(), 'st-carry-'));
  return { hash, dir: (id: string) => path.join(hash, id) };
}

test('carry: a copy written under one id is read under another, not under its own', () => {
  const s = storage();
  const state = { v: 2, folders: { f1: { name: 'Work', parent: null } } };
  carry.writeCopy(s.dir(OLD), state);
  assert.deepEqual(fs.readdirSync(s.dir(OLD)), [carry.COPY_FILE], 'no temp file left');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(s.dir(OLD), carry.COPY_FILE)).mode & 0o077, 0, 'readable only by the user');
  assert.deepEqual(carry.readEarlierCopy(s.dir(NEW), NEW), { id: OLD, raw: state });
  assert.equal(carry.readEarlierCopy(s.dir(OLD), OLD), undefined, 'its own copy is not an earlier one');
  assert.equal(carry.readEarlierCopy(s.dir(OLD), OLD.toUpperCase()), undefined, 'ids compare without case');
});

test('carry: no copy, a broken copy or one far too large → nothing', () => {
  const s = storage();
  assert.equal(carry.readEarlierCopy(s.dir(NEW), NEW), undefined, 'none');
  fs.mkdirSync(s.dir(OLD));
  fs.writeFileSync(path.join(s.dir(OLD), carry.COPY_FILE), '{"v":2,');
  assert.equal(carry.readEarlierCopy(s.dir(NEW), NEW), undefined, 'broken');
  fs.writeFileSync(path.join(s.dir(OLD), carry.COPY_FILE), `{"x":"${'a'.repeat(4 * 1024 * 1024)}"}`);
  assert.equal(carry.readEarlierCopy(s.dir(NEW), NEW), undefined, 'too large');
});

test('carry: the earliest id that left a copy is read, in the order given', () => {
  const s = storage();
  carry.writeCopy(s.dir('b.x'), { from: 'b' });
  assert.deepEqual(carry.readEarlierCopy(s.dir(NEW), NEW, ['a.x', 'b.x']), { id: 'b.x', raw: { from: 'b' } }, 'a.x has none');
  carry.writeCopy(s.dir('a.x'), { from: 'a' });
  assert.deepEqual(carry.readEarlierCopy(s.dir(NEW), NEW, ['a.x', 'b.x'])?.id, 'a.x');
});

test('carry: a failed write leaves the old copy and no temp file', () => {
  const s = storage();
  carry.writeCopy(s.dir(OLD), { n: 1 });
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.throws(() => carry.writeCopy(s.dir(OLD), circular));
  assert.deepEqual(fs.readdirSync(s.dir(OLD)), [carry.COPY_FILE]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.dir(OLD), carry.COPY_FILE), 'utf8')), { n: 1 });
});

test('model: hasContent — folders, placements, labels, hidden sessions or label definitions; not "seen", "unread" or collapsed rows', () => {
  const s = model.emptyState();
  assert.equal(model.hasContent(s), false);
  s.seen.x = 1;
  s.unread.x = 2;
  s.collapsed.y = true;
  s.collapsed[model.HIDDEN_KEY] = false;
  assert.equal(model.hasContent(s), false);
  assert.equal(model.hasContent({ ...model.emptyState(), hidden: { s: 1 } }), true, 'a hidden session is something the user made');
  assert.equal(model.hasContent({ ...model.emptyState(), folders: { f: { name: 'F', parent: null } } }), true);
  assert.equal(model.hasContent({ ...model.emptyState(), placement: { s: 'f' } }), true);
  assert.equal(model.hasContent({ ...model.emptyState(), labels: { s: 'todo' } }), true);
  const own = model.emptyState();
  model.addLabel(own, 'Backlog');
  assert.equal(model.hasContent(own), true, 'a label made here');
  assert.equal(model.hasContent(model.normalize({ v: 2, labelDefs: model.DEFAULT_LABELS })), false, 'the default labels of an earlier version nobody used: nothing made');
  const renamed = model.normalize({ v: 2, labelDefs: model.DEFAULT_LABELS.map((l) => ({ ...l, name: l.id === 'todo' ? 'Backlog' : l.name })) });
  assert.deepEqual(renamed.labelDefs.map((l) => l.name), ['Backlog'], 'one of them renamed: kept');
  assert.equal(model.hasContent(renamed), true);
  assert.equal(model.hasContent(model.normalize(JSON.parse(JSON.stringify(model.emptyState())))), false, 'a stored empty state stays empty');
});

test('carry: a copy keeps "unread" and "hidden"; read under a later id it is the same tree', () => {
  const s = storage();
  const state = model.emptyState();
  state.folders.f1 = { name: 'Work', parent: null };
  state.placement.S1 = 'f1';
  state.hidden.S1 = 1000;
  state.unread.S2 = 2000;
  state.collapsed[model.HIDDEN_KEY] = false;
  carry.writeCopy(s.dir(OLD), state);
  const earlier = carry.readEarlierCopy(s.dir(NEW), NEW);
  assert.ok(earlier);
  const back = model.normalize(earlier.raw);
  assert.deepEqual(back, state);
  assert.equal(model.hasContent(model.normalize({ v: 2, hidden: { S1: 1 } })), true, 'only a hidden session: carried over');
  assert.equal(model.hasContent(model.normalize({ v: 2, unread: { S1: 1 } })), false, 'only a mark "unread": not');
});

test('paths: pathKey compares Windows paths without case (VS Code c:\\, Claude Code C:\\), others exactly', () => {
  assert.equal(pathKey('c:\\Users\\Ann\\.claude\\projects\\C--Users-Ann-shop', 'win32'), pathKey('C:\\Users\\Ann\\.claude\\projects\\c--users-ann-shop', 'win32'));
  assert.notEqual(pathKey('/Users/ann/Shop', 'darwin'), pathKey('/Users/ann/shop', 'darwin'));
  assert.notEqual(pathKey('/home/ann/Shop', 'linux'), pathKey('/home/ann/shop', 'linux'));
});
