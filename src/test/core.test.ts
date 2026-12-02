import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as agents from '../core/agents';
import { attentionOrder, nextInCycle } from '../core/attention';
import { formatReport, hookBlockers, hookSmokeTest, latestEvent, redact, summarize } from '../core/diagnostics';
import * as hooks from '../core/hooks';
import * as model from '../core/model';
import { encodeProjectPath } from '../core/paths';
import { effectiveStatus, isActivityEvent, parseHookPayload, statusFromEvent } from '../core/status';
import { compactAgo } from '../core/time';
import { chunkLines, extractResume, extractTitle, isInterrupted, lastMessageTime, plainPreview, TranscriptCache } from '../core/transcripts';

const SID = '11111111-2222-4333-8444-555555555555';

function payload(event: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    session_id: SID,
    transcript_path: `/Users/x/.claude/projects/-Users-x-app/${SID}.jsonl`,
    cwd: '/Users/x/app',
    permission_mode: 'default',
    hook_event_name: event,
    ...extra,
  });
}

// ---------- status ----------

test('parseHookPayload reads the common fields', () => {
  const e = parseHookPayload(payload('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } }), 1000)!;
  assert.equal(e.sessionId, SID);
  assert.equal(e.event, 'PreToolUse');
  assert.equal(e.toolName, 'Bash');
  assert.equal(e.cwd, '/Users/x/app');
  assert.equal(e.at, 1000);
});

test('parseHookPayload works on a payload cut at 8 KB and takes the top-level session_id', () => {
  const big = payload('PostToolUse', {
    tool_name: 'mcp__x__y',
    tool_input: { session_id: 'other-session', text: 'ą'.repeat(10_000) },
  });
  const cut = Buffer.from(big).subarray(0, 8192).toString('utf8');
  const e = parseHookPayload(cut, 5)!;
  assert.equal(e.sessionId, SID);
  assert.equal(e.event, 'PostToolUse');
  assert.equal(e.toolName, 'mcp__x__y');
});

test('parseHookPayload decodes escapes and rejects payloads without the basics', () => {
  const e = parseHookPayload(payload('SessionStart', { session_title: 'Zażółć \"gęślą\" jaźń' }), 1)!;
  assert.equal(e.sessionTitle, 'Zażółć "gęślą" jaźń');
  assert.equal(parseHookPayload('{"foo":"bar"}', 1), undefined);
  assert.equal(parseHookPayload('', 1), undefined);
});

test('statusFromEvent maps events', () => {
  const ev = (event: string, extra: Record<string, string> = {}) => ({ sessionId: SID, event, at: 0, ...extra });
  assert.equal(statusFromEvent(ev('UserPromptSubmit')), 'running');
  assert.equal(statusFromEvent(ev('PreToolUse', { toolName: 'Bash' })), 'running');
  assert.equal(statusFromEvent(ev('PreToolUse', { toolName: 'AskUserQuestion' })), 'waiting');
  assert.equal(statusFromEvent(ev('PreToolUse', { toolName: 'ExitPlanMode' })), 'waiting');
  assert.equal(statusFromEvent(ev('PermissionRequest')), 'waiting');
  assert.equal(statusFromEvent(ev('Notification', { notificationType: 'permission_prompt' })), 'waiting');
  assert.equal(statusFromEvent(ev('PostToolUse')), 'running');
  assert.equal(statusFromEvent(ev('Stop')), 'done');
  assert.equal(statusFromEvent(ev('SessionStart')), 'idle');
  assert.equal(statusFromEvent(ev('SessionEnd')), 'idle');
});

test('effectiveStatus: stale, seen, interrupted', () => {
  const run = { sessionId: SID, event: 'PreToolUse', toolName: 'Bash', at: 1_000_000 };
  const stop = { sessionId: SID, event: 'Stop', at: 1_000_000 };
  const base = { now: 1_000_000 + 60_000, staleAfterMs: 15 * 60_000 };
  assert.equal(effectiveStatus(run, base), 'running');
  assert.equal(effectiveStatus(run, { ...base, now: 1_000_000 + 16 * 60_000 }), 'stale');
  assert.equal(effectiveStatus(run, { ...base, interruptedAt: 1_000_500 }), 'idle');
  assert.equal(effectiveStatus(run, { ...base, interruptedAt: 900_000 }), 'running', 'old interruption does not count');
  assert.equal(effectiveStatus(stop, base), 'done');
  assert.equal(effectiveStatus(stop, { ...base, seenAt: 1_000_001 }), 'idle');
  assert.equal(effectiveStatus(stop, { ...base, seenAt: 999_999 }), 'done', 'seen before it finished');
  assert.equal(effectiveStatus(undefined, base), 'idle');
});

// ---------- transcripts ----------

const line = (o: unknown) => JSON.stringify(o);

test('extractTitle follows Claude Code priority', () => {
  const head = [line({ type: 'user', message: { role: 'user', content: 'First prompt\nsecond line' } })];
  assert.equal(extractTitle(head, []), 'First prompt');
  const withLast = [line({ type: 'last-prompt', lastPrompt: 'Last one' })];
  assert.equal(extractTitle(head, withLast), 'Last one');
  const withAi = [...withLast, line({ type: 'ai-title', aiTitle: 'Old AI' }), line({ type: 'ai-title', aiTitle: 'New AI' })];
  assert.equal(extractTitle(head, withAi), 'New AI');
  const withCustom = [line({ type: 'custom-title', customTitle: 'Mine' }), ...withAi];
  assert.equal(extractTitle(head, withCustom), 'Mine');
  assert.equal(extractTitle([line({ type: 'user', message: { content: '<command-name>/clear</command-name>' } })], []), undefined);
});

test('isInterrupted looks at the last conversation message only', () => {
  const user = (content: unknown) => line({ type: 'user', message: { role: 'user', content } });
  const assistant = line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });
  assert.equal(isInterrupted([assistant, user([{ type: 'text', text: '[Request interrupted by user]' }])]), true);
  assert.equal(isInterrupted([user('[Request interrupted by user for tool use]'), line({ type: 'ai-title', aiTitle: 'x' })]), true);
  assert.equal(isInterrupted([user('[Request interrupted by user]'), assistant]), false);
  assert.equal(isInterrupted([user('hello')]), false);
});

test('chunkLines drops the partial first line of a tail chunk', () => {
  assert.deepEqual(chunkLines('tial"}\n{"a":1}\n{"b":2}\n', true), ['{"a":1}', '{"b":2}']);
  assert.deepEqual(chunkLines('{"a":1}\n\n', false), ['{"a":1}']);
});

test('TranscriptCache reads head + tail of a big file and skips sub-agent transcripts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-tr-'));
  const file = path.join(dir, `${SID}.jsonl`);
  const filler = line({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(1000) }] } });
  const parts = [line({ type: 'session-owner' }), line({ type: 'user', message: { content: 'Hello there' } })];
  for (let i = 0; i < 600; i++) parts.push(filler); // ~600 KB, title only in the tail
  parts.push(line({ type: 'ai-title', aiTitle: 'Big session' }));
  fs.writeFileSync(file, parts.join('\n') + '\n');
  const cache = new TranscriptCache();
  const info = cache.read(file)!;
  assert.equal(info.id, SID);
  assert.equal(info.title, 'Big session');
  assert.equal(info.interrupted, false);
  assert.equal(cache.read(file), info, 'cached while unchanged');

  const side = path.join(dir, 'agent.jsonl');
  fs.writeFileSync(side, line({ type: 'user', isSidechain: true, message: { content: 'x' } }) + '\n');
  assert.equal(cache.read(side), undefined);
  assert.equal(cache.read(path.join(dir, 'missing.jsonl')), undefined);
});

test('last activity = last message, not the file time (Claude Code appends metadata when it restores a session)', () => {
  const msg = (type: string, ts: string) => line({ type, timestamp: ts, message: { content: 'x' } });
  const lines = [
    msg('user', '2026-11-14T08:06:13.691Z'),
    msg('assistant', '2026-11-14T08:06:19.162Z'),
    line({ type: 'system', subtype: 'stop_hook_summary', timestamp: '2026-11-14T08:06:19.205Z' }),
    line({ type: 'last-prompt', lastPrompt: 'x' }),
    line({ type: 'ai-title', aiTitle: 'x' }),
    line({ type: 'cost-state' }),
  ];
  assert.equal(lastMessageTime(lines), Date.parse('2026-11-14T08:06:19.162Z'));
  assert.equal(lastMessageTime([line({ type: 'ai-title', aiTitle: 'x' })]), undefined);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-ts-'));
  const file = path.join(dir, `${SID}.jsonl`);
  fs.writeFileSync(file, lines.join('\n') + '\n'); // mtime = now
  const info = new TranscriptCache().read(file)!;
  assert.equal(info.lastMessageAt, Date.parse('2026-11-14T08:06:19.162Z'));
  assert.ok(info.mtimeMs - info.lastMessageAt! > 24 * 3600 * 1000);

  assert.equal(isActivityEvent({ sessionId: SID, event: 'SessionStart', at: 0 }), false);
  assert.equal(isActivityEvent({ sessionId: SID, event: 'SessionEnd', at: 0 }), false);
  assert.equal(isActivityEvent({ sessionId: SID, event: 'PreToolUse', at: 0 }), true);
});

test('encodeProjectPath matches Claude Code directory names', () => {
  assert.equal(encodeProjectPath('/Users/me/projects/my-app'), '-Users-me-projects-my-app');
  assert.equal(encodeProjectPath('/Users/a/my_app.v2'), '-Users-a-my-app-v2');
});

test('compactAgo never exceeds 2 characters (VS Code badge limit)', () => {
  const now = 1_800_000_000_000;
  const at = (min: number) => compactAgo(now - min * 60_000, now);
  assert.equal(at(0), '1m');
  assert.equal(at(3), '3m');
  assert.equal(at(9), '9m');
  assert.equal(at(20), '½h');
  assert.equal(at(50), '1h');
  assert.equal(at(5 * 60), '5h');
  assert.equal(at(27 * 60), '1d');
  assert.equal(at(4 * 1440), '4d');
  assert.equal(at(12 * 1440), '2w');
  assert.equal(at(90 * 1440), '3M');
  assert.equal(at(800 * 1440), '2y');
  for (let m = 0; m < 20 * 365 * 1440; m += 37) assert.ok([...at(m)].length <= 2 && at(m).length <= 2, `${m} → ${at(m)}`);
});

// ---------- model ----------

test('folders: add, nest, refuse cycles, delete moves content up', () => {
  const s = model.emptyState();
  const a = model.addFolder(s, 'A', null);
  const b = model.addFolder(s, 'B', a);
  const c = model.addFolder(s, 'C', b);
  model.placeSession(s, 'S1', b);
  model.placeSession(s, 'S2', c);
  assert.equal(model.folderPath(s, c), 'A / B / C');
  assert.equal(model.moveFolder(s, a, c), false, 'A into its own grandchild');
  assert.equal(model.moveFolder(s, a, a), false, 'A into itself');
  assert.equal(model.moveFolder(s, c, null), true);
  assert.equal(s.folders[c].parent, null);
  model.moveFolder(s, c, b);
  model.deleteFolder(s, b);
  assert.equal(s.folders[b], undefined);
  assert.equal(s.folders[c].parent, a);
  assert.equal(s.placement.S1, a);
  assert.equal(s.placement.S2, c);
  model.deleteFolder(s, a);
  assert.equal(s.placement.S1, undefined, 'top-level folder deleted → session goes to the root');
  assert.deepEqual(model.childFolders(s, null), [c]);
});

test('labels: defaults, custom, invalid ids ignored', () => {
  const s = model.emptyState();
  assert.deepEqual(s.labelDefs.map((l) => l.name), ['To do', 'In progress', 'In review', 'Testing', 'Done']);
  assert.deepEqual(s.labelDefs.map((l) => l.color), [null, 'blue', 'pink', 'yellow', 'gray'], 'no orange / green — status colours');
  model.setLabel(s, 'S1', 'testing');
  assert.equal(s.labels.S1, 'testing');
  model.setLabel(s, 'S1', 'nope');
  assert.equal(s.labels.S1, undefined);
  const blocked = model.addLabel(s, 'Blocked');
  assert.equal(blocked.color, 'red', 'first free colour suggested');
  assert.equal(model.addLabel(s, ' blocked ').id, blocked.id, 'same name → same label');
  assert.equal(model.addLabel(s, 'Waiting', null).color, null);
  model.setLabel(s, 'S2', blocked.id);
  assert.equal(s.labels.S2, blocked.id);
});

test('normalize survives garbage and dangling references', () => {
  assert.deepEqual(model.normalize(undefined), model.emptyState());
  assert.deepEqual(model.normalize('x'), model.emptyState());
  const s = model.normalize({
    folders: { a: { name: 'A', parent: 'b' }, b: { name: 'B', parent: 'a' }, c: { name: 'C', parent: 'gone' }, d: 5 },
    placement: { S1: 'a', S2: 'gone', S3: 7 },
    labels: { S1: 'todo', S2: 'nope' },
    seen: { S1: 10, S2: 'x' },
  });
  assert.deepEqual(Object.keys(s.folders).sort(), ['a', 'b', 'c']);
  assert.ok(s.folders.a.parent === null || s.folders.b.parent === null, 'cycle broken');
  assert.equal(s.folders.c.parent, null);
  assert.deepEqual(s.placement, { S1: 'a' });
  assert.deepEqual(s.labels, { S1: 'todo' });
  assert.deepEqual(s.seen, { S1: 10 });
});

// ---------- hooks (settings.json) ----------

const userSettings = () => ({
  model: 'opus',
  permissions: { allow: ['Bash(ls:*)'] },
  hooks: {
    Stop: [{ hooks: [{ type: 'command', command: 'node "/x/notifier-on-stop.js"' }] }],
    PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: 'node "/x/q.js"' }] }],
  },
});

test('addOurHooks keeps existing hooks, is idempotent; removeOurHooks restores the original', () => {
  const s: any = userSettings();
  assert.equal(hooks.hasOurHooks(s), false);
  assert.equal(hooks.addOurHooks(s), hooks.HOOK_SPECS.length);
  assert.equal(hooks.hasOurHooks(s), true);
  assert.equal(hooks.addOurHooks(s), 0, 'second install adds nothing');
  assert.equal(s.hooks.Stop.length, 2);
  assert.equal(s.hooks.Stop[0].hooks[0].command, 'node "/x/notifier-on-stop.js"');
  assert.equal(s.hooks.PreToolUse[0].matcher, 'AskUserQuestion');
  assert.equal(s.hooks.PreToolUse[1].matcher, '*');
  assert.equal(s.hooks.Stop[1].matcher, undefined);
  assert.equal(hooks.removeOurHooks(s), hooks.HOOK_SPECS.length);
  assert.deepEqual(s, userSettings());
  const empty: any = {};
  hooks.addOurHooks(empty);
  hooks.removeOurHooks(empty);
  assert.deepEqual(empty, {});
});

test('readSettings refuses invalid JSON; writeSettings backs up and writes valid JSON', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-set-'));
  const file = path.join(dir, 'settings.json');
  assert.deepEqual(hooks.readSettings(file), {});
  fs.writeFileSync(file, '{ "a": 1, }');
  assert.throws(() => hooks.readSettings(file));
  fs.writeFileSync(file, JSON.stringify(userSettings()));
  const s = hooks.readSettings(file);
  hooks.addOurHooks(s);
  const backup = hooks.writeSettings(file, s)!;
  assert.deepEqual(JSON.parse(fs.readFileSync(backup, 'utf8')), userSettings());
  assert.equal(hooks.hasOurHooks(hooks.readSettings(file)), true);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
});

// ---------- the hook command itself ----------

function runHook(shell: string, input: string | Buffer, home: string) {
  return spawnSync(shell, ['-c', hooks.HOOK_COMMAND], {
    input,
    env: { PATH: process.env.PATH, HOME: '/nonexistent', CLAUDE_CONFIG_DIR: home },
    timeout: 5000,
  });
}

for (const shell of ['sh', 'bash', 'zsh']) {
  const available = spawnSync('which', [shell]).status === 0;
  test(`hook command (${shell}) writes <sid>.json, stays silent, exits 0`, { skip: !available }, () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'st-hook-'));
    const stateFile = path.join(home, 'session-tree', 'state', `${SID}.json`);

    // big payload with multi-byte text across the 8 KB boundary and a nested session_id
    const big = payload('PostToolUse', {
      tool_name: 'Read',
      tool_input: { session_id: 'nested-should-not-win', file_path: '/x' },
      tool_response: 'żółć '.repeat(50_000),
    });
    const t0 = Date.now();
    const r = runHook(shell, big, home);
    const ms = Date.now() - t0;
    assert.equal(r.status, 0);
    assert.equal(r.stdout.length, 0, 'hook must print nothing (UserPromptSubmit output would reach Claude)');
    assert.equal(r.stderr.toString(), '');
    const stored = fs.readFileSync(stateFile);
    assert.ok(stored.length <= 8192, `stored ${stored.length} bytes`);
    const ev = parseHookPayload(stored.toString('utf8'), 0)!;
    assert.equal(ev.sessionId, SID);
    assert.equal(ev.event, 'PostToolUse');
    assert.equal(ev.toolName, 'Read');
    assert.ok(ms < 1500, `took ${ms} ms`);

    // next event replaces the file atomically, no temp files left behind
    assert.equal(runHook(shell, payload('Stop'), home).status, 0);
    assert.equal(parseHookPayload(fs.readFileSync(stateFile, 'utf8'), 0)!.event, 'Stop');
    assert.deepEqual(fs.readdirSync(path.dirname(stateFile)), [`${SID}.json`]);

    // garbage / no session id / unsafe id → nothing written, still exit 0
    for (const bad of ['not json', '{}', '{"session_id":"../../etc/passwd","hook_event_name":"Stop"}', '']) {
      const rb = runHook(shell, bad, home);
      assert.equal(rb.status, 0);
      assert.equal(rb.stdout.length, 0);
    }
    assert.deepEqual(fs.readdirSync(path.dirname(stateFile)), [`${SID}.json`]);

    // SessionStart (also sent when VS Code reloads and Claude restores the tab) keeps the existing status…
    assert.equal(runHook(shell, payload('SessionStart', { source: 'resume' }), home).status, 0);
    assert.equal(parseHookPayload(fs.readFileSync(stateFile, 'utf8'), 0)!.event, 'Stop');
    // …but a brand-new session gets its first file from SessionStart
    const other = 'bbbbbbbb-0000-4000-8000-000000000002';
    const fresh = payload('SessionStart', { source: 'startup' }).replace(SID, other);
    assert.equal(runHook(shell, fresh, home).status, 0);
    assert.equal(parseHookPayload(fs.readFileSync(path.join(path.dirname(stateFile), `${other}.json`), 'utf8'), 0)!.event, 'SessionStart');
    // and any real event still replaces it
    assert.equal(runHook(shell, payload('UserPromptSubmit'), home).status, 0);
    assert.equal(parseHookPayload(fs.readFileSync(stateFile, 'utf8'), 0)!.event, 'UserPromptSubmit');
  });
}

test('hooks from an older version are upgraded in place, other hooks untouched', () => {
  const OLD =
    'd="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/session-tree/state"; h=$(head -c 8192); cat >/dev/null; ' +
    "s=$(printf '%s' \"$h\" | LC_ALL=C grep -o '\"session_id\":\"[0-9A-Za-z_-]*\"' | head -n 1 | cut -d'\"' -f4); " +
    '[ -n "$s" ] && mkdir -p "$d" && printf \'%s\' "$h" > "$d/$s.$$.tmp" && mv -f "$d/$s.$$.tmp" "$d/$s.json"; exit 0';
  const s: any = userSettings();
  hooks.addOurHooks(s, OLD);
  delete s.hooks.SessionEnd; // an event the old version did not have
  assert.equal(hooks.hasAnyOurHooks(s), true);
  assert.equal(hooks.ourHooksOutdated(s), true);
  assert.equal(hooks.upgradeOurHooks(s), hooks.HOOK_SPECS.length); // 8 commands replaced + 1 entry added
  assert.equal(hooks.ourHooksOutdated(s), false);
  assert.equal(hooks.upgradeOurHooks(s), 0, 'idempotent');
  assert.equal(s.hooks.Stop[0].hooks[0].command, 'node "/x/notifier-on-stop.js"');
  assert.equal(s.hooks.PreToolUse[0].matcher, 'AskUserQuestion');
  assert.equal(hooks.ourHooksOutdated(userSettings()), false, 'nothing of ours installed → nothing to upgrade');
  hooks.removeOurHooks(s);
  assert.deepEqual(s, userSettings());
});

test('hook command is one line without characters that break JSON settings', () => {
  assert.ok(!hooks.HOOK_COMMAND.includes('\n'));
  const roundTrip = JSON.parse(JSON.stringify({ c: hooks.HOOK_COMMAND })).c;
  assert.equal(roundTrip, hooks.HOOK_COMMAND);
  assert.ok(hooks.HOOK_COMMAND.includes(hooks.MARKER));
  // sanity: valid POSIX sh syntax
  execFileSync('sh', ['-n', '-c', hooks.HOOK_COMMAND]);
});

test('next session: waiting first, then finished, each longest-waiting first', () => {
  const order = attentionOrder([
    { id: 'run', status: 'running', lastActivity: 1 },
    { id: 'done-late', status: 'done', lastActivity: 50, event: { at: 50 } },
    { id: 'wait-late', status: 'waiting', lastActivity: 40, event: { at: 40 } },
    { id: 'done-early', status: 'done', lastActivity: 10, event: { at: 10 } },
    { id: 'wait-early', status: 'waiting', lastActivity: 30, event: { at: 20 } },
    { id: 'idle', status: 'idle', lastActivity: 5 },
    { id: 'stale', status: 'stale', lastActivity: 5 },
  ]);
  assert.deepEqual(order, ['wait-early', 'wait-late', 'done-early', 'done-late']);
});

test('next session: repeated presses cycle, a handled session drops out', () => {
  assert.equal(nextInCycle([]), undefined);
  assert.equal(nextInCycle(['a', 'b', 'c']), 'a');
  assert.equal(nextInCycle(['a', 'b', 'c'], 'a'), 'b');
  assert.equal(nextInCycle(['a', 'b', 'c'], 'c'), 'a', 'wraps around');
  assert.equal(nextInCycle(['b', 'c'], 'a'), 'b', 'last one was handled → most urgent again');
  assert.equal(nextInCycle(['a'], 'a'), 'a', 'only one: stays on it');
});

test('resume: last prompt from Claude Code\'s last-prompt line, reply, git branch', () => {
  const L = (o: object) => JSON.stringify(o);
  const tail = [
    L({ type: 'user', origin: { kind: 'human' }, gitBranch: 'main', message: { role: 'user', content: [{ type: 'text', text: '<ide_selection>x</ide_selection>' }, { type: 'text', text: 'Fix the **login** bug' }] } }),
    L({ type: 'assistant', gitBranch: 'main', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }] } }),
    L({ type: 'assistant', gitBranch: 'main', message: { role: 'assistant', content: [{ type: 'text', text: '## Done\n\n- fixed `login()` in [auth.ts](src/auth.ts)\n```ts\ncode\n```' }] } }),
    L({ type: 'last-prompt', lastPrompt: 'Fix the login bug', sessionId: 'x' }),
    L({ type: 'user', gitBranch: 'feat/x', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'output' }] } }),
  ];
  const r = extractResume(tail);
  assert.equal(r.lastPrompt, 'Fix the login bug');
  assert.equal(r.lastReply, 'Done fixed login() in auth.ts ⟨code⟩');
  assert.equal(r.gitBranch, 'feat/x', 'branch of the newest line');
});

test('resume: no reply shown while Claude has not answered the newest prompt', () => {
  const L = (o: object) => JSON.stringify(o);
  const tail = [
    L({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Answer to the old question' }] } }),
    L({ type: 'user', isMeta: true, message: { role: 'user', content: 'meta text' } }),
    L({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }),
    L({ type: 'user', message: { role: 'user', content: 'New question' } }),
    L({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } }),
  ];
  const r = extractResume(tail);
  assert.equal(r.lastPrompt, 'New question', 'falls back to the message when there is no last-prompt line');
  assert.equal(r.lastReply, undefined);
  assert.deepEqual(extractResume([]), {});
});

test('plain preview: one line, no markdown, cut with …', () => {
  assert.equal(plainPreview('**Bold** and __x__ ~~y~~\n\n1. one\n2. two'), 'Bold and x y one two');
  assert.equal(plainPreview('a '.repeat(200), 20), 'a a a a a a a a a a…');
  assert.equal(plainPreview('```js\nnever closed'), '⟨code⟩');
});

test('check setup: home folder hidden, also in encoded project folder names', () => {
  const home = '/Users/jane';
  const text = 'settings /Users/jane/.claude/settings.json; dir /Users/jane/.claude/projects/-Users-jane-work-app; other /Users/janeway/x, -Users-janeway-y';
  assert.equal(
    redact(text, home),
    'settings ~/.claude/settings.json; dir ~/.claude/projects/~-work-app; other /Users/janeway/x, -Users-janeway-y',
  );
  assert.equal(redact('C:\\Users\\jane\\x', 'C:\\Users\\jane'), '~\\x');
});

test('check setup: the real hook command runs and writes its state file; a broken one is reported', () => {
  const ok = hookSmokeTest();
  assert.equal(ok.ok, true, ok.error);
  assert.equal(hookSmokeTest('exit 3').ok, false);
  assert.match(hookSmokeTest('exit 3').error!, /exit code 3/);
  assert.match(hookSmokeTest('echo hi').error!, /printed output/);
  assert.match(hookSmokeTest('cat >/dev/null').error!, /not written/);
});

test('check setup: settings that switch hooks off', () => {
  assert.deepEqual(
    hookBlockers([
      { label: 'user', settings: { disableAllHooks: true } },
      { label: 'project', settings: { allowManagedHooksOnly: true } }, // counts only in managed settings
      { label: 'managed', settings: { allowManagedHooksOnly: true }, managed: true },
      { label: 'none' },
    ]),
    ['user: "disableAllHooks": true', 'managed: "allowManagedHooksOnly": true'],
  );
});

test('check setup: report lines, fixes and summary; newest hook event', () => {
  const checks = [
    { level: 'ok' as const, title: 'A' },
    { level: 'warn' as const, title: 'B', detail: 'why', fix: 'do this' },
    { level: 'fail' as const, title: 'C' },
  ];
  assert.deepEqual(summarize(checks), { problems: 1, warnings: 1 });
  assert.equal(formatReport(['Head'], checks), 'Head\n\n✓ A\n⚠ B — why\n    → do this\n✗ C\n\n1 problem(s), 1 warning(s).\n');
  assert.match(formatReport([], [{ level: 'ok', title: 'A' }]), /Everything looks fine/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-ev-'));
  assert.equal(latestEvent(dir), undefined);
  fs.writeFileSync(path.join(dir, 'a.json'), payload('Stop'));
  fs.writeFileSync(path.join(dir, 'b.json'), payload('PreToolUse', { session_id: 'b' }));
  fs.utimesSync(path.join(dir, 'a.json'), new Date(1000), new Date(1000));
  assert.equal(latestEvent(dir)?.event, 'PreToolUse');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('folders: colour and collapsed state are kept, checked and cleaned up', () => {
  const s = model.emptyState();
  const a = model.addFolder(s, 'A', null);
  const b = model.addFolder(s, 'B', a);
  assert.equal(model.isCollapsed(s, a), false, 'folders start open');
  assert.equal(model.isCollapsed(s, model.OLDER_KEY), true, '"Older" starts closed');
  model.setFolderColor(s, a, 'purple');
  s.collapsed[a] = true;
  s.collapsed[b] = true;
  const back = model.normalize(JSON.parse(JSON.stringify(s)));
  assert.equal(back.folders[a].color, 'purple');
  assert.equal(model.isCollapsed(back, a), true);
  model.setFolderColor(s, a, null);
  assert.equal('color' in s.folders[a], false);
  model.setFolderColor(s, a, 'magenta' as any);
  assert.equal('color' in s.folders[a], false, 'unknown colour = no colour');
  model.deleteFolder(s, b);
  assert.equal(b in s.collapsed, false);
  const junk = model.normalize({ folders: { f1: { name: 'X', parent: null, color: 'chartreuse' } }, collapsed: { f1: 'yes', gone: true, older: false } });
  assert.equal('color' in junk.folders.f1, false);
  assert.deepEqual(junk.collapsed, { older: false });
});

test('labels: rename, recolour, delete (also from sessions)', () => {
  const s = model.emptyState();
  model.setLabel(s, 'S1', 'review');
  model.setLabel(s, 'S2', 'review');
  model.setLabel(s, 'S3', 'done');
  assert.equal(model.renameLabel(s, 'review', '  In code review '), true);
  assert.equal(s.labelDefs.find((l) => l.id === 'review')!.name, 'In code review');
  assert.equal(model.renameLabel(s, 'review', 'done'), false, 'name of another label');
  assert.equal(model.renameLabel(s, 'review', '  '), false);
  assert.equal(model.renameLabel(s, 'review', 'IN CODE REVIEW'), true, 'own name in other case is fine');
  model.setLabelColor(s, 'review', 'purple');
  assert.equal(s.labelDefs.find((l) => l.id === 'review')!.color, 'purple');
  model.setLabelColor(s, 'review', 'magenta' as any);
  assert.equal(s.labelDefs.find((l) => l.id === 'review')!.color, null);
  assert.equal(model.deleteLabel(s, 'review'), 2);
  assert.equal(s.labels.S1, undefined);
  assert.equal(s.labels.S3, 'done');
  assert.ok(!s.labelDefs.some((l) => l.id === 'review'));
  const back = model.normalize(JSON.parse(JSON.stringify(s)));
  assert.ok(!back.labelDefs.some((l) => l.id === 'review'), 'a deleted default does not come back');
});

test('labels: state of 0.1–0.4 (git colours) is migrated once', () => {
  const v1 = {
    v: 1,
    labels: { S1: 'done', S2: 'l1', S3: 'testing' },
    labelDefs: [
      { id: 'todo', name: 'TODO', color: 'gitDecoration.submoduleResourceForeground' },
      { id: 'progress', name: 'In progress', color: 'gitDecoration.modifiedResourceForeground' },
      { id: 'testing', name: 'Testing', color: 'gitDecoration.conflictingResourceForeground' },
      { id: 'done', name: 'Done', color: 'gitDecoration.addedResourceForeground' },
      { id: 'l1', name: 'Blocked', color: 'gitDecoration.deletedResourceForeground' },
      { id: 'l2', name: 'Odd', color: 'some.unknown.colour' },
    ],
  };
  const s = model.normalize(v1);
  assert.deepEqual(
    s.labelDefs.map((l) => [l.id, l.name, l.color]),
    [
      ['todo', 'To do', null],
      ['progress', 'In progress', 'blue'],
      ['review', 'In review', 'pink'],
      ['testing', 'Testing', 'yellow'],
      ['done', 'Done', 'gray'],
      ['l1', 'Blocked', 'red'],
      ['l2', 'Odd', null],
    ],
  );
  assert.deepEqual(s.labels, { S1: 'done', S2: 'l1', S3: 'testing' }, 'sessions keep their labels');
  assert.equal(s.v, 2);
  // once migrated, a v2 state is taken as it is
  s.labelDefs = s.labelDefs.filter((l) => l.id !== 'review');
  assert.ok(!model.normalize(JSON.parse(JSON.stringify(s))).labelDefs.some((l) => l.id === 'review'));
});

/** Payload of a sub-agent's event: agent_id stands before hook_event_name, as Claude Code sends it. */
function agentPayload(event: string, agentId: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ session_id: SID, cwd: '/Users/x/app', agent_id: agentId, agent_type: 'Explore', hook_event_name: event, ...extra });
}

for (const shell of ['sh', 'bash', 'zsh']) {
  const available = spawnSync('which', [shell]).status === 0;
  test(`hook command (${shell}): sub-agent events also go to <sid>.agents/<agent>.json`, { skip: !available }, () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'st-hook-'));
    const state = path.join(home, 'session-tree', 'state');
    const agentFile = path.join(state, `${SID}.agents`, 'a1b2.json');

    assert.equal(runHook(shell, agentPayload('PreToolUse', 'a1b2', { tool_name: 'Bash', tool_input: { command: 'ls' } }), home).status, 0);
    assert.equal(parseHookPayload(fs.readFileSync(agentFile, 'utf8'), 0)!.event, 'PreToolUse');
    assert.equal(parseHookPayload(fs.readFileSync(path.join(state, `${SID}.json`), 'utf8'), 0)!.event, 'PreToolUse', 'the session sees its agents working, as before');

    // the end of a sub-agent does not touch the session's status
    assert.equal(runHook(shell, payload('Stop'), home).status, 0);
    const r = runHook(shell, agentPayload('SubagentStop', 'a1b2', { agent_transcript_path: '/x/agent-a1b2.jsonl' }), home);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.length, 0);
    assert.equal(parseHookPayload(fs.readFileSync(agentFile, 'utf8'), 0)!.event, 'SubagentStop');
    assert.equal(parseHookPayload(fs.readFileSync(path.join(state, `${SID}.json`), 'utf8'), 0)!.event, 'Stop');

    // text Claude writes cannot fake an agent: only an agent_id before "tool_input" counts
    const fake = payload('PreToolUse', { tool_name: 'Write', tool_input: { content: '"agent_id":"evil" "hook_event_name":"SubagentStop"' } });
    assert.equal(runHook(shell, fake, home).status, 0);
    assert.deepEqual(fs.readdirSync(path.join(state, `${SID}.agents`)), ['a1b2.json']);
    assert.equal(parseHookPayload(fs.readFileSync(path.join(state, `${SID}.json`), 'utf8'), 0)!.event, 'PreToolUse', 'the session still gets its event');
    // unsafe agent ids are not used as file names
    runHook(shell, agentPayload('PreToolUse', '../x'), home);
    assert.deepEqual(fs.readdirSync(path.join(state, `${SID}.agents`)), ['a1b2.json']);
    assert.ok(!fs.readdirSync(state).some((n) => n.endsWith('.tmp')));
  });
}

test('sub-agents: what a tool call shows (no paths, no command lines)', () => {
  const ev = (tool: string, input: Record<string, unknown>) => JSON.stringify({ session_id: SID, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input });
  assert.equal(agents.describeAction(ev('Bash', { command: 'npm test -- --grep x', description: 'Run the tests' }), 'Bash'), 'Bash: Run the tests');
  assert.equal(agents.describeAction(ev('Bash', { command: 'curl -H "Authorization: Bearer abc" https://x' }), 'Bash'), 'Bash: curl');
  assert.equal(agents.describeAction(ev('Edit', { file_path: '/Users/x/app/src/tree.ts', old_string: 'a' }), 'Edit'), 'Edit tree.ts');
  assert.equal(agents.describeAction(ev('WebFetch', { url: 'https://code.claude.com/docs/hooks?x=1' }), 'WebFetch'), 'WebFetch code.claude.com');
  assert.equal(agents.describeAction(ev('Grep', { pattern: 'agent_id' }), 'Grep'), 'Grep agent_id');
  assert.equal(agents.describeAction(ev('mcp__youtrack__get_issue', { id: 'X-1' }), 'mcp__youtrack__get_issue'), 'youtrack: get_issue');
  assert.equal(agents.describeAction(ev('Bash', { command: 'echo "description":"fake"' }), 'Bash'), 'Bash: echo', 'a quoted key inside the command is not a field');
  assert.equal(agents.describeAction('{}', undefined), undefined);
});

test('sub-agents: status from events, meta, the transcript end and the turn of the session', () => {
  const now = 10_000_000;
  const base = { now, staleAfterMs: 15 * 60_000, metaAt: now - 60_000, writtenAt: now - 5_000, waited: true, hooked: true };
  const ev = (event: string, at: number, toolName?: string) => ({ sessionId: SID, event, at, toolName });
  assert.equal(agents.agentStatus({ ...base, event: ev('PreToolUse', now - 1000, 'Bash') }).status, 'running');
  assert.equal(agents.agentStatus({ ...base, event: ev('PermissionRequest', now - 1000) }).status, 'waiting');
  assert.deepEqual(agents.agentStatus({ ...base, event: ev('SubagentStop', now - 2000) }), { status: 'done', doneAt: now - 2000, lastAt: now - 2000 });
  assert.equal(agents.agentStatus({ ...base, finished: true }).status, 'done', 'meta says finished (background agents)');
  assert.deepEqual(agents.agentStatus({ ...base, ended: true }), { status: 'done', doneAt: now - 5000, lastAt: now - 5000 }, 'the transcript ends with the result');
  // silent for long: "no signal" when its session's agents send hook events, otherwise finished
  const quiet = { ...base, event: ev('PostToolUse', now - 20 * 60_000), writtenAt: now - 20 * 60_000 };
  assert.equal(agents.agentStatus(quiet).status, 'stale');
  assert.equal(agents.agentStatus({ ...base, writtenAt: now - 20 * 60_000, hooked: false }).status, 'done');
  // thinking without writing: still working (it used to look finished after 90 s)
  assert.equal(agents.agentStatus({ ...base, writtenAt: now - 5 * 60_000, hooked: false }).status, 'running');
  // the turn that waited for it is over: Stop / new prompt / Esc after its last sign of life
  const fg = { ...base, event: ev('PostToolUse', now - 60_000), writtenAt: now - 60_000 };
  assert.equal(agents.agentStatus({ ...fg, parentEvent: ev('Stop', now - 10_000) }).status, 'done');
  assert.equal(agents.agentStatus({ ...fg, parentInterruptedAt: now - 10_000 }).status, 'done');
  assert.equal(agents.agentStatus({ ...fg, parentEvent: ev('PostToolUse', now - 10_000) }).status, 'running');
  // …an agent the turn does not wait for (background, workflow) goes on
  assert.equal(agents.agentStatus({ ...fg, waited: false, parentEvent: ev('Stop', now - 10_000) }).status, 'running');
  assert.equal(agents.agentStatus({ ...fg, waited: false, parentInterruptedAt: now - 10_000 }).status, 'running');
  // …but no agent outlives its session
  assert.equal(agents.agentStatus({ ...fg, waited: false, parentEvent: ev('SessionEnd', now - 10_000) }).status, 'done');
});

test('sub-agents: the end of a transcript (result handed back, final answer) vs. work going on', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-end-'));
  const write = (name: string, lines: unknown[], trailing = '') => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n' + trailing);
    return f;
  };
  const asst = (content: unknown[], stop_reason: string | null = null) => ({ type: 'assistant', message: { role: 'assistant', content, stop_reason } });
  const tool = (name: string) => ({ type: 'tool_use', id: 't', name, input: {} });
  const result = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } };
  const big = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'x'.repeat(300_000) }] } };
  assert.equal(agents.transcriptEnded(write('wf.jsonl', [asst([tool('Read')]), result, asst([tool('StructuredOutput')]), result])), true);
  assert.equal(agents.transcriptEnded(write('hb.jsonl', [asst([{ type: 'text', text: 'done' }, tool('SubagentHandback')]), result])), true);
  assert.equal(agents.transcriptEnded(write('txt.jsonl', [asst([tool('Bash')]), result, asst([{ type: 'text', text: 'All good' }], 'end_turn')])), true);
  assert.equal(agents.transcriptEnded(write('run.jsonl', [asst([tool('StructuredOutput')]), result, asst([tool('Bash')]), result])), false, 'it retried after the result');
  assert.equal(agents.transcriptEnded(write('think.jsonl', [asst([{ type: 'text', text: 'Let me' }], null)])), false, 'text still being streamed');
  assert.equal(agents.transcriptEnded(write('partial.jsonl', [asst([tool('Bash')]), result], '{"type":"assistant","message":{"con')), false, 'half-written last line');
  assert.equal(agents.transcriptEnded(write('bigtail.jsonl', [asst([tool('Grep')]), big])), false, 'a long tool result after a tool call: goes on');
  const att = { type: 'attachment', attachment: 'y'.repeat(200_000) };
  assert.equal(agents.transcriptEnded(write('attach.jsonl', [asst([tool('StructuredOutput')]), result, att, att])), true, 'big attachments after the result: read further back');
  assert.equal(agents.transcriptEnded(path.join(dir, 'missing.jsonl')), false);
});

test('sub-agents: the program of a shell command — no NAME=value, no arguments, no path', () => {
  assert.equal(agents.program('API_KEY=sk-live-123 FOO=1 npm test'), 'npm');
  assert.equal(agents.program('env TOKEN=abc /usr/local/bin/php -r "echo 1;"'), 'php');
  assert.equal(agents.program('./scripts/deploy.sh --prod'), 'deploy.sh');
  assert.equal(agents.program('"/Applications/Visual Studio Code.app" x'), 'Visual', 'quoted path with spaces: first part only, still no secret');
  assert.equal(agents.program('   '), undefined);
  const ev = JSON.stringify({ session_id: SID, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'PASSWORD=hunter2 mysql -u root' } });
  assert.equal(agents.describeAction(ev, 'Bash'), 'Bash: mysql');
  assert.equal(agents.describeAction(JSON.stringify({ tool_name: 'StructuredOutput', tool_input: {} }), 'StructuredOutput'), 'Handing back the result');
});

test('sub-agents: working ones first, finished ones only for a few minutes and at most 8', () => {
  const now = 10_000_000;
  const a = (id: string, status: agents.AgentStatus, startedAt: number, doneAt?: number, lastAt = now): agents.AgentView => ({
    id, sessionId: SID, description: id, type: 'Explore', background: false, status, startedAt, lastAt, doneAt,
  });
  const list = [
    a('d-old', 'done', 1, now - agents.AGENT_LINGER_MS - 1),
    a('r2', 'running', 5),
    a('d1', 'done', 2, now - 1000),
    a('r1', 'running', 3),
    a('gone', 'stale', 0, undefined, now - agents.AGENT_DROP_MS - 1),
    ...Array.from({ length: 10 }, (_, i) => a(`w${i}`, 'done', 10 + i, now - 2000 - i)),
  ];
  const ids = agents.visibleAgents(list, now).map((x) => x.id);
  assert.deepEqual(ids.slice(0, 2), ['r1', 'r2']);
  assert.equal(ids.length, 2 + agents.AGENT_DONE_MAX);
  assert.ok(ids.includes('d1') && !ids.includes('d-old') && !ids.includes('gone'));
});

test('sub-agents: collected from meta files (also workflow runs) and hook events; ids without meta ignored', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'st-agents-')), 'subagents');
  const wf = path.join(dir, 'workflows', 'wf_1');
  fs.mkdirSync(wf, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Review the change', requestShape: 'background' }));
  fs.writeFileSync(path.join(dir, 'agent-a1.jsonl'), '{}\n');
  fs.writeFileSync(path.join(dir, 'agent-a2.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Find callers', finished: true, requestShape: 'background' }));
  fs.writeFileSync(path.join(wf, 'agent-w1.meta.json'), JSON.stringify({ agentType: 'workflow-subagent', description: 'review:bugs', workflowPhase: 'Review', requestShape: 'foreground', inWorkflowRun: true }));
  fs.writeFileSync(path.join(wf, 'agent-w1.jsonl'), '{}\n');
  const now = Date.now();
  const events = new Map([
    ['a1', { sessionId: SID, event: 'PreToolUse', at: now - 1000, toolName: 'Bash', action: 'Bash: Run tests' }],
    ['ghost', { sessionId: SID, event: 'PreToolUse', at: now - 1000 }],
  ]);
  const parentStop = { sessionId: SID, event: 'Stop', at: now + 5000 };
  const got = agents.collectAgents({
    dir, sessionId: SID, events, now: now + 10_000, staleAfterMs: 15 * 60_000, parentEvent: parentStop,
    index: agents.newMetaIndex(), firstSeen: new Map(), ends: new Map(),
  });
  const by = new Map(got.map((x) => [x.id, x]));
  assert.deepEqual([...by.keys()].sort(), ['a1', 'a2', 'w1']);
  assert.equal(by.get('a1')!.status, 'running');
  assert.equal(by.get('a1')!.action, 'Bash: Run tests');
  assert.equal(by.get('a1')!.background, true);
  assert.equal(by.get('a2')!.status, 'done');
  assert.equal(by.get('w1')!.phase, 'Review');
  assert.equal(by.get('w1')!.status, 'running', 'a workflow agent goes on after the turn that started the workflow ended');
  assert.equal(by.get('w1')!.background, true);
  // the same agent ends when its transcript hands the result back
  fs.writeFileSync(path.join(wf, 'agent-w1.jsonl'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'StructuredOutput', input: {} }] } }) + '\n');
  const again = agents.collectAgents({
    dir, sessionId: SID, events, now: now + 10_000, staleAfterMs: 15 * 60_000, parentEvent: parentStop,
    index: agents.newMetaIndex(), firstSeen: new Map(), ends: new Map(),
  });
  assert.equal(again.find((x) => x.id === 'w1')!.status, 'done');
});
