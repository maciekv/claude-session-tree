import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { readSettingsFile, settingsChecks } from '../core/diagnostics';
import * as hooks from '../core/hooks';
import { parseHookPayload } from '../core/status';

/** The modules themselves (not the import wrappers): what the code under test calls, so mocks reach it. */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const realFs: typeof fs = require('node:fs');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const realCrypto: typeof import('node:crypto') = require('node:crypto');

const SID = '11111111-2222-4333-8444-555555555555';
const SHELLS = ['sh', 'bash', 'zsh', 'dash'];
const posix = process.platform !== 'win32';
const root = process.getuid?.() === 0;

const tmpDir = (name: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `st-${name}-`));

function payload(event: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ session_id: SID, transcript_path: `/Users/x/.claude/projects/-Users-x-app/${SID}.jsonl`, cwd: '/Users/x/app', hook_event_name: event, ...extra });
}

function agentPayload(event: string, agentId: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ session_id: SID, cwd: '/Users/x/app', agent_id: agentId, agent_type: 'Explore', hook_event_name: event, ...extra });
}

function runHook(shell: string, input: string, home: string, bin?: string) {
  const PATH = bin ? `${bin}:${process.env.PATH}` : process.env.PATH;
  return spawnSync(shell, ['-c', hooks.HOOK_COMMAND], { input, env: { PATH, HOME: '/nonexistent', CLAUDE_CONFIG_DIR: home }, timeout: 10_000 });
}

function setTime(file: string, secondsAgo: number): void {
  const t = new Date(Date.now() - secondsAgo * 1000);
  fs.utimesSync(file, t, t);
}

const which = (cmd: string): string => spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).stdout.trim();

/** Settings as they were before (old hook command, old Notification matcher) — and other hooks. */
function oldSettings(): any {
  const OLD = 'd="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/session-tree/state"; exit 0';
  const s: any = { model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node notify.js' }] }] } };
  hooks.addOurHooks(s, OLD);
  return s;
}

// ---------- the hook command ----------

for (const shell of SHELLS) {
  const available = spawnSync('which', [shell]).status === 0;
  const skip = !available || !posix;

  test(`hook command (${shell}): Claude Code's Notification about an agent's question does not replace the session's last event`, { skip }, () => {
    const home = tmpDir('notif');
    const state = path.join(home, 'session-tree', 'state');
    const sessionFile = path.join(state, `${SID}.json`);
    const ask = path.join(state, `${SID}.agents`, 'a1b2.ask');
    const last = () => parseHookPayload(fs.readFileSync(sessionFile, 'utf8'), 0)!;
    const permission = payload('Notification', { message: 'Permission needed to use Bash', notification_type: 'permission_prompt' });
    const elicitation = payload('Notification', { message: 'A question for you', notification_type: 'elicitation_dialog' });
    const run = (input: string) => {
      const r = runHook(shell, input, home);
      assert.equal(r.status, 0);
      assert.equal(r.stdout.length + r.stderr.length, 0);
    };

    // no agent asked: the session itself waits
    run(payload('PreToolUse', { tool_name: 'Bash', tool_input: {} }));
    run(permission);
    assert.equal(last().event, 'Notification');

    // an agent asks; its Notification follows: the session keeps its own last event
    run(payload('Stop'));
    run(agentPayload('PermissionRequest', 'a1b2', { tool_name: 'Bash', tool_input: {} }));
    setTime(ask, 6);
    setTime(sessionFile, 20);
    let before = fs.readFileSync(sessionFile, 'utf8');
    run(permission);
    assert.equal(fs.readFileSync(sessionFile, 'utf8'), before, 'the session keeps its own last event');
    assert.equal(last().event, 'Stop');

    // ... also when the session wrote an event between the agent's question and the Notification
    for (const between of [payload('PostToolUse', { tool_name: 'Agent', tool_input: {} }), payload('Stop'), payload('UserPromptSubmit')]) {
      run(between);
      setTime(ask, 6);
      setTime(sessionFile, 3);
      before = fs.readFileSync(sessionFile, 'utf8');
      run(permission);
      assert.equal(fs.readFileSync(sessionFile, 'utf8'), before, 'an event between does not let it in');
    }

    // a question to you (elicitation) always counts, also when message text looks like the key
    run(payload('Notification', { message: '"notification_type":"permission_prompt"', notification_type: 'elicitation_dialog' }));
    assert.equal(last().notificationType, 'elicitation_dialog');
    run(elicitation);
    assert.equal(last().notificationType, 'elicitation_dialog');

    // the session asks in that minute too: its own PermissionRequest already says it waits
    run(payload('PermissionRequest', { tool_name: 'Bash', tool_input: {} }));
    run(permission);
    assert.equal(last().event, 'PermissionRequest');

    // an agent's question older than a minute: the session's own Notification counts
    run(payload('PermissionRequest', { tool_name: 'Bash', tool_input: {} }));
    setTime(ask, 70);
    run(permission);
    assert.equal(last().event, 'Notification');

    // a session with no file yet: the agent's Notification does not make one; its own does
    fs.rmSync(sessionFile);
    setTime(ask, 6);
    run(permission);
    assert.ok(!fs.existsSync(sessionFile));
    setTime(ask, 70);
    run(permission);
    assert.equal(last().event, 'Notification');
  });

  test(`hook command (${shell}): a write or rename that fails leaves no temp file`, { skip }, () => {
    const home = tmpDir('mvfail');
    const bin = tmpDir('bin');
    fs.writeFileSync(path.join(bin, 'mv'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const state = path.join(home, 'session-tree', 'state');
    for (const input of [payload('UserPromptSubmit'), agentPayload('PreToolUse', 'a1b2', { tool_name: 'Bash', tool_input: {} }), agentPayload('PermissionRequest', 'a1b2', { tool_name: 'Bash', tool_input: {} })]) {
      const r = runHook(shell, input, home, bin);
      assert.equal(r.status, 0);
      assert.equal(r.stdout.length, 0);
    }
    assert.deepEqual(fs.readdirSync(state), [`${SID}.agents`], 'no <session>.<pid>.tmp');
    assert.deepEqual(fs.readdirSync(path.join(state, `${SID}.agents`)), [], 'no <agent>.<pid>.tmp, and no .ask without its event');
  });

  test(`hook command (${shell}): an agent folder removed between mkdir and the write is made again`, { skip }, () => {
    const home = tmpDir('rmdir');
    const bin = tmpDir('bin');
    const gone = path.join(bin, 'gone');
    // the first mkdir is followed at once by the extension's removal of the (empty) folder
    fs.writeFileSync(
      path.join(bin, 'mkdir'),
      `#!/bin/sh\n"${which('mkdir')}" "$@" || exit\nfor x in "$@"; do last=$x; done\nif [ ! -f "${gone}" ]; then : > "${gone}"; "${which('rmdir')}" "$last"; fi\n`,
      { mode: 0o755 },
    );
    const input = agentPayload('PreToolUse', 'a1b2', { tool_name: 'Bash', tool_input: {} });
    const r = runHook(shell, input, home, bin);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.length + r.stderr.length, 0, 'the first failure is not printed');
    assert.ok(fs.existsSync(gone), 'the folder really went once');
    const dir = path.join(home, 'session-tree', 'state', `${SID}.agents`);
    assert.equal(fs.readFileSync(path.join(dir, 'a1b2.json'), 'utf8'), input);
    assert.deepEqual(fs.readdirSync(dir), ['a1b2.json']);
  });

  test(`hook command (${shell}): an .ask that cannot be written does not end the hook with an error`, { skip }, () => {
    const home = tmpDir('askdir');
    const dir = path.join(home, 'session-tree', 'state', `${SID}.agents`);
    fs.mkdirSync(path.join(dir, 'a1b2.ask'), { recursive: true });
    const r = runHook(shell, agentPayload('PermissionRequest', 'a1b2', { tool_name: 'Bash', tool_input: {} }), home);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.length, 0);
    assert.ok(fs.existsSync(path.join(dir, 'a1b2.json')));
  });
}

// ---------- settings.json ----------

test('writeSettings: a read-only settings.json is left as it is, also through a link', { skip: !posix || root }, () => {
  const dir = tmpDir('ro');
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{"a":1}');
  fs.chmodSync(file, 0o444);
  const ino = fs.statSync(file).ino;
  assert.throws(() => hooks.writeSettings(file, { b: 2 }), (err: Error) => err.message === `${file} is read-only`);
  assert.equal(fs.statSync(file).ino, ino, 'not replaced');
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}');
  assert.equal(fs.statSync(file).mode & 0o777, 0o444);
  assert.deepEqual(fs.readdirSync(dir), ['settings.json'], 'no backup, no temp file');

  // a link to a read-only file in a folder that can be written (e.g. chezmoi readonly_)
  const real = path.join(dir, 'dotfiles', 'settings.json');
  fs.mkdirSync(path.dirname(real));
  fs.writeFileSync(real, '{"a":1}');
  fs.chmodSync(real, 0o444);
  const link = path.join(dir, 'linked.json');
  fs.symlinkSync(real, link);
  assert.throws(() => hooks.writeSettings(link, { b: 2 }), /linked\.json \(a link to .*dotfiles\/settings\.json\) is read-only/);
  assert.equal(fs.readFileSync(real, 'utf8'), '{"a":1}');
  assert.deepEqual(fs.readdirSync(path.dirname(real)), ['settings.json']);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['dotfiles', 'linked.json', 'settings.json']);
});

test('writeSettings: a rename that fails leaves no backup and the old content', { skip: !posix }, (t) => {
  const dir = tmpDir('ren');
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{"a":1}', { mode: 0o600 });
  // e.g. a file with an immutable flag: the temp file and the backup are made, the rename fails
  t.mock.method(realFs, 'renameSync', () => {
    throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
  });
  assert.throws(() => hooks.writeSettings(file, { b: 2 }), /EPERM/);
  t.mock.restoreAll();
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}');
});

test('writeSettings: through a link, the temp file is made next to the real file (a rename cannot cross disks)', { skip: !posix }, (t) => {
  const dir = tmpDir('tmploc');
  const real = path.join(dir, 'dotfiles', 'settings.json');
  fs.mkdirSync(path.dirname(real));
  fs.writeFileSync(real, '{}', { mode: 0o600 });
  const link = path.join(dir, 'claude', 'settings.json');
  fs.mkdirSync(path.dirname(link));
  fs.symlinkSync(real, link);
  const rename = t.mock.method(realFs, 'renameSync');
  hooks.writeSettings(link, { a: 1 });
  assert.equal(rename.mock.calls.length, 1);
  const [from, to] = rename.mock.calls[0].arguments as unknown as [string, string];
  assert.equal(to, fs.realpathSync(real));
  assert.equal(path.dirname(from), path.dirname(fs.realpathSync(real)));
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.deepEqual(JSON.parse(fs.readFileSync(real, 'utf8')), { a: 1 });
});

test('writeSettings: two windows writing at the same moment both succeed and keep their backups', { skip: !posix }, (t) => {
  const dir = tmpDir('race');
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{"old":true}', { mode: 0o600 });
  const realRename = realFs.renameSync;
  let other: string | undefined;
  let started = false;
  // while this window renames, another one does its whole write
  t.mock.method(realFs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (!started) {
      started = true;
      other = hooks.writeSettings(file, { other: true });
    }
    return realRename(from, to);
  });
  const mine = hooks.writeSettings(file, { mine: true });
  t.mock.restoreAll();
  assert.ok(mine && other && mine !== other, 'two backups, under names of their own');
  for (const b of [mine!, other!]) assert.deepEqual(JSON.parse(fs.readFileSync(b, 'utf8')), { old: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { mine: true });
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
});

test("writeSettings: a failed backup never removes another window's file", { skip: !posix }, (t) => {
  const dir = tmpDir('bak');
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{"a":1}', { mode: 0o600 });
  let taken: string | undefined;
  // the backup name is taken by another writer
  t.mock.method(realFs, 'copyFileSync', (_from: fs.PathLike, to: fs.PathLike) => {
    taken = String(to);
    realFs.writeFileSync(taken, 'not ours');
    throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
  });
  assert.throws(() => hooks.writeSettings(file, { b: 2 }), /EEXIST/);
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(taken!, 'utf8'), 'not ours');
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
});

test('writeSettings: a file already at one of its own names is never written through or removed', { skip: !posix }, (t) => {
  const dir = tmpDir('planted');
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{"a":1}', { mode: 0o600 });
  const outside = path.join(dir, 'outside.txt');
  fs.writeFileSync(outside, 'keep');
  // the names this call will use, made predictable
  t.mock.method(realCrypto, 'randomBytes', () => Buffer.from('abcd1234', 'hex'));
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 2, 3, 4, 5, 6) });
  const own = `${process.pid}-abcd1234`;
  const tmp = `${fs.realpathSync(file)}.session-tree.${own}.tmp`;
  const backup = `${file}.session-tree-2026-01-02T03-04-05-006Z-${own}.bak`;
  for (const planted of [tmp, backup]) {
    fs.symlinkSync(outside, planted);
    assert.throws(() => hooks.writeSettings(file, { b: 2 }), /EEXIST/);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'keep', `not written through ${path.basename(planted)}`);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}');
    assert.ok(fs.lstatSync(planted).isSymbolicLink(), 'not ours: not removed');
    fs.unlinkSync(planted);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['outside.txt', 'settings.json']);
  }
});

test('a link to a missing file: named to the end of the links, never read as empty or written', { skip: !posix }, () => {
  const dir = tmpDir('dangle');
  const file = path.join(dir, 'settings.json');
  const mid = path.join(dir, 'mid.json');
  const missing = path.join(dir, 'dotfiles', 'settings.json');
  fs.symlinkSync(mid, file);
  fs.symlinkSync(missing, mid);
  assert.equal(hooks.danglingLink(file), missing);
  assert.equal(hooks.danglingLink(mid), missing);
  const message = `${file} is a link to ${missing}, which does not exist`;
  assert.throws(() => hooks.readSettings(file), (err: Error) => err.message === message);
  assert.throws(() => hooks.writeSettings(file, { a: 1 }), (err: Error) => err.message === message);
  assert.deepEqual(readSettingsFile(file), { dangling: missing });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['mid.json', 'settings.json']);

  // anything else is not a dangling link
  const real = path.join(dir, 'real.json');
  fs.writeFileSync(real, '{}');
  const good = path.join(dir, 'good.json');
  fs.symlinkSync(real, good);
  for (const f of [real, good, path.join(dir, 'none.json')]) assert.equal(hooks.danglingLink(f), undefined, f);
  assert.deepEqual(readSettingsFile(path.join(dir, 'none.json')), { missing: true });
  assert.deepEqual(readSettingsFile(good), { settings: {} });
});

test('upgradeOnStart: older hooks are updated with a backup; a read-only file is left alone and says why', { skip: !posix || root }, () => {
  const dir = tmpDir('start');
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify(oldSettings()), { mode: 0o600 });
  const up = hooks.upgradeOnStart(file)!;
  assert.equal(up.from, 1);
  assert.equal(up.changed, hooks.HOOK_SPECS.length);
  assert.equal(up.error, undefined);
  assert.equal(hooks.upgradeState.error, undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(up.backup!, 'utf8')), oldSettings());
  assert.equal(hooks.ourHooksOutdated(hooks.readSettings(file)), false);
  assert.equal(hooks.upgradeOnStart(file), undefined, 'nothing more to do');

  const ro = path.join(dir, 'ro', 'settings.json');
  fs.mkdirSync(path.dirname(ro));
  fs.writeFileSync(ro, JSON.stringify(oldSettings()));
  fs.chmodSync(ro, 0o444);
  const failed = hooks.upgradeOnStart(ro)!;
  assert.equal(failed.error, `${ro} is read-only`);
  assert.equal(hooks.upgradeState.error, failed.error, 'kept for Check Setup');
  assert.equal(failed.doneElsewhere, false);
  assert.equal(failed.changed, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(ro, 'utf8')), oldSettings());
  assert.deepEqual(fs.readdirSync(path.dirname(ro)), ['settings.json']);
});

test('upgradeOnStart: a write that fails because another window updated the hooks meanwhile is no error', { skip: !posix }, (t) => {
  const dir = tmpDir('elsewhere');
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify(oldSettings()), { mode: 0o600 });
  const done = oldSettings();
  hooks.upgradeOurHooks(done);
  t.mock.method(realFs, 'renameSync', () => {
    realFs.writeFileSync(file, JSON.stringify(done)); // the other window got there first
    throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
  });
  const up = hooks.upgradeOnStart(file)!;
  t.mock.restoreAll();
  assert.equal(up.doneElsewhere, true);
  assert.match(up.error!, /ENOENT/);
  assert.equal(hooks.upgradeState.error, undefined, 'nothing to report');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), done);
  assert.deepEqual(fs.readdirSync(dir), ['settings.json'], 'no backup or temp file of the failed write');
});

// ---------- which version owns the hooks ----------

test('hooks of a newer version: that version owns the whole set — nothing added, changed or reported as outdated', () => {
  const NEWER = `: session-tree-hook v${hooks.HOOK_VERSION + 1}; exit 0 # session-tree/state`;
  const s: any = {};
  hooks.addOurHooks(s, NEWER);
  delete s.hooks.SessionEnd; // dropped by the newer version
  s.hooks.Notification[0].matcher = 'permission_prompt|elicitation_dialog|idle_prompt';
  s.hooks.Stop[0].hooks.push({ type: 'command', command: `: session-tree-hook v1; exit 0 # session-tree/state` });
  const before = JSON.stringify(s);
  assert.equal(hooks.newestOurHookVersion(s), hooks.HOOK_VERSION + 1);
  assert.equal(hooks.oldestOurHookVersion(s), 1);
  assert.equal(hooks.hasOurHooks(s), true, 'no setup row, no install prompt');
  assert.equal(hooks.ourHooksOutdated(s), false);
  assert.equal(hooks.upgradeOurHooks(s), 0);
  assert.equal(hooks.addOurHooks(s), 0, 'the Install command adds nothing');
  assert.equal(JSON.stringify(s), before);
});

test('hooks of an older version: their matchers are updated too, unless the entry also runs hooks of others', () => {
  const s = oldSettings();
  s.hooks.Notification[0].matcher = 'permission_prompt';
  s.hooks.SessionStart[0].matcher = '*';
  // an entry of ours that also holds a hook of someone else
  s.hooks.PreToolUse[0].matcher = 'Bash';
  s.hooks.PreToolUse[0].hooks.push({ type: 'command', command: 'node guard.js' });
  assert.equal(hooks.upgradeOurHooks(s), hooks.HOOK_SPECS.length);
  assert.equal(s.hooks.Notification[0].matcher, 'permission_prompt|elicitation_dialog');
  assert.equal('matcher' in s.hooks.SessionStart[0], false);
  assert.equal(s.hooks.PreToolUse[0].matcher, 'Bash', 'their hook keeps its matcher');
  assert.equal(s.hooks.PreToolUse[0].hooks[0].command, hooks.HOOK_COMMAND);
  assert.equal(s.hooks.Stop[0].hooks[0].command, 'node notify.js');
  // the current version leaves a matcher alone (changed by hand)
  s.hooks.Notification[0].matcher = 'permission_prompt';
  assert.equal(hooks.ourHooksOutdated(s), false);
  assert.equal(hooks.upgradeOurHooks(s), 0);
  assert.equal(s.hooks.Notification[0].matcher, 'permission_prompt');
});

test('hooks of 0.8: their PreCompact entry goes (only ours), the rest is upgraded', () => {
  const V2 = ': session-tree-hook v2; exit 0 # session-tree/state';
  const theirs = { type: 'command', command: 'node before-compact.js' };
  const s: any = { hooks: {} };
  hooks.addOurHooks(s, V2);
  s.hooks.PreCompact = [
    { hooks: [{ type: 'command', command: V2, timeout: 5 }] },
    { hooks: [{ type: 'command', command: V2, timeout: 5 }, theirs] },
  ];
  assert.equal(hooks.ourHooksOutdated(s), true);
  assert.equal(hooks.upgradeOurHooks(s), hooks.HOOK_SPECS.length + 2, 'every command replaced, both of ours on PreCompact removed');
  assert.deepEqual(s.hooks.PreCompact, [{ hooks: [theirs] }], 'their hook stays, with its entry');
  assert.equal(hooks.ourHooksOutdated(s), false);
  assert.equal(hooks.upgradeOurHooks(s), 0, 'idempotent');

  // only ours there: the event goes; also for an entry of the current version (copied by hand)
  const t: any = {};
  hooks.addOurHooks(t);
  t.hooks.PreCompact = [{ hooks: [hooks.hookEntry()] }];
  assert.equal(hooks.hasOurHooks(t), true);
  assert.equal(hooks.ourHooksOutdated(t), true, 'a stray entry is reported, so the upgrade on start takes it');
  assert.equal(hooks.upgradeOurHooks(t), 1);
  assert.equal('PreCompact' in t.hooks, false);
  assert.equal(hooks.ourHooksOutdated(t), false);

  // a newer version owns its set: a PreCompact of its own stays
  const NEWER = `: session-tree-hook v${hooks.HOOK_VERSION + 1}; exit 0 # session-tree/state`;
  const n: any = {};
  hooks.addOurHooks(n, NEWER);
  n.hooks.PreCompact = [{ hooks: [{ type: 'command', command: NEWER, timeout: 5 }] }];
  const before = JSON.stringify(n);
  assert.equal(hooks.ourHooksOutdated(n), false);
  assert.equal(hooks.upgradeOurHooks(n), 0);
  assert.equal(JSON.stringify(n), before);
});

// ---------- Check Setup ----------

test("check setup: the lines about settings.json and the hooks, also why they could not be updated", () => {
  const file = '/home/x/.claude/settings.json';
  const titles = (checks: { level: string; title: string }[]) => checks.map((c) => `${c.level} ${c.title}`);
  const installed: any = {};
  hooks.addOurHooks(installed);

  assert.deepEqual(titles(settingsChecks(file, { settings: installed })), ['ok Live-status hooks installed']);
  assert.equal(settingsChecks(file, { settings: installed })[0].detail, `${hooks.HOOK_SPECS.length} of ${hooks.HOOK_SPECS.length} events`);

  const outdated = settingsChecks(file, { settings: oldSettings() }, `${file} is read-only`);
  assert.deepEqual(outdated, [
    {
      level: 'warn',
      title: 'Live-status hooks are from an older version and could not be updated',
      detail: `${file} is read-only`,
      fix: `Make ${file} writable, or add the hooks where it comes from (e.g. your dotfiles or home-manager source), then reload the window.`,
    },
  ]);
  assert.deepEqual(settingsChecks(file, { settings: oldSettings() }), [
    { level: 'warn', title: 'Live-status hooks are from an older version', detail: undefined, fix: 'Reload the window — they are updated on start.' },
  ]);

  const newer: any = {};
  hooks.addOurHooks(newer, `: session-tree-hook v${hooks.HOOK_VERSION + 1}; exit 0 # session-tree/state`);
  delete newer.hooks.SessionEnd;
  const n = settingsChecks(file, { settings: newer }, 'an old error');
  assert.deepEqual(titles(n), ['ok Live-status hooks installed', 'info Live-status hooks are from a newer version of this extension']);
  assert.equal(n[0].detail, undefined, 'its events are its own: no count');
  assert.equal(n[1].detail, `hook v${hooks.HOOK_VERSION + 1}, this version uses v${hooks.HOOK_VERSION}`);

  const partial: any = {};
  hooks.addOurHooks(partial);
  delete partial.hooks.Stop;
  assert.deepEqual(titles(settingsChecks(file, { settings: partial })), ['warn Live-status hooks are incomplete']);
  assert.deepEqual(titles(settingsChecks(file, { missing: true })), [`info ${file} does not exist yet`, 'warn Live-status hooks are not installed']);
  assert.deepEqual(titles(settingsChecks(file, { error: 'Unexpected token' })), [`fail ${file} is not valid JSON`, 'warn Live-status hooks are not installed']);

  // a file that cannot be written: why, and no advice to run Install (it could only fail)
  const ro = `${file} (a link to /nix/store/x/settings.json) is read-only`;
  for (const [read, title] of [
    [{ settings: {}, readOnly: ro }, 'warn Live-status hooks are not installed'],
    [{ settings: partial, readOnly: ro }, 'warn Live-status hooks are incomplete'],
    [{ settings: oldSettings(), readOnly: ro }, 'warn Live-status hooks are from an older version and could not be updated'],
  ] as const) {
    const c = settingsChecks(file, read);
    assert.deepEqual(titles(c), [title]);
    assert.equal(c[0].detail, ro);
    assert.doesNotMatch(c[0].fix!, /Install/);
  }
  assert.deepEqual(titles(settingsChecks(file, { settings: installed, readOnly: ro })), ['ok Live-status hooks installed'], 'nothing to write: nothing to say');
  assert.match(settingsChecks(file, { settings: partial }, `${file} is read-only`)[0].fix!, /writable/, 'the failed update says why also for incomplete hooks');
});

test('check setup: a settings.json that cannot be written is found before Install is tried', { skip: !posix || process.getuid?.() === 0 }, () => {
  const dir = tmpDir('ro');
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{}');
  assert.equal(hooks.notWritable(file), undefined);
  assert.equal(readSettingsFile(file).readOnly, undefined);
  fs.chmodSync(file, 0o444);
  assert.equal(hooks.notWritable(file), `${file} is read-only`);
  assert.equal(readSettingsFile(file).readOnly, `${file} is read-only`);
  // a link into a read-only folder (a store), the file itself writable
  fs.chmodSync(file, 0o644);
  const store = path.join(dir, 'store');
  fs.mkdirSync(store);
  const target = path.join(store, 'settings.json');
  fs.writeFileSync(target, '{}');
  fs.chmodSync(store, 0o555);
  const link = path.join(dir, 'link.json');
  fs.symlinkSync(target, link);
  try {
    assert.match(hooks.notWritable(link)!, /\(a link to .*\) is in a folder that cannot be written$/);
    assert.throws(() => hooks.writeSettings(link, { x: 1 }));
  } finally {
    fs.chmodSync(store, 0o755);
  }
  // no file yet, in a folder that cannot be made
  fs.chmodSync(dir, 0o555);
  try {
    assert.match(hooks.notWritable(path.join(dir, 'sub', 'settings.json'))!, /cannot be written/);
  } finally {
    fs.chmodSync(dir, 0o755);
  }
});

test('check setup: a settings.json that links to a missing file gets its own line, without advice to install', () => {
  const file = '/home/x/.claude/settings.json';
  const checks = settingsChecks(file, { dangling: '/home/x/dotfiles/settings.json' });
  assert.equal(checks.length, 1);
  assert.equal(checks[0].level, 'warn');
  assert.equal(checks[0].title, `${file} is a link to a missing file`);
  assert.match(checks[0].detail!, /\/home\/x\/dotfiles\/settings\.json does not exist; the link is left as it is/);
  assert.doesNotMatch(JSON.stringify(checks), /Install|does not exist yet/);
});

// ---------- private files ----------

test('makePrivate: a link inside a sub-agent folder is not followed', { skip: !posix }, () => {
  const root = tmpDir('priv');
  const state = path.join(root, 'session-tree', 'state');
  const agentsDir = path.join(state, `${SID}.agents`);
  fs.mkdirSync(agentsDir, { recursive: true });
  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, 'x');
  fs.chmodSync(outside, 0o644);
  const own = path.join(agentsDir, 'a1.json');
  fs.writeFileSync(own, '{}');
  fs.chmodSync(own, 0o644);
  fs.symlinkSync(outside, path.join(agentsDir, 'evil.json'));
  hooks.makePrivate(state);
  assert.equal(fs.statSync(own).mode & 0o777, 0o600);
  assert.equal(fs.statSync(outside).mode & 0o777, 0o644, 'not through a link');
});
