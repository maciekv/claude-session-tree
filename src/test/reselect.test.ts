import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHOSEN_MS, REPORTED_MS, RESELECT_MS, Reselect } from '../core/reselect';

const session = (id: string) => ({ kind: 'session', id });

test('reselect: the session row picked alone comes back when VS Code empties the selection', () => {
  const r = new Reselect();
  r.redrawn(['s1'], [session('s1')], true, 1000);
  assert.equal(r.selectionChanged([], true, 1500), 's1');
  assert.equal(r.waiting, false, 'once');
  assert.equal(r.selectionChanged([], true, 1600), undefined, 'clearing it later is not undone');
});

test('reselect: only a redrawn session that alone was selected', () => {
  const r = new Reselect();
  r.redrawn(['s2'], [session('s1')], true, 1000);
  assert.equal(r.waiting, false, 'another row was redrawn');
  r.redrawn(['s1'], [session('s1'), session('s3')], true, 1000);
  assert.equal(r.waiting, false, 'a multi-selection cannot be restored');
  r.redrawn(['s1'], [{ kind: 'folder', id: 's1' }], true, 1000);
  assert.equal(r.waiting, false, 'a folder of the same id');
  r.redrawn(['s1'], [], true, 1000);
  assert.equal(r.waiting, false);
});

test('reselect: a row picked meanwhile cancels it; too late does nothing', () => {
  const r = new Reselect();
  r.redrawn(['s1'], [session('s1')], true, 1000);
  assert.equal(r.selectionChanged([session('s2')], true, 1200), undefined);
  assert.equal(r.selectionChanged([], true, 1300), undefined, 'the later empty selection is the user clearing it');
  r.redrawn(['s1'], [session('s1')], true, 1000);
  assert.equal(r.selectionChanged([], true, 1000 + RESELECT_MS + 1), undefined, 'VS Code did not report it in time');
  assert.equal(RESELECT_MS, 5000);
});

test('reselect: a hidden view waits until it is shown, then a few seconds', () => {
  const r = new Reselect();
  r.redrawn(['s1'], [session('s1')], false, 1000);
  assert.equal(r.selectionChanged([], false, 60_000), undefined, 'hidden: not now');
  assert.equal(r.waiting, true);
  r.shown(120_000);
  assert.equal(r.selectionChanged([], true, 120_500), 's1', 'reported right after it was shown');
  // shown, but VS Code kept the selection: a clear long after is the user's
  r.redrawn(['s1'], [session('s1')], false, 1000);
  r.shown(200_000);
  assert.equal(r.selectionChanged([], true, 200_000 + RESELECT_MS + 1), undefined);
});

test('reselect: a row the extension selects on purpose is the one that comes back', () => {
  const r = new Reselect();
  r.redrawn(['s1', 'x1'], [session('s1')], true, 1000); // fired; VS Code applies it later
  r.selected('x1', 1010); // ⌥⌘J
  assert.equal(r.selectionChanged([{ kind: 'xsession', id: 'x1' }], true, 1100), undefined, 'reported selected: kept waiting');
  assert.equal(r.waiting, true, 'the redraw in flight can still drop it');
  assert.equal(r.selectionChanged([], true, 1200), 'x1', 'dropped: the jumped row comes back, not the earlier one');
  r.selected('x1', 2000);
  assert.equal(r.selectionChanged([session('s3')], true, 2100), undefined);
  assert.equal(r.waiting, false, 'another row picked meanwhile');
  r.selected('x1', 3000);
  assert.equal(r.selectionChanged([], true, 3000 + CHOSEN_MS + 1), undefined, 'a moment only');
});

test('reselect: after a jump the reported row is kept a moment only; a deselect later is the user\'s', () => {
  const r = new Reselect();
  r.selected('b', 0);
  r.selectionChanged([session('b')], true, 250);
  assert.equal(r.selectionChanged([], true, 250 + REPORTED_MS + 1), undefined);
  r.selected('b', 0);
  r.selectionChanged([session('b')], true, 250);
  assert.equal(r.selectionChanged([], true, 900), 'b', 'a redraw on its way still brings it back');
  assert.ok(REPORTED_MS <= CHOSEN_MS);
});

test('reselect: hiding the view ends a jump\'s restore; a redrawn row keeps its own', () => {
  const r = new Reselect();
  r.selected('b', 0);
  r.shown(60_000);
  assert.equal(r.waiting, false, 'the jump\'s moment is over');
  r.redrawn(['s1'], [session('s1')], false, 1000);
  r.shown(60_000);
  assert.equal(r.selectionChanged([], true, 60_500), 's1');
});

test('reselect: the jump target wins over the previous row redrawn before its reveal lands', () => {
  const r = new Reselect();
  r.selected('x1', 1000);
  r.redrawn(['s1'], [session('s1')], true, 1050); // view.selection still shows the old row
  assert.equal(r.selectionChanged([], true, 1260), 'x1');
  r.selected('x1', 1000);
  r.redrawn(['x1'], [{ kind: 'xsession', id: 'x1' }], true, 1100); // the target itself: a plain restore
  r.shown(2000);
  assert.equal(r.selectionChanged([], true, 2000 + RESELECT_MS - 1), 'x1', 'waits like any redrawn row');
  r.selected('x1', 1000);
  r.redrawn(['s1'], [session('s1')], true, 1000 + CHOSEN_MS + 1); // the jump's moment passed
  assert.equal(r.selectionChanged([], true, 3000), 's1');
});

test('reselect: a non-session row selected on purpose cancels a waiting restore', () => {
  const r = new Reselect();
  r.redrawn(['s1'], [session('s1')], true, 1000);
  assert.equal(r.waiting, true);
  r.cancel();
  assert.equal(r.waiting, false);
  assert.equal(r.selectionChanged([], true, 1500), undefined);
});

test('reselect: the restored row reported back does not wait again', () => {
  const r = new Reselect();
  r.redrawn(['s1'], [session('s1')], true, 1000);
  assert.equal(r.selectionChanged([], true, 1100), 's1');
  assert.equal(r.selectionChanged([session('s1')], true, 1150), undefined);
  assert.equal(r.selectionChanged([], true, 1200), undefined, 'once');
});
