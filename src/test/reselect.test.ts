import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RESELECT_MS, Reselect } from '../core/reselect';

const session = (id: string) => ({ kind: 'session', id });

test('reselect: the session row picked alone comes back when VS Code empties the selection', () => {
  const r = new Reselect();
  r.redrawn(['s1'], [session('s1')], true, 1000);
  assert.equal(r.selectionChanged(0, true, 1500), 's1');
  assert.equal(r.waiting, false, 'once');
  assert.equal(r.selectionChanged(0, true, 1600), undefined, 'clearing it later is not undone');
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
  assert.equal(r.selectionChanged(1, true, 1200), undefined);
  assert.equal(r.selectionChanged(0, true, 1300), undefined, 'the later empty selection is the user clearing it');
  r.redrawn(['s1'], [session('s1')], true, 1000);
  assert.equal(r.selectionChanged(0, true, 1000 + RESELECT_MS + 1), undefined, 'VS Code did not report it in time');
  assert.equal(RESELECT_MS, 5000);
});

test('reselect: a hidden view waits until it is shown, then a few seconds', () => {
  const r = new Reselect();
  r.redrawn(['s1'], [session('s1')], false, 1000);
  assert.equal(r.selectionChanged(0, false, 60_000), undefined, 'hidden: not now');
  assert.equal(r.waiting, true);
  r.shown(120_000);
  assert.equal(r.selectionChanged(0, true, 120_500), 's1', 'reported right after it was shown');
  // shown, but VS Code kept the selection: a clear long after is the user's
  r.redrawn(['s1'], [session('s1')], false, 1000);
  r.shown(200_000);
  assert.equal(r.selectionChanged(0, true, 200_000 + RESELECT_MS + 1), undefined);
});
