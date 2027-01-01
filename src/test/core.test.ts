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
import { effectiveStatus, foldAgents, isActivityEvent, isSessionEvent, parseHookPayload, statusFromEvent, unreadMarkHolds, wokeSinceHidden } from '../core/status';
import { agoText, compactAgo } from '../core/time';
import { apiErrorText, secondLine } from '../core/secondline';
import { apiErrorOf, chunkLines, extractResume, extractTitle, isInterrupted, lastMessageTime, lastWorkTime, plainPreview, TranscriptCache } from '../core/transcripts';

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

test('Mark as Unread: the mark holds until the session is seen after it or a hook event comes after it', () => {
  const mark = 5000;
  assert.equal(unreadMarkHolds(undefined, undefined, 0), false, 'no mark');
  assert.equal(unreadMarkHolds(mark, undefined, 0), true, 'never seen, no events (no hooks)');
  assert.equal(unreadMarkHolds(mark, 4000, 3000), true, 'seen before the mark, last event before it');
  assert.equal(unreadMarkHolds(mark, mark, mark), true, 'at the same moment: still marked');
  assert.equal(unreadMarkHolds(mark, 5001, 3000), false, 'seen after the mark (opened, its tab became active, Mark as Read)');
  assert.equal(unreadMarkHolds(mark, 4000, 5001), false, 'a hook event after the mark: the normal rules alone decide');
});

test('Hide Session: a hidden session comes back with new work only', () => {
  const at = 5000;
  assert.equal(wokeSinceHidden(at, 4000), false, 'nothing since it was hidden (also when an old event shows as working again)');
  assert.equal(wokeSinceHidden(at, at), false, 'its last sign of work is when it was hidden');
  assert.equal(wokeSinceHidden(at, 5001), true, 'a message, an event or a sub-agent write after it was hidden');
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
  // Claude Code compacts an idle session in the background: its summary is no new message
  const summary = line({ type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: 'This session is being continued… [Request interrupted by user]' } });
  const boundary = line({ type: 'system', subtype: 'compact_boundary' });
  assert.equal(isInterrupted([assistant, user('[Request interrupted by user]'), boundary, summary]), true, 'interrupted, then compacted: still interrupted');
  assert.equal(isInterrupted([user('[Request interrupted by user]'), assistant, boundary, summary]), false, 'answered, then compacted');
  assert.equal(isInterrupted([user('[Request interrupted by user]'), boundary, summary, user('go on')]), false, 'a new prompt after it');
  // the reminder Claude Code adds after the summary is no message of the conversation either
  const meta = line({ type: 'user', isMeta: true, message: { role: 'user', content: '<system-reminder>x</system-reminder>' } });
  assert.equal(isInterrupted([assistant, user('[Request interrupted by user]'), boundary, summary, meta]), true, 'interrupted, then compacted with a meta line');
  assert.equal(isInterrupted([assistant, user('[Request interrupted by user]'), meta, meta]), true, 'meta lines alone');
  assert.equal(isInterrupted([user('[Request interrupted by user]'), assistant, boundary, summary, meta]), false, 'answered, then compacted with a meta line');
  assert.equal(isInterrupted([user('[Request interrupted by user]'), boundary, summary, meta, user('go on'), meta]), false, 'a new prompt, then a reminder');
  assert.equal(isInterrupted([meta, summary]), false, 'nothing of the conversation: not interrupted');
  // lines that are no message (titles, cost, restored sessions) do not count against the limit
  const other = line({ type: 'ai-title', aiTitle: 'x' });
  assert.equal(isInterrupted([assistant, user('[Request interrupted by user]'), ...Array.from({ length: 500 }, () => other)]), true, 'many other lines after it');
});

test('TranscriptCache: a big file whose tail holds only a compaction (a long summary, files attached again) — interrupted as before it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-ti-'));
  const file = path.join(dir, `${SID}.jsonl`);
  const ts = '2026-11-14T08:00:00.000Z';
  const user = (content: unknown, extra = {}) => line({ type: 'user', timestamp: ts, message: { role: 'user', content }, ...extra });
  const assistant = line({ type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(1000) }] } });
  const compaction = [
    line({ type: 'system', subtype: 'compact_boundary', timestamp: ts }),
    user('This session is being continued from a previous conversation.', { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
    // files read before, attached again: well over the tail read
    ...Array.from({ length: 3 }, () => user(`<system-reminder>${'z'.repeat(120 * 1024)}</system-reminder>`, { isMeta: true })),
  ];
  const write = (last: string) => fs.writeFileSync(file, [user('Hello'), ...Array.from({ length: 300 }, () => assistant), last, ...compaction].join('\n') + '\n');
  write(user('[Request interrupted by user for tool use]'));
  assert.ok(Buffer.byteLength(compaction.join('\n')) > 256 * 1024, 'the interruption is out of the tail');
  const cache = new TranscriptCache();
  assert.equal(cache.read(file)?.interrupted, true, 'read back further');
  // a reminder more: what was added is in the tail, nothing of the conversation — as read before
  fs.appendFileSync(file, user('<system-reminder>more</system-reminder>', { isMeta: true }) + '\n');
  assert.equal(cache.read(file)?.interrupted, true);
  assert.equal(new TranscriptCache().read(file)?.interrupted, true, 'also on a first read (a reload)');
  // a prompt of yours after it
  fs.appendFileSync(file, user('go on') + '\n');
  assert.equal(cache.read(file)?.interrupted, false);
  // answered before the compaction
  write(assistant);
  assert.equal(new TranscriptCache().read(file)?.interrupted, false);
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

test('TranscriptCache: a file that is gone for a moment and comes back with the same time and size is read again', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-tg-'));
  const file = path.join(dir, `${SID}.jsonl`);
  const text = [line({ type: 'user', message: { content: 'Hello' } }), line({ type: 'ai-title', aiTitle: 'Back again' })].join('\n') + '\n';
  fs.writeFileSync(file, text);
  const mtime = new Date('2026-12-01T10:00:00.000Z');
  fs.utimesSync(file, mtime, mtime);
  const cache = new TranscriptCache();
  assert.equal(cache.read(file)?.title, 'Back again');
  fs.renameSync(file, `${file}.away`);
  assert.equal(cache.read(file), undefined, 'gone');
  fs.renameSync(`${file}.away`, file);
  fs.utimesSync(file, mtime, mtime);
  assert.equal(cache.read(file)?.title, 'Back again', 'back: the same time and size, read again');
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

test('last work = last message of the conversation itself: not a compaction summary or a meta line Claude Code adds on its own', () => {
  const msg = (type: string, ts: string, extra = {}) => line({ type, timestamp: ts, message: { content: 'x' }, ...extra });
  const lines = [
    msg('user', '2026-11-14T08:06:13.691Z'),
    msg('assistant', '2026-11-14T08:06:19.162Z'),
    // ~54 minutes later, the idle compaction in the background (no hook event follows)
    line({ type: 'system', subtype: 'compact_boundary', timestamp: '2026-11-14T09:00:00.000Z' }),
    msg('user', '2026-11-14T09:00:01.000Z', { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
    msg('user', '2026-11-14T09:00:02.000Z', { isMeta: true }),
  ];
  assert.equal(lastWorkTime(lines), Date.parse('2026-11-14T08:06:19.162Z'));
  assert.equal(lastMessageTime(lines), Date.parse('2026-11-14T09:00:02.000Z'), 'the last message as such is the meta line');
  assert.equal(lastWorkTime([...lines, msg('user', '2026-11-14T09:30:00.000Z')]), Date.parse('2026-11-14T09:30:00.000Z'), 'a new prompt');
  assert.equal(lastWorkTime([lines[2], lines[3]]), undefined);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-tw-'));
  const file = path.join(dir, `${SID}.jsonl`);
  // a big file: the conversation's last message is out of the tail, only a compaction is in it — the
  // start of the conversation (the head) at 08:00, the last work long after it (resumed in a terminal
  // while no window read it), then the compaction in the background: a summary, files attached again
  const filler = (ts: string) => msg('assistant', ts, { message: { content: [{ type: 'text', text: 'y'.repeat(1000) }] } });
  const meta = (size: number) => msg('user', '2026-11-14T09:00:02.000Z', { isMeta: true, message: { content: `<system-reminder>${'m'.repeat(size)}</system-reminder>` } });
  const compaction = (files: number) => [
    line({ type: 'system', subtype: 'compact_boundary', timestamp: '2026-11-14T09:00:00.000Z' }),
    msg('user', '2026-11-14T09:00:01.000Z', { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
    ...Array.from({ length: files }, () => meta(120 * 1024)),
  ];
  const conversation = [msg('user', '2026-11-14T07:59:00.000Z'), ...Array.from({ length: 300 }, () => filler('2026-11-14T08:00:00.000Z')), filler('2026-11-14T08:40:00.000Z')];
  assert.ok(Buffer.byteLength(compaction(3).join('\n')) > 256 * 1024, 'the last work is out of the tail');
  fs.writeFileSync(file, [...conversation, ...compaction(3)].join('\n') + '\n');
  const cache = new TranscriptCache();
  const info = cache.read(file)!;
  assert.equal(info.lastMessageAt, Date.parse('2026-11-14T09:00:02.000Z'));
  assert.equal(info.lastWorkAt, Date.parse('2026-11-14T08:40:00.000Z'), 'read back further, not the start of the file');
  // a meta line more: all that was added is in the tail, nothing of the conversation — as read before
  fs.appendFileSync(file, meta(10) + '\n');
  assert.equal(cache.read(file)?.lastWorkAt, Date.parse('2026-11-14T08:40:00.000Z'));
  // more files attached again, more than half the tail: read back again
  fs.appendFileSync(file, meta(200 * 1024) + '\n');
  assert.equal(cache.read(file)?.lastWorkAt, Date.parse('2026-11-14T08:40:00.000Z'));
  assert.equal(new TranscriptCache().read(file)?.lastWorkAt, Date.parse('2026-11-14T08:40:00.000Z'), 'also on a first read (a reload)');
  // a prompt of yours after it
  fs.appendFileSync(file, msg('user', '2026-11-14T09:30:00.000Z') + '\n');
  assert.equal(cache.read(file)?.lastWorkAt, Date.parse('2026-11-14T09:30:00.000Z'));
  // a compaction larger than what is read back: the start of the conversation, as the best there is
  fs.writeFileSync(file, [...conversation, ...compaction(18)].join('\n') + '\n');
  assert.ok(Buffer.byteLength(compaction(18).join('\n')) > 2 * 1024 * 1024);
  assert.equal(new TranscriptCache().read(file)?.lastWorkAt, Date.parse('2026-11-14T08:00:00.000Z'), 'from the head when even the lines read back hold only the compaction');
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

test('pins: a session placed by hand stays at its place, alone pinned; the others flow around it by activity', () => {
  const s = model.emptyState();
  const auto = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id); // stands in for "by activity"
  const ids = ['A', 'B', 'C', 'D', 'E'];
  const order = (list = ids) => model.orderSessions(s.pins, list.map((id) => ({ id })), auto).map((x) => x.id);
  assert.deepEqual(order(), ['A', 'B', 'C', 'D', 'E'], 'nothing pinned: by activity');
  // dragged up onto the first: right above it, pinned at place 1
  assert.equal(model.placeAt(s, order(), ['E'], 'A', false), true);
  assert.deepEqual(order(), ['E', 'A', 'B', 'C', 'D']);
  assert.deepEqual(s.pins, { E: 1 });
  // dragged down onto an unpinned one: right below it — only the moved one pinned, at place 3
  assert.equal(model.placeAt(s, order(), ['A'], 'B', true), true);
  assert.deepEqual(order(), ['E', 'B', 'A', 'C', 'D']);
  assert.deepEqual({ ...s.pins }, { E: 1, A: 3 }, 'B, above it, stays free');
  // the others flow around the pinned ones: one that becomes the most active takes the first free place
  assert.deepEqual(order(['0', ...ids]), ['E', '0', 'A', 'B', 'C', 'D'], 'E and A keep places 1 and 3');
  // a pinned one moved: the pinned ones keep the places they have now
  model.placeAt(s, order(), ['A'], 'E', false);
  assert.deepEqual(order(), ['A', 'E', 'B', 'C', 'D']);
  assert.deepEqual({ ...s.pins }, { A: 1, E: 2 });
  // several at once, in the order they are shown, each at its place
  model.placeAt(s, order(), ['D', 'A'], 'C', true);
  assert.deepEqual(order(), ['E', 'B', 'C', 'A', 'D']);
  assert.deepEqual({ ...s.pins }, { E: 1, A: 4, D: 5 });
  // nothing to move: the target among the moving, unknown ids, unknown target
  const before = JSON.stringify(s.pins);
  assert.equal(model.placeAt(s, order(), ['A'], 'A', true), false);
  assert.equal(model.placeAt(s, order(), ['X'], 'A', true), false);
  assert.equal(model.placeAt(s, order(), ['A'], 'X', true), false);
  assert.equal(JSON.stringify(s.pins), before);
  // a place past the end (sessions gone): last
  assert.deepEqual(order(['A', 'B', 'D']), ['B', 'A', 'D'], 'A at 4 and D at 5 with only one free: after it');
  // Unpin: it flows again, the others keep their places
  assert.equal(model.unpin(s, ['A', 'nope']), 1);
  assert.deepEqual(order(), ['E', 'A', 'B', 'C', 'D']);
});

test('pins: a pinned session the tree does not show now (hidden) keeps its place and comes back to it', () => {
  const s = model.emptyState();
  const order = (ids: string[]) => model.orderSessions(s.pins, ids.map((id) => ({ id })), (a, b) => a.id.localeCompare(b.id)).map((x) => x.id);
  s.pins.Q = 2; // Q hidden: not among what the tree shows
  model.placeAt(s, ['A', 'B', 'C'], ['C'], 'A', false);
  assert.deepEqual({ ...s.pins }, { Q: 2, C: 1 });
  assert.deepEqual(order(['A', 'B', 'C', 'Q']), ['C', 'Q', 'A', 'B'], 'unhidden: back at place 2');
});

test('pins: one place up or down (Alt+↑ / Alt+↓), not past the ends; only the moved ones pinned', () => {
  const s = model.emptyState();
  const ids = ['A', 'B', 'C', 'D'];
  const order = () => model.orderSessions(s.pins, ids.map((id) => ({ id })), (a, b) => a.id.localeCompare(b.id)).map((x) => x.id);
  assert.equal(model.moveBy(s, order(), ['A'], -1), false, 'the first one up: nowhere');
  assert.equal(model.moveBy(s, order(), ['D'], 1), false, 'the last one down: nowhere');
  assert.deepEqual(s.pins, {});
  assert.equal(model.moveBy(s, order(), ['C'], -1), true);
  assert.deepEqual(order(), ['A', 'C', 'B', 'D']);
  assert.deepEqual({ ...s.pins }, { C: 2 });
  model.moveBy(s, order(), ['A'], 1);
  assert.deepEqual(order(), ['C', 'A', 'B', 'D']);
  assert.deepEqual({ ...s.pins }, { C: 1, A: 2 });
  // two apart: they close up as a block above the one before the first
  model.moveBy(s, order(), ['A', 'D'], -1);
  assert.deepEqual(order(), ['A', 'D', 'C', 'B']);
  assert.equal(model.moveBy(s, order(), ['X'], 1), false, 'not in the folder');
});

test('pins: another folder unpins (move, folder deleted), the same folder keeps it; stored, loaded, counted as made', () => {
  const s = model.emptyState();
  assert.equal(model.hasContent(s), false);
  const a = model.addFolder(s, 'A', null);
  const b = model.addFolder(s, 'B', a);
  for (const id of ['S1', 'S2', 'S3']) model.placeSession(s, id, b);
  model.placeAt(s, ['S1', 'S2', 'S3'], ['S3'], 'S1', false);
  model.placeAt(s, ['S3', 'S1', 'S2'], ['S1'], 'S2', true);
  assert.deepEqual({ ...s.pins }, { S3: 1, S1: 3 });
  model.placeSession(s, 'S3', b);
  assert.equal(s.pins.S3, 1, 'the same folder: kept');
  model.placeSession(s, 'S3', a);
  assert.equal(s.pins.S3, undefined, 'another folder: ordered by activity there');
  const top = model.addFolder(s, 'Top', null);
  model.placeSession(s, 'T', null);
  model.placeAt(s, ['T', 'U'], ['U'], 'T', false);
  assert.deepEqual([s.pins.U, s.pins.T], [1, undefined]);
  model.placeSession(s, 'U', top);
  assert.equal(s.pins.U, undefined, 'from the top level into a folder');
  model.deleteFolder(s, b);
  assert.equal(s.placement.S1, a);
  assert.deepEqual(s.pins, {}, 'the sessions of a deleted folder go one level up, unpinned');
  model.placeAt(s, ['S1', 'S2'], ['S2'], 'S1', false);
  assert.equal(model.hasContent(model.normalize({ v: 2, pins: { S2: 1 } })), true, 'a pin counts as made here');
  const loaded = model.normalize(JSON.parse(JSON.stringify({ ...s, pins: { ...s.pins, bad: 'x', inf: Infinity, nan: null } })));
  assert.deepEqual(loaded.pins, { S2: 1 }, 'numbers only');
  assert.deepEqual(model.normalize({ v: 2 }).pins, {}, 'a state from before 0.18');
  assert.equal(model.unpinFolder(loaded, a), 1);
  assert.deepEqual(loaded.pins, {});
});

test('labels: a new tree starts without any; new ones get the free colours in order; invalid ids ignored', () => {
  const s = model.emptyState();
  assert.deepEqual(s.labelDefs, [], 'no default labels');
  // the default labels of earlier versions, kept for trees that still have them
  assert.deepEqual(model.DEFAULT_LABELS.map((l) => l.name), ['To do', 'In progress', 'In review', 'Testing', 'Done']);
  assert.deepEqual(model.DEFAULT_LABELS.map((l) => l.color), [null, 'blue', 'pink', 'yellow', 'gray'], 'no orange / green — status colours');
  model.setLabel(s, 'S1', 'testing');
  assert.equal(s.labels.S1, undefined, 'no such label here');
  const blocked = model.addLabel(s, 'Blocked');
  assert.equal(blocked.color, 'red', 'first free colour suggested');
  assert.equal(model.addLabel(s, ' blocked ').id, blocked.id, 'same name → same label');
  assert.deepEqual(['Waiting', 'Design', 'Docs'].map((n) => model.addLabel(s, n).color), ['purple', 'blue', 'pink'], 'the next free ones, status hues last');
  assert.equal(model.addLabel(s, 'Later', null).color, null);
  model.setLabel(s, 'S2', blocked.id);
  assert.equal(s.labels.S2, blocked.id);
  model.setLabel(s, 'S2', 'nope');
  assert.equal(s.labels.S2, undefined);
});

test('tabs: the session a Claude tab shows, for the tree to select — the only one with its title, not a hidden one', () => {
  const sessions = [
    { id: 'a', title: 'Fix the login' },
    { id: 'b', title: 'Fix the login' },
    { id: 'c', title: 'Make the checkout work offline when the network drops' },
    { id: 'd', title: 'Old idea', hidden: true },
    { id: 'e', title: 'Docs' },
  ];
  assert.equal(model.tabShowsTitle('  Docs ', 'Docs'), true);
  assert.equal(model.sessionShownInTab('Docs', sessions), 'e');
  assert.equal(model.sessionShownInTab('Make the checkout work…', sessions), 'c', 'a title Claude Code shortened');
  assert.equal(model.sessionShownInTab('Fix the login', sessions), undefined, 'two sessions of that title: the tab may show either');
  assert.equal(model.sessionShownInTab('Old idea', sessions), undefined, 'a hidden session stays under "Hidden"');
  assert.equal(model.sessionShownInTab('Docs', [...sessions, { id: 'f', title: 'Docs', hidden: true }]), undefined, 'a hidden one of the same title: either');
  assert.equal(model.sessionShownInTab('Something else', sessions), undefined);
  assert.equal(model.sessionShownInTab('…', sessions), undefined);
});

test('labels: a state of an earlier version loses its default labels nobody used or changed — once', () => {
  const defaults = () => model.DEFAULT_LABELS.map((l) => ({ ...l }));
  // as 0.14 stored it: the five defaults, "In review" renamed, "Testing" recoloured, "Done" on a session
  const old = { v: 2, labels: { S1: 'done', S2: 'l1' }, labelDefs: [...defaults(), { id: 'l1', name: 'Blocked', color: 'red' }] };
  old.labelDefs[2].name = 'Code review';
  old.labelDefs[3].color = 'purple';
  assert.equal(model.prunesDefaultLabels(old), true);
  const s = model.normalize(JSON.parse(JSON.stringify(old)));
  assert.deepEqual(
    s.labelDefs.map((l) => [l.id, l.name, l.color]),
    [
      ['review', 'Code review', 'pink'],
      ['testing', 'Testing', 'purple'],
      ['done', 'Done', 'gray'],
      ['l1', 'Blocked', 'red'],
    ],
    'renamed, recoloured, used and own ones stay; "To do" and "In progress" go',
  );
  assert.deepEqual(s.labels, { S1: 'done', S2: 'l1' });
  assert.equal(s.defaultLabelsPruned, true);
  assert.equal(model.prunesDefaultLabels(JSON.parse(JSON.stringify(s))), false, 'marked: done');
  // once: "Done" kept because a session had it stays when that session's label goes
  model.setLabel(s, 'S1', null);
  const again = model.normalize(JSON.parse(JSON.stringify(s)));
  assert.ok(again.labelDefs.some((l) => l.id === 'done'), 'not removed on a later load');
  assert.deepEqual(model.normalize(JSON.parse(JSON.stringify(model.emptyState()))).labelDefs, [], 'a list left empty stays empty');
  // only untouched defaults: nothing the user made counts
  const fresh = model.normalize({ v: 2, labelDefs: defaults() });
  assert.deepEqual(fresh.labelDefs, []);
  assert.equal(model.hasContent(fresh), false, 'the defaults alone are nothing the user made');
  // 0.14 put the defaults back into an empty list (none stored, or all deleted): a session may have one
  assert.deepEqual(model.normalize({ v: 2, labels: { S1: 'todo' }, labelDefs: [] }).labelDefs.map((l) => l.id), ['todo']);
  assert.deepEqual(model.normalize({ v: 2, labels: { S1: 'progress' } }).labels, { S1: 'progress' });
  // written back by an earlier version (another window, a downgrade): the mark is lost with what it
  // did not know — pruned again; what it put back and nobody used goes, a label used by then stays
  const back = model.normalize({ v: 2, labels: { S3: 'todo' }, labelDefs: defaults() });
  assert.deepEqual(back.labelDefs.map((l) => l.id), ['todo']);
  // nothing stored, or not an object: nothing to prune
  assert.equal(model.prunesDefaultLabels(undefined), false);
  assert.equal(model.prunesDefaultLabels('x'), false);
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

test('normalize: "unread" and "hidden" — numbers kept, junk dropped, missing in states before 0.14', () => {
  const old = model.normalize({ v: 2, folders: { f1: { name: 'Work', parent: null } }, placement: { S1: 'f1' }, seen: { S1: 3 }, collapsed: { older: false } });
  assert.deepEqual([old.unread, old.hidden], [{}, {}], 'a state of 0.12 gets empty maps');
  assert.deepEqual(old.placement, { S1: 'f1' });
  const s = model.normalize({ unread: { S1: 10, S2: 'x', S3: null }, hidden: { S1: 20, S4: true, S5: 7 } });
  assert.deepEqual(s.unread, { S1: 10 });
  assert.deepEqual(s.hidden, { S1: 20, S5: 7 }, 'kept for sessions not read yet too (nothing is pruned)');
  assert.deepEqual(model.normalize({ unread: [1], hidden: 'x' }).hidden, {});
  const back = model.normalize(JSON.parse(JSON.stringify(s)));
  assert.deepEqual([back.unread, back.hidden], [s.unread, s.hidden], 'round trip');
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

test('writeSettings keeps a symlinked settings.json a link (dotfiles) and keeps the file mode', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-link-'));
  const real = path.join(dir, 'dotfiles', 'claude-settings.json');
  fs.mkdirSync(path.dirname(real));
  fs.writeFileSync(real, JSON.stringify(userSettings()), { mode: 0o600 });
  fs.chmodSync(real, 0o600);
  const file = path.join(dir, 'settings.json');
  fs.symlinkSync(real, file);
  const s = hooks.readSettings(file);
  hooks.addOurHooks(s);
  const backup = hooks.writeSettings(file, s)!;
  assert.ok(fs.lstatSync(file).isSymbolicLink(), 'still a link');
  assert.equal(hooks.hasOurHooks(hooks.readSettings(real)), true, 'the file it points to got the hooks');
  assert.equal(fs.statSync(real).mode & 0o777, 0o600, 'mode kept (it can hold tokens)');
  assert.deepEqual(JSON.parse(fs.readFileSync(backup, 'utf8')), userSettings());
  assert.deepEqual(fs.readdirSync(path.dirname(real)), ['claude-settings.json'], 'no temp file left next to the real file');
  // a write that fails changes nothing
  fs.chmodSync(path.dirname(real), 0o500);
  try {
    assert.throws(() => hooks.writeSettings(file, { other: true }));
  } finally {
    fs.chmodSync(path.dirname(real), 0o700);
  }
  assert.equal(hooks.hasOurHooks(hooks.readSettings(file)), true);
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
    if (process.platform !== 'win32') {
      // Windows (Git Bash) has no POSIX modes: the user's profile folder keeps the files private
      assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600, 'private to the user, like Claude Code transcripts');
      assert.equal(fs.statSync(path.dirname(stateFile)).mode & 0o777, 0o700);
    }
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

test('hooks of a newer version (another editor, a downgrade) are left alone; older ones are upgraded', () => {
  assert.equal(hooks.hookVersion(hooks.HOOK_COMMAND), hooks.HOOK_VERSION);
  assert.equal(hooks.hookVersion('d="$HOME/.claude/session-tree/state"; exit 0'), 1, 'commands from before versions were marked');
  const NEWER = `: session-tree-hook v${hooks.HOOK_VERSION + 1}; exit 0 # session-tree/state`;
  const s: any = userSettings();
  hooks.addOurHooks(s, NEWER);
  assert.equal(hooks.ourHooksOutdated(s), false);
  assert.equal(hooks.upgradeOurHooks(s), 0);
  assert.equal(s.hooks.Stop.at(-1).hooks[0].command, NEWER);
  assert.equal(hooks.oldestOurHookVersion(s), hooks.HOOK_VERSION + 1);
  // the newer version decides which events it has: one it dropped is not added back
  delete s.hooks.SubagentStop;
  assert.equal(hooks.hasOurHooks(s), true);
  assert.equal(hooks.ourHooksOutdated(s), false);
  assert.equal(hooks.upgradeOurHooks(s), 0);
  assert.equal(hooks.addOurHooks(s), 0, 'Install adds nothing either');
  assert.equal(s.hooks.SubagentStop, undefined);
  assert.equal(s.hooks.Stop.at(-1).hooks[0].command, NEWER);
});

test('a turn stopped on an API error: finished until seen, with what the error was', () => {
  // Claude Code writes its error message as the turn's last assistant line; no Stop follows
  const msg = (o: Record<string, unknown>) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-20T10:00:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'API Error' }] }, ...o });
  const prompt = JSON.stringify({ type: 'user', timestamp: '2026-12-20T09:59:00.000Z', message: { role: 'user', content: 'go on' } });
  const meta = JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: 'reminder' } });
  assert.equal(apiErrorOf([prompt, msg({ isApiErrorMessage: true, error: 'rate_limit', apiErrorStatus: 429 })]), 'rate_limit');
  assert.equal(apiErrorOf([prompt, msg({ isApiErrorMessage: true, error: 'server_error' }), meta]), 'server_error', 'a meta line after it does not count');
  assert.equal(apiErrorOf([prompt, msg({ isApiErrorMessage: true })]), '', 'no word for it');
  assert.equal(apiErrorOf([prompt, msg({ isApiErrorMessage: true, error: 'not a "word"' })]), '', 'only a plain word is kept');
  assert.equal(apiErrorOf([msg({ isApiErrorMessage: true, error: 'rate_limit' }), prompt]), undefined, 'a prompt after it: tried again');
  assert.equal(apiErrorOf([prompt, msg({})]), undefined, 'a reply');
  assert.equal(apiErrorOf([]), undefined);

  const run = { sessionId: SID, event: 'PostToolUse', at: 1_000_000 };
  const ctx = { now: 1_000_500, staleAfterMs: 600_000, apiErrorAt: 1_000_200 };
  assert.equal(effectiveStatus(run, ctx), 'done', 'no longer working');
  assert.equal(effectiveStatus(run, { ...ctx, seenAt: 1_000_300 }), 'idle', 'seen after it');
  assert.equal(effectiveStatus(run, { ...ctx, now: 1_000_000 + 700_000 }), 'done', 'not "no signal" later either');
  assert.equal(effectiveStatus(run, { ...ctx, apiErrorAt: 900_000 }), 'running', 'an older error: the work after it counts');
  assert.equal(effectiveStatus({ ...run, event: 'PermissionRequest' }, ctx), 'waiting', 'a question stays a question');

  assert.equal(apiErrorText('rate_limit'), 'Stopped: usage or rate limit');
  assert.equal(apiErrorText('overloaded'), 'Stopped: the API is overloaded or failing');
  assert.equal(apiErrorText('server_error'), 'Stopped: the API is overloaded or failing', 'an overload (529) comes as server_error');
  assert.equal(apiErrorText('authentication_failed'), 'Stopped: a problem with the account');
  assert.equal(apiErrorText(''), 'Stopped on an API error');
  const opts = { showActivity: true, showConversation: true, reduceMotion: false } as any;
  assert.deepEqual(secondLine({ status: 'done', apiError: 'rate_limit', resume: { lastReply: 'API Error: 429' } }, opts), { text: 'Stopped: usage or rate limit', icon: 'warning' });
  assert.equal(secondLine({ status: 'done', resume: { lastReply: 'All done' } }, opts).text, 'All done', 'a plain finish as before');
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

test('next session: a session marked as unread waits from the moment it was marked', () => {
  const order = attentionOrder([
    { id: 'done', status: 'done', lastActivity: 50, event: { at: 50 } },
    { id: 'marked-late', status: 'done', lastActivity: 5, event: { at: 5 }, markedUnread: 80 },
    { id: 'marked-early', status: 'done', lastActivity: 1, markedUnread: 20 },
    { id: 'wait', status: 'waiting', lastActivity: 90, event: { at: 90 } },
  ]);
  assert.deepEqual(order, ['wait', 'marked-early', 'done', 'marked-late'], 'not ahead of the ones finished since because of an old Stop');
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

test('sessions: their own colour is kept, checked, counts as content, and "No colour" removes it', () => {
  const s = model.emptyState();
  assert.deepEqual(s.colors, {});
  assert.equal(model.hasContent(s), false);
  model.setSessionColor(s, 'a', 'green');
  assert.equal(model.hasContent(s), true, 'a coloured session is something made here');
  model.setSessionColor(s, 'b', 'magenta' as any);
  assert.equal('b' in s.colors, false, 'unknown colour = no colour');
  const back = model.normalize(JSON.parse(JSON.stringify(s)));
  assert.deepEqual(back.colors, { a: 'green' });
  model.setSessionColor(s, 'a', null);
  assert.deepEqual(s.colors, {});
  assert.deepEqual(model.normalize({ colors: { x: 'blue', y: 'chartreuse', z: 3 } }).colors, { x: 'blue' }, 'only palette colours are read');
  assert.deepEqual(model.normalize({ folders: {} }).colors, {}, 'a state from before 0.20: none');
});

test('folders: colour and collapsed state are kept, checked and cleaned up', () => {
  const s = model.emptyState();
  const a = model.addFolder(s, 'A', null);
  const b = model.addFolder(s, 'B', a);
  assert.equal(model.isCollapsed(s, a), false, 'folders start open');
  assert.equal(model.isCollapsed(s, model.OLDER_KEY), true, '"Older" starts closed');
  assert.equal(model.isCollapsed(s, model.HIDDEN_KEY), true, '"Hidden" starts closed too');
  s.collapsed[model.HIDDEN_KEY] = false;
  assert.equal(model.isCollapsed(model.normalize(JSON.parse(JSON.stringify(s))), model.HIDDEN_KEY), false, 'opened "Hidden" is remembered');
  delete s.collapsed[model.HIDDEN_KEY];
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
  assert.deepEqual(model.normalize({ collapsed: { hidden: false, older: 'no' } }).collapsed, { hidden: false });
});

test('labels: rename, recolour, delete (also from sessions)', () => {
  const s = model.emptyState();
  s.labelDefs = model.DEFAULT_LABELS.map((l) => ({ ...l })); // a tree that kept the defaults of earlier versions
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
  assert.deepEqual(back.labelDefs.map((l) => l.id), ['todo', 'progress', 'testing', 'done'], 'and the others stay as they are');
  // all deleted: the list stays empty (before 0.16 the defaults came back on load)
  for (const l of [...s.labelDefs]) model.deleteLabel(s, l.id);
  assert.deepEqual(model.normalize(JSON.parse(JSON.stringify(s))).labelDefs, []);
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
    ].filter(([id]) => id !== 'todo' && id !== 'progress' && id !== 'review'),
    'converted to the defaults of their time, then (0.16) those nobody used are gone',
  );
  assert.deepEqual(s.labels, { S1: 'done', S2: 'l1', S3: 'testing' }, 'sessions keep their labels');
  assert.equal(s.v, 2);
  // a renamed "TODO" of 0.1–0.4 is no default any more: it stays
  assert.deepEqual(model.normalize({ ...v1, labelDefs: [{ id: 'todo', name: 'Backlog', color: 'gitDecoration.submoduleResourceForeground' }] }).labelDefs, [{ id: 'todo', name: 'Backlog', color: 'blue' }]);
  // once migrated, a v2 state is taken as it is
  s.labelDefs.push({ id: 'progress', name: 'In progress', color: 'blue' });
  assert.ok(model.normalize(JSON.parse(JSON.stringify(s))).labelDefs.some((l) => l.id === 'progress'), 'nothing removed again');
  assert.ok(!model.normalize(JSON.parse(JSON.stringify(s))).labelDefs.some((l) => l.id === 'review'), 'nothing added');
});

/** Payload of a sub-agent's event: agent_id stands before hook_event_name, as Claude Code sends it. */
function agentPayload(event: string, agentId: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ session_id: SID, cwd: '/Users/x/app', agent_id: agentId, agent_type: 'Explore', hook_event_name: event, ...extra });
}

for (const shell of ['sh', 'bash', 'zsh']) {
  const available = spawnSync('which', [shell]).status === 0;
  test(`hook command (${shell}): sub-agent events go to <sid>.agents/<agent>.json only`, { skip: !available }, () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'st-hook-'));
    const state = path.join(home, 'session-tree', 'state');
    const sessionFile = path.join(state, `${SID}.json`);
    const agentDir = path.join(state, `${SID}.agents`);
    const agentFile = path.join(agentDir, 'a1b2.json');
    const sessionEvent = () => parseHookPayload(fs.readFileSync(sessionFile, 'utf8'), 0)!.event;

    // the session waits for you (permission) while a sub-agent goes on working
    assert.equal(runHook(shell, payload('PermissionRequest', { tool_name: 'Bash' }), home).status, 0);
    assert.equal(runHook(shell, agentPayload('PreToolUse', 'a1b2', { tool_name: 'Bash', tool_input: { command: 'ls' } }), home).status, 0);
    assert.equal(parseHookPayload(fs.readFileSync(agentFile, 'utf8'), 0)!.event, 'PreToolUse');
    assert.equal(sessionEvent(), 'PermissionRequest', 'an agent event never hides the session waiting for you');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(agentFile).mode & 0o777, 0o600);
      assert.equal(fs.statSync(agentDir).mode & 0o777, 0o700);
    }

    // the end of a sub-agent does not touch the session's status
    assert.equal(runHook(shell, payload('Stop'), home).status, 0);
    const r = runHook(shell, agentPayload('SubagentStop', 'a1b2', { agent_transcript_path: '/x/agent-a1b2.jsonl' }), home);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.length, 0);
    assert.equal(parseHookPayload(fs.readFileSync(agentFile, 'utf8'), 0)!.event, 'SubagentStop');
    assert.equal(sessionEvent(), 'Stop');

    // text Claude writes cannot fake an agent: only an agent_id before "tool_input" counts —
    // in a string (escaped quotes), and as a real key of the tool's input or response
    const fakes = [
      payload('PreToolUse', { tool_name: 'Write', tool_input: { content: '"agent_id":"evil" "hook_event_name":"SubagentStop"' } }),
      payload('PreToolUse', { tool_name: 'mcp__x__y', tool_input: { agent_id: 'evil', hook_event_name: 'SubagentStop' } }),
      payload('PostToolUse', { tool_name: 'mcp__x__y', tool_input: {}, tool_response: { agent_id: 'evil2', hook_event_name: 'SubagentStop' } }),
    ];
    for (const fake of fakes) {
      assert.equal(runHook(shell, payload('Stop'), home).status, 0);
      assert.equal(runHook(shell, fake, home).status, 0);
      assert.deepEqual(fs.readdirSync(agentDir), ['a1b2.json']);
      assert.notEqual(sessionEvent(), 'Stop', 'the session still gets its event');
    }
    // unsafe agent ids are not used as file names
    runHook(shell, agentPayload('PreToolUse', '../x'), home);
    assert.deepEqual(fs.readdirSync(agentDir), ['a1b2.json']);
    assert.ok(!fs.readdirSync(state).some((n) => n.endsWith('.tmp')));
  });

  test(`hook command (${shell}): when an agent ends, agent files older than a day are removed`, { skip: !available }, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'st-hook-'));
    const state = path.join(home, 'session-tree', 'state');
    const other = path.join(state, 'other-session.agents');
    fs.mkdirSync(other, { recursive: true });
    const old = path.join(other, 'old.json');
    const fresh = path.join(other, 'fresh.json');
    const session = path.join(state, 'old-session.json');
    for (const f of [old, fresh, session]) fs.writeFileSync(f, '{}');
    const twoDaysAgo = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(old, twoDaysAgo, twoDaysAgo);
    fs.utimesSync(session, twoDaysAgo, twoDaysAgo);
    // that it runs in the background, never holding the hook up, is tested with a find that blocks
    assert.equal(runHook(shell, agentPayload('SubagentStop', 'a1b2'), home).status, 0);
    const until = Date.now() + 30_000; // a loaded or sleeping machine
    while (fs.existsSync(old) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    assert.ok(!fs.existsSync(old), 'an old agent file is removed');
    assert.ok(fs.existsSync(fresh));
    assert.ok(fs.existsSync(session), "sessions' own files are kept (the extension removes them after 30 days)");
  });
}

test('sub-agents: what a tool call shows (no paths, no command lines, no search terms)', () => {
  const ev = (tool: string, input: Record<string, unknown>) => JSON.stringify({ session_id: SID, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input });
  assert.equal(agents.describeAction(ev('Bash', { command: 'npm test -- --grep x', description: 'Run the tests' }), 'Bash'), 'Bash: Run the tests');
  assert.equal(agents.describeAction(ev('Bash', { command: 'curl -H "Authorization: Bearer abc" https://x' }), 'Bash'), 'Bash: curl');
  assert.equal(agents.describeAction(ev('Edit', { file_path: '/Users/x/app/src/tree.ts', old_string: 'a' }), 'Edit'), 'Edit tree.ts');
  assert.equal(agents.describeAction(ev('NotebookEdit', { notebook_path: '/Users/x/app/a.ipynb' }), 'NotebookEdit'), 'NotebookEdit a.ipynb');
  assert.equal(agents.describeAction(ev('WebFetch', { url: 'https://code.claude.com/docs/hooks?x=1' }), 'WebFetch'), 'WebFetch code.claude.com');
  assert.equal(agents.describeAction(ev('Grep', { pattern: 'sk-ant-api03-secret', path: '/Users/jan/x' }), 'Grep'), 'Grep', 'a search pattern can be the secret searched for');
  assert.equal(agents.describeAction(ev('Glob', { pattern: '/Users/jan.kowalski/Clients/**/*.pdf' }), 'Glob'), 'Glob *.pdf', 'only the last part of a pattern');
  assert.equal(agents.describeAction(ev('Glob', { pattern: 'C:\\Users\\jan\\Clients\\**\\*.pdf' }), 'Glob'), 'Glob *.pdf', 'Windows paths too');
  assert.equal(agents.describeAction(ev('WebSearch', { query: 'Jan Kowalski PESEL 85010112345' }), 'WebSearch'), 'WebSearch');
  assert.equal(agents.describeAction(ev('Agent', { description: 'Find callers', prompt: 'x' }), 'Agent'), 'Agent Find callers');
  assert.equal(agents.describeAction(ev('mcp__youtrack__get_issue', { id: 'X-1' }), 'mcp__youtrack__get_issue'), 'youtrack: get_issue');
  assert.equal(agents.describeAction(ev('Bash', { command: 'echo "description":"fake"' }), 'Bash'), 'Bash: echo', 'a quoted key inside the command is not a field');
  assert.equal(agents.describeAction('{}', undefined), undefined);
});

test('session row: what the session itself does or asks (the same short line as a sub-agent)', () => {
  const line = (event: string, extra: Record<string, unknown> = {}) => {
    const text = JSON.stringify({ session_id: SID, hook_event_name: event, ...extra });
    return agents.sessionActivity(text, parseHookPayload(text, 1)!);
  };
  assert.equal(line('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test -- --grep x', description: 'Run the tests' } }), 'Run the tests', 'a shell command by its description');
  assert.equal(line('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'API_KEY=x npm test' } }), 'Bash: npm', 'no description: the program, never the command line');
  assert.equal(line('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: '/Users/x/app/src/tree.ts' } }), 'Edit tree.ts', 'the tool that just ran, until the next one');
  assert.equal(line('PreToolUse', { tool_name: 'Grep', tool_input: { pattern: 'sk-ant-api03-secret' } }), 'Grep', 'no search terms');
  assert.equal(line('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'rm -rf /Users/jan/x', description: 'Remove the build' } }), 'Allow? Remove the build');
  assert.equal(line('PermissionRequest', { tool_name: 'Write', tool_input: { file_path: '/Users/jan/x/.env' } }), 'Allow? Write .env');
  const ask = { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which login does Jan Kowalski use?', header: 'Auth method', options: [{ label: '"header":"fake"' }] }] } };
  assert.equal(line('PreToolUse', ask), 'Question: Auth method', 'only the short header, never the question');
  assert.equal(line('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'x' }] } }), 'Question');
  assert.equal(line('PostToolUse', ask), undefined, 'answered: Claude goes on');
  assert.equal(line('PreToolUse', { tool_name: 'ExitPlanMode', tool_input: { plan: 'secret plan' } }), 'Plan to approve');
  // Claude Code asks for both through its permission flow too: the request that follows says the same
  assert.equal(line('PermissionRequest', ask), 'Question: Auth method', 'a question, not "Allow? AskUserQuestion"');
  assert.equal(line('PermissionRequest', { tool_name: 'ExitPlanMode', tool_input: { plan: 'secret plan' } }), 'Plan to approve');
  assert.equal(line('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use AskUserQuestion' }), 'Question');
  assert.equal(line('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use ExitPlanMode' }), 'Plan to approve');
  assert.equal(line('Notification', { notification_type: 'elicitation_dialog', message: 'x' }), 'Asks for input');
  // the notification alone (its request unseen: a reload, or both read at once) names the tool
  assert.equal(line('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }), 'Allow? Bash');
  assert.equal(line('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use mcp__youtrack__get_issue' }), 'Allow? youtrack: get_issue', 'older versions: the name itself');
  // current versions: the name as Claude Code shows it, also of more than one word
  assert.equal(line('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Get Issue' }), 'Allow? Get Issue');
  assert.equal(line('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Click' }), 'Allow? Click');
  assert.equal(line('Notification', { notification_type: 'permission_prompt', message: 'Something else' }), 'Allow?');
  // only a tool's name: a message that says more (a path, a command) is not shown
  assert.equal(line('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash: cat /Users/jan/.env' }), 'Allow?');
  assert.equal(line('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use "secret.txt"' }), 'Allow?');
  assert.equal(line('Notification', { notification_type: 'idle_prompt', message: 'Claude is waiting for your input' }), undefined);
  for (const e of ['UserPromptSubmit', 'Stop', 'SessionStart', 'SessionEnd']) assert.equal(line(e), undefined, e);
});

test('session row: the notification keeps the line of its own permission request only', () => {
  const notification = (tool: string | undefined, at: number) => {
    const text = JSON.stringify({ session_id: SID, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: tool ? `Claude needs your permission to use ${tool}` : 'Claude needs your permission' });
    return { ev: parseHookPayload(text, at)!, text };
  };
  const request = { event: 'PermissionRequest', tool: 'Write', at: 100_000 };
  const keeps = (prev: typeof request | undefined, n: { ev: ReturnType<typeof parseHookPayload>; text: string }) => agents.keepsRequestLine(prev, n.ev!, n.text);
  assert.equal(keeps(request, notification('Write', 103_000)), true, 'the same tool a moment later: the request\'s line (with its file name) stays');
  assert.equal(keeps(request, notification(undefined, 103_000)), true, 'a notification that names no tool');
  assert.equal(keeps(request, notification('Bash', 103_000)), false, 'another tool: a later request that was not read in time');
  assert.equal(keeps(request, notification('Write', 100_000 + agents.REQUEST_LINE_KEEP_MS + 1)), false, 'too long ago: not the request it is about');
  assert.equal(keeps({ ...request, event: 'PreToolUse' }, notification('Write', 103_000)), false, 'no request seen');
  assert.equal(keeps(undefined, notification('Write', 103_000)), false);
  const other = JSON.stringify({ session_id: SID, hook_event_name: 'PreToolUse', tool_name: 'Write' });
  assert.equal(agents.keepsRequestLine(request, parseHookPayload(other, 103_000)!, other), false, 'only a notification keeps it');
  assert.equal(agents.permissionPromptTool(notification('mcp__issues__get_issue', 1).text), 'mcp__issues__get_issue');
  assert.equal(agents.permissionPromptTool(notification('Get Issue', 1).text), 'Get Issue', 'a name of more than one word');
  assert.equal(agents.permissionPromptTool(notification(undefined, 1).text), undefined);

  // Current Claude Code names an MCP tool there as it shows it: "Click", not mcp__chrome-devtools__click
  const click = { event: 'PermissionRequest', tool: 'mcp__chrome-devtools__click', at: 100_000 };
  assert.equal(keeps(click, notification('Click', 106_000)), true, 'the request\'s line keeps its server: "Allow? chrome-devtools: click"');
  assert.equal(keeps(click, notification('mcp__chrome-devtools__click', 106_000)), true, 'older versions: the name itself');
  assert.equal(keeps(click, notification('Bash', 106_000)), false);
  assert.equal(keeps({ ...click, tool: 'mcp__issues__get_issue' }, notification('Get Issue', 106_000)), true, 'more than one word');
  assert.equal(keeps(request, notification('Get Issue', 106_000)), false, 'another tool of more than one word');
  assert.equal(keeps({ ...click, tool: 'mcp__docs__resolve-library-id' }, notification('Resolve-Library-Id', 106_000)), true);
  assert.equal(keeps({ ...click, tool: 'mcp__remote-devices__device_bash' }, notification('Run a command on your computer', 106_000)), true, 'a wording of its own');
  const noTool = notification('Click', 106_000);
  assert.equal(agents.keepsRequestLine({ ...click, tool: undefined }, noTool.ev, noTool.text), false, 'a request without a tool');
  for (const [name, shown] of [
    ['mcp__chrome-devtools__click', 'Click'],
    ['mcp__issues__get_issue', 'Get Issue'],
    ['mcp__fetch__fetch', 'Fetch'],
    ['mcp__docs__resolve-library-id', 'Resolve-Library-Id'],
    ['Bash', 'Bash'],
    ['AskUserQuestion', 'AskUserQuestion'],
    ['ExitPlanMode', 'ExitPlanMode'],
    ['NotebookEdit', 'NotebookEdit'],
    ['REPL', 'REPL'],
  ]) {
    assert.deepEqual(agents.promptToolNames(name).slice(0, 2), [name, shown], name);
  }
  assert.ok(agents.promptToolNames('REPL').includes('Code'), 'REPL is "Code" in some modes');
});

test('sub-agents: status from events, meta, the transcript end and the turn of the session', () => {
  const now = 10_000_000;
  const base = { now, staleAfterMs: 15 * 60_000, metaAt: now - 60_000, writtenAt: now - 5_000, waited: true };
  const ev = (event: string, at: number, toolName?: string) => ({ sessionId: SID, event, at, toolName });
  assert.equal(agents.agentStatus({ ...base, event: ev('PreToolUse', now - 1000, 'Bash') }).status, 'running');
  assert.equal(agents.agentStatus({ ...base, event: ev('PermissionRequest', now - 1000) }).status, 'waiting');
  assert.deepEqual(agents.agentStatus({ ...base, writtenAt: now - 2000, event: ev('SubagentStop', now - 2000) }), { status: 'done', doneAt: now - 2000, lastAt: now - 2000 });
  assert.equal(agents.agentStatus({ ...base, metaAt: now - 5000, finished: true }).status, 'done', 'meta says finished (written at the end)');
  assert.deepEqual(agents.agentStatus({ ...base, end: 'ended' }), { status: 'done', doneAt: now - 5000, lastAt: now - 5000 }, 'the transcript ends with the result');
  // resumed after it finished (SendMessage, a task notification): the transcript goes on after the stop mark
  const resumed = { ...base, writtenAt: now - 1000, end: 'open' as const };
  assert.equal(agents.agentStatus({ ...resumed, event: ev('SubagentStop', now - 20 * 60_000) }).status, 'running');
  assert.equal(agents.agentStatus({ ...resumed, finished: true, metaAt: now - 20 * 60_000 }).status, 'running');
  // a probable end (refusal, hand-back without the end-of-turn mark) counts only after a quiet while
  assert.equal(agents.agentStatus({ ...base, end: 'soft', writtenAt: now - 10_000 }).status, 'running');
  assert.equal(agents.agentStatus({ ...base, end: 'soft', writtenAt: now - agents.SOFT_END_MS - 1000 }).status, 'done');
  // silent for long: "no signal", with or without hook events (a long tool call, or killed without a mark)
  const quiet = { ...base, event: ev('PostToolUse', now - 20 * 60_000), writtenAt: now - 20 * 60_000 };
  assert.equal(agents.agentStatus(quiet).status, 'stale');
  assert.equal(agents.agentStatus({ ...base, writtenAt: now - 20 * 60_000 }).status, 'stale');
  // thinking without writing: still working (it used to look finished after 90 s)
  assert.equal(agents.agentStatus({ ...base, writtenAt: now - 5 * 60_000 }).status, 'running');
  // the turn that waited for it is over: Stop / new prompt / Esc after its last sign of life
  const fg = { ...base, event: ev('PostToolUse', now - 60_000), writtenAt: now - 60_000 };
  assert.equal(agents.agentStatus({ ...fg, parentEvent: ev('Stop', now - 10_000) }).status, 'done');
  assert.equal(agents.agentStatus({ ...fg, parentEvent: ev('UserPromptSubmit', now - 10_000) }).status, 'done');
  assert.equal(agents.agentStatus({ ...fg, parentInterruptedAt: now - 10_000 }).status, 'done');
  assert.equal(agents.agentStatus({ ...fg, parentEvent: ev('PostToolUse', now - 10_000) }).status, 'running');
  // …an agent the turn does not wait for (background, workflow) goes on
  assert.equal(agents.agentStatus({ ...fg, waited: false, parentEvent: ev('Stop', now - 10_000) }).status, 'running');
  assert.equal(agents.agentStatus({ ...fg, waited: false, parentInterruptedAt: now - 10_000 }).status, 'running');
  // …but no agent outlives its session, also when it wrote a last line while it was being stopped
  assert.equal(agents.agentStatus({ ...fg, waited: false, parentEvent: ev('SessionEnd', now - 10_000) }).status, 'done');
  assert.equal(agents.agentStatus({ ...fg, waited: false, parentEvent: ev('SessionEnd', now - 61_000) }).status, 'done');
  assert.equal(agents.agentStatus({ ...fg, waited: false, parentEvent: ev('SessionEnd', now - 70_000) }).status, 'running', 'started after the session ended (resumed)');
  // …also after the session was resumed and wrote newer events: the agent died with the old process
  const resumedSession = { ...fg, waited: false, parentEvent: ev('Stop', now - 5_000), parentEndedAt: now - 40_000 };
  assert.deepEqual(agents.agentStatus(resumedSession), { status: 'done', doneAt: now - 40_000, lastAt: now - 60_000 });
  assert.equal(agents.agentStatus({ ...resumedSession, writtenAt: now - 20_000 }).status, 'running', 'it wrote after the end: it goes on');
});

test('sub-agents: the session shows what its agents do — waiting wins, then working', () => {
  const a = (status: agents.AgentStatus) => ({ status });
  assert.equal(foldAgents('done', [a('running'), a('done')]), 'running', 'a background agent works after the turn ended');
  assert.equal(foldAgents('running', [a('waiting')]), 'waiting', 'a sub-agent asks for permission');
  assert.equal(foldAgents('waiting', [a('running')]), 'waiting');
  assert.equal(foldAgents('idle', [a('stale'), a('done')]), 'idle', 'no signal / finished agents change nothing');
  assert.equal(foldAgents('stale', [a('running')]), 'running');
  assert.equal(foldAgents('done', []), 'done');
});

test('sub-agents: the end of a transcript (result handed back, final answer, error, stop) vs. work going on', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-end-'));
  const write = (name: string, lines: unknown[], trailing = '') => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n' + trailing);
    return f;
  };
  const end = (name: string, lines: unknown[], trailing = '') => agents.transcriptEnd(write(name, lines, trailing));
  const asst = (content: unknown[], stop_reason: string | null = null, extra: Record<string, unknown> = {}) => ({ type: 'assistant', ...extra, message: { role: 'assistant', content, stop_reason } });
  const tool = (name: string) => ({ type: 'tool_use', id: 't', name, input: {} });
  const text = (t: string) => ({ type: 'text', text: t });
  const result = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } };
  const accepted = { ...result, toolEndsTurn: true };
  const failed = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'schema', is_error: true }] } };
  const prompt = (t: string) => ({ type: 'user', isMeta: true, message: { role: 'user', content: [text(t)] } });
  const big = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'x'.repeat(300_000) }] } };

  // ended
  assert.equal(end('wf.jsonl', [asst([tool('Read')]), result, asst([tool('StructuredOutput')]), accepted]), 'ended');
  assert.equal(end('hb.jsonl', [asst([text('done'), tool('SubagentHandback')]), accepted]), 'ended');
  assert.equal(end('txt.jsonl', [asst([tool('Bash')]), result, asst([text('All good')], 'end_turn')]), 'ended');
  assert.equal(end('apierr.jsonl', [asst([tool('Bash')]), result, asst([text('API Error: rate limit')], 'stop_sequence', { isApiErrorMessage: true })]), 'ended', 'an API error ends it (no SubagentStop)');
  assert.equal(end('esc.jsonl', [asst([tool('Bash')]), { type: 'user', message: { role: 'user', content: [text('[Request interrupted by user for tool use]')] } }]), 'ended', 'stopped by the user (no SubagentStop)');
  assert.equal(end('esc2.jsonl', [asst([text('Let me')], null), { type: 'user', message: { role: 'user', content: '[Request interrupted by user]' } }]), 'ended');
  // probably ended
  assert.equal(end('refusal.jsonl', [asst([text('I cannot')], 'refusal')]), 'soft', 'a refusal is retried now and then');
  assert.equal(end('old.jsonl', [asst([tool('StructuredOutput')]), result]), 'soft', 'a hand-back without the end-of-turn mark');
  // goes on
  assert.equal(end('schema.jsonl', [asst([tool('StructuredOutput')]), failed]), 'open', 'the output failed the schema: it tries again');
  assert.equal(end('pending.jsonl', [asst([tool('StructuredOutput')])]), 'open', 'the hand-back has no result yet');
  assert.equal(end('run.jsonl', [asst([tool('StructuredOutput')]), accepted, prompt('one more thing'), asst([tool('Bash')]), result]), 'open', 'resumed after the result');
  assert.equal(end('resume.jsonl', [asst([text('All good')], 'end_turn'), prompt('a follow-up')]), 'prompt', 'a new prompt after the final answer');
  assert.equal(end('textresult.jsonl', [asst([text('Checking')], 'end_turn'), result]), 'open', 'a tool result after a text line: goes on');
  assert.equal(end('apierrtool.jsonl', [asst([tool('Bash')], 'tool_use', { isApiErrorMessage: true })]), 'open', 'an error line that still calls a tool is no end');
  // only a line that IS the stop mark ends it — a prompt or a compact summary may quote the mark
  const user = (content: unknown, extra: Record<string, unknown> = {}) => ({ type: 'user', ...extra, message: { role: 'user', content } });
  assert.equal(end('quote1.jsonl', [user('Review how "[Request interrupted by user" lines end an agent')]), 'prompt');
  assert.equal(end('quote2.jsonl', [asst([text('ok')], 'end_turn'), user([text('Check the rule for [Request interrupted by user]')])]), 'prompt');
  assert.equal(end('quote3.jsonl', [user('Summary: … [Request interrupted by user] …', { isCompactSummary: true })]), 'open');
  assert.equal(end('esc3.jsonl', [asst([tool('Bash')]), user([text('  [Request interrupted by user for tool use]')])]), 'ended');
  assert.equal(end('think.jsonl', [asst([{ type: 'thinking', thinking: 'hmm' }], 'end_turn')]), 'open', 'thinking only: the message goes on');
  assert.equal(end('stream.jsonl', [asst([text('Let me')], null)]), 'open', 'text still being streamed');
  assert.equal(end('partial.jsonl', [asst([tool('Bash')]), result], '{"type":"assistant","message":{"con'), 'open', 'half-written last line');
  assert.equal(end('bigtail.jsonl', [asst([tool('Grep')]), big]), 'open', 'a long tool result after a tool call: goes on');
  const att = { type: 'attachment', attachment: 'y'.repeat(200_000) };
  assert.equal(end('attach.jsonl', [asst([tool('StructuredOutput')]), accepted, att, att]), 'ended', 'big attachments after the result: read further back');
  assert.equal(agents.transcriptEnd(path.join(dir, 'missing.jsonl')), 'open');
  assert.equal(agents.transcriptEnded(write('ok.jsonl', [asst([text('ok')], 'end_turn')])), true);
});

test('sub-agents: the program of a shell command — no NAME=value, no arguments, no path', () => {
  assert.equal(agents.program('API_KEY=sk-live-123 FOO=1 npm test'), 'npm');
  assert.equal(agents.program('env TOKEN=abc /usr/local/bin/php -r "echo 1;"'), 'php');
  assert.equal(agents.program('./scripts/deploy.sh --prod'), 'deploy.sh');
  assert.equal(agents.program('PGPASSWORD="correct horse battery staple" psql -h db'), 'psql', 'a quoted value with spaces');
  assert.equal(agents.program("A=$'x y' B=(1 2) C=a\\ b make"), 'make');
  assert.equal(agents.program('PATH+=:/Users/jan/Klinika make'), 'make');
  // a substitution in an assignment: its inner quotes are not followed, so nothing is shown
  assert.equal(agents.program('D=`x y` make'), undefined);
  assert.equal(agents.program("E=$(cat 'k k') make"), undefined);
  assert.equal(agents.program('KEY="$(op read "op://My Vault/Prod API/key")" cmd'), undefined, 'nested quotes in $(…)');
  assert.equal(agents.program('PGPASSWORD=${PGPASSWORD:-correct horse} psql'), undefined, 'a default with spaces in ${…}');
  // wrapper options: only the ones known to take no argument are skipped
  assert.equal(agents.program('env -C /Users/jan/Klinika node a.js'), undefined);
  assert.equal(agents.program('exec -a name node'), undefined);
  assert.equal(agents.program('time -o /Users/jan/out.txt make'), undefined);
  assert.equal(agents.program('env --chdir=/Users/jan/Klinika node a.js'), 'node');
  assert.equal(agents.program('nohup time -p make'), 'make');
  assert.equal(agents.program('env -i X=1 node app.js'), 'node');
  assert.equal(agents.program('"/Users/jan/Projects/Klinika Nowak/deploy.sh" --prod'), undefined, 'a quoted program path may hold a folder name');
  assert.equal(agents.program('$(which node) x'), undefined);
  assert.equal(agents.program('X="not closed npm test'), undefined, 'not closed: nothing rather than a piece');
  assert.equal(agents.program('cd /x && npm test'), 'cd');
  assert.equal(agents.program('   '), undefined);
  const ev = JSON.stringify({ session_id: SID, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'PASSWORD="hunter two" mysql -u root' } });
  assert.equal(agents.describeAction(ev, 'Bash'), 'Bash: mysql');
  const quoted = JSON.stringify({ session_id: SID, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: '"/Users/jan/Klinika Nowak/x.sh"' } });
  assert.equal(agents.describeAction(quoted, 'Bash'), 'Bash');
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
  fs.writeFileSync(path.join(dir, 'agent-a3.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Nested', requestShape: 'foreground', spawnDepth: 2 }));
  fs.writeFileSync(path.join(wf, 'agent-w1.meta.json'), JSON.stringify({ agentType: 'workflow-subagent', description: 'review:bugs', workflowPhase: 'Review', requestShape: 'foreground', inWorkflowRun: true }));
  fs.writeFileSync(path.join(wf, 'agent-w1.jsonl'), '{}\n');
  const now = Date.now();
  const events = new Map([
    ['a1', { sessionId: SID, event: 'PreToolUse', at: now - 1000, toolName: 'Bash', action: 'Bash: Run tests' }],
    ['ghost', { sessionId: SID, event: 'PreToolUse', at: now - 1000 }],
  ]);
  const parentStop = { sessionId: SID, event: 'Stop', at: now + 5000 };
  const index = agents.newMetaIndex();
  const ends: agents.EndCache = new Map();
  const collect = (at = now + 10_000) => agents.collectAgents({ dir, sessionId: SID, events, now: at, staleAfterMs: 15 * 60_000, parentEvent: parentStop, index, ends });
  const got = collect();
  const by = new Map(got.map((x) => [x.id, x]));
  assert.deepEqual([...by.keys()].sort(), ['a1', 'a2', 'a3', 'w1']);
  assert.equal(by.get('a1')!.status, 'running');
  assert.equal(by.get('a1')!.action, 'Bash: Run tests');
  assert.equal(by.get('a1')!.background, true);
  assert.equal(by.get('a2')!.status, 'done');
  assert.equal(by.get('a3')!.background, true, 'an agent of an agent: not waited for by the session');
  assert.equal(by.get('w1')!.phase, 'Review');
  assert.equal(by.get('w1')!.status, 'running', 'a workflow agent goes on after the turn that started the workflow ended');
  assert.equal(by.get('w1')!.background, true);
  assert.ok(index.missing.has('ghost'), 'an id without a meta file is remembered…');
  const scanned = index.fullScanAt;
  collect(now + 10 * 60_000);
  assert.equal(index.fullScanAt, scanned, '…and does not make every minute a full search');
  // the same agent ends when its transcript hands the result back (the end cache notices the change)
  fs.writeFileSync(
    path.join(wf, 'agent-w1.jsonl'),
    [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'StructuredOutput', input: {} }] } },
      { type: 'user', toolEndsTurn: true, message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
  );
  assert.equal(collect().find((x) => x.id === 'w1')!.status, 'done');
});

test('sub-agents without hooks: listed while they work (not only 10 min after start), ended by their transcript', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'st-nohook-')), 'subagents');
  const wf = path.join(dir, 'workflows', 'wf_1');
  fs.mkdirSync(wf, { recursive: true });
  const meta = path.join(wf, 'agent-w1.meta.json');
  const transcript = path.join(wf, 'agent-w1.jsonl');
  fs.writeFileSync(meta, JSON.stringify({ agentType: 'workflow-subagent', description: 'long one', inWorkflowRun: true }));
  fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } }) + '\n');
  const start = Date.now();
  const touch = (f: string, at: number) => fs.utimesSync(f, new Date(at), new Date(at));
  touch(meta, start);
  touch(transcript, start);
  touch(wf, start);
  const index = agents.newMetaIndex();
  const ends: agents.EndCache = new Map();
  const collect = (at: number) => agents.collectAgents({ dir, sessionId: SID, events: new Map(), now: at, staleAfterMs: 15 * 60_000, index, ends });
  assert.equal(collect(start + 60_000)[0]?.status, 'running');
  // 25 min later: the meta and the run folder are old, the transcript is written all the time
  touch(transcript, start + 25 * 60_000);
  const later = collect(start + 25 * 60_000 + 1000);
  assert.equal(later.length, 1, 'still listed');
  assert.equal(later[0].status, 'running');
  // it ends with an API error (no SubagentStop, no meta "finished")
  fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant', isApiErrorMessage: true, message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error' }], stop_reason: 'stop_sequence' } }) + '\n');
  touch(transcript, start + 26 * 60_000);
  const done = collect(start + 26 * 60_000 + 1000);
  assert.equal(done[0]?.status, 'done');
  assert.equal(agents.visibleAgents(done, start + 26 * 60_000 + 1000).length, 1, 'shown as finished for a moment');
  // the start time stays the start, also after Claude Code replaces the meta file
  const started = done[0].startedAt;
  fs.writeFileSync(meta + '.tmp', JSON.stringify({ agentType: 'workflow-subagent', description: 'long one', inWorkflowRun: true }));
  fs.renameSync(meta + '.tmp', meta);
  assert.equal(collect(start + 26 * 60_000 + 2000)[0]?.startedAt, started);
  // a fresh window (new index) finds an agent that started long ago and still works
  fs.appendFileSync(transcript, JSON.stringify({ type: 'user', isMeta: true, message: { content: [{ type: 'text', text: 'go on' }] } }) + '\n');
  touch(transcript, start + 40 * 60_000);
  touch(meta, start);
  touch(wf, start);
  const fresh = agents.collectAgents({ dir, sessionId: SID, events: new Map(), now: start + 40 * 60_000 + 1000, staleAfterMs: 15 * 60_000, index: agents.newMetaIndex(), ends });
  assert.equal(fresh[0]?.status, 'running');
});

test('sub-agents: a finished agent that is resumed shows as working again', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'st-resume-')), 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  fs.writeFileSync(path.join(dir, 'agent-b1.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'bg', requestShape: 'background' }));
  const transcript = path.join(dir, 'agent-b1.jsonl');
  const final = { type: 'assistant', message: { content: [{ type: 'text', text: 'Done' }], stop_reason: 'end_turn' } };
  fs.writeFileSync(transcript, JSON.stringify(final) + '\n');
  fs.utimesSync(transcript, new Date(now - 20 * 60_000), new Date(now - 20 * 60_000));
  const stop = { sessionId: SID, event: 'SubagentStop', at: now - 20 * 60_000 };
  const index = agents.newMetaIndex();
  const collect = () => agents.collectAgents({ dir, sessionId: SID, events: new Map([['b1', stop]]), now, staleAfterMs: 15 * 60_000, index, ends: new Map() });
  assert.deepEqual(collect(), [], 'finished long ago: out of view');
  fs.appendFileSync(transcript, JSON.stringify({ type: 'user', isMeta: true, message: { content: [{ type: 'text', text: 'one more thing' }] } }) + '\n');
  const again = collect();
  assert.equal(again[0]?.status, 'running', 'the follow-up is being answered');
});

// ---------- 0.6.3: what the review of 0.6.2 found ----------

test('sub-agents: a stop mark is final unless the agent was resumed after it (grace, new prompt)', () => {
  const now = 10_000_000;
  const stopAt = now - 60_000;
  const base = { now, staleAfterMs: 15 * 60_000, metaAt: now - 120_000, waited: false, event: { sessionId: SID, event: 'SubagentStop', at: stopAt } };
  // the transcript gets its last line a moment after the stop: still finished
  assert.equal(agents.agentStatus({ ...base, writtenAt: stopAt + agents.RESUME_GRACE_MS - 500, end: 'open' }).status, 'done');
  // written well after the stop: it goes on
  assert.equal(agents.agentStatus({ ...base, writtenAt: stopAt + agents.RESUME_GRACE_MS + 3000, end: 'open' }).status, 'running');
  // a new prompt right after the stop (within the grace): resumed at once
  assert.equal(agents.agentStatus({ ...base, writtenAt: stopAt + 800, end: 'prompt' }).status, 'running');
  // …also a prompt written just before the stop: Claude Code writes its nudge, runs the stop hook, and the model goes on
  assert.equal(agents.agentStatus({ ...base, writtenAt: stopAt - 200, end: 'prompt' }).status, 'running');
  // the same for the meta file's "finished"
  const fin = { ...base, event: undefined, finished: true, metaAt: stopAt };
  assert.equal(agents.agentStatus({ ...fin, writtenAt: stopAt + 1000, end: 'ended' }).status, 'done');
  assert.equal(agents.agentStatus({ ...fin, writtenAt: stopAt + 1000, end: 'prompt' }).status, 'running');
  // a probable end needs a long quiet while (a refusal is sometimes retried after ~2.5 min)
  assert.equal(agents.agentStatus({ ...base, event: undefined, end: 'soft', writtenAt: now - 4 * 60_000 }).status, 'running');
  // silent without hook events: no signal (it may write again)
  assert.equal(agents.agentStatus({ ...base, event: undefined, writtenAt: now - 20 * 60_000 }).status, 'stale');
});

test('sub-agents: a resumed agent is not waited for by the turn that resumed it', () => {
  assert.equal(agents.wasResumed(1_000_000 + 60_000, 1_000_000, false), true, 'meta written anew a minute after the transcript began');
  assert.equal(agents.wasResumed(1_000_000 + 2000, 1_000_000, false), false, 'meta and transcript of one start');
  assert.equal(agents.wasResumed(1_000_000 + 60_000, 1_000_000, true), false, 'rewritten because it finished');
  assert.equal(agents.wasResumed(1_000_000 + 60_000, 0, false), false, 'no birth times: unknown');
  // a resumed foreground agent is not ended by the parent's Stop
  const now = 10_000_000;
  const fg = { now, staleAfterMs: 15 * 60_000, metaAt: now - 60_000, writtenAt: now - 30_000, event: { sessionId: SID, event: 'PostToolUse', at: now - 30_000 }, parentEvent: { sessionId: SID, event: 'Stop', at: now - 10_000 } };
  assert.equal(agents.agentStatus({ ...fg, waited: true }).status, 'done');
  assert.equal(agents.agentStatus({ ...fg, waited: false }).status, 'running');
});

test('sub-agents: one waiting for you stays listed however long it waits', () => {
  const now = 100_000_000;
  const a = (id: string, status: agents.AgentStatus, lastAt: number): agents.AgentView => ({ id, sessionId: SID, description: id, type: 'Explore', background: false, status, startedAt: 1, lastAt });
  const ids = agents.visibleAgents([a('asks', 'waiting', now - 2 * agents.AGENT_DROP_MS), a('gone', 'stale', now - 2 * agents.AGENT_DROP_MS)], now).map((x) => x.id);
  assert.deepEqual(ids, ['asks']);
});

test('sub-agents: the session tooltip counts the agents by state', () => {
  const a = (status: agents.AgentStatus) => ({ status });
  assert.equal(agents.agentCounts([a('running'), a('running'), a('waiting'), a('stale'), a('done')]), '2 working, 1 waiting for you, 1 no signal, 1 finished');
  assert.equal(agents.agentCounts([a('stale')]), '1 no signal');
});

test("the session's own file: an agent's end is not the session's", () => {
  const ev = (event: string, at: number) => ({ sessionId: SID, event, at });
  assert.equal(isSessionEvent(ev('SubagentStop', 1000)), false, 'hooks before 0.6.0 wrote it there');
  assert.equal(isSessionEvent(ev('Stop', 1000)), true);
  assert.equal(isSessionEvent(ev('PreCompact', 1000)), false, 'hooks up to 0.8 wrote it: a compaction in the background, nothing follows it');
  assert.equal(statusFromEvent(ev('PreCompact', 1000)), 'idle');
  assert.equal(isSessionEvent(ev('Notification', 1000)), true, 'the hook keeps the Notification about an agent question out of this file');
  // hooks before 0.6.3 (still run by an older window, editor or profile) wrote agents' events here too
  const old = parseHookPayload(JSON.stringify({ session_id: SID, hook_event_name: 'PostToolUse', agent_id: 'a1b2', agent_type: 'Explore', tool_name: 'Bash', tool_input: { command: 'ls' } }), 1000)!;
  assert.equal(old.agentId, 'a1b2');
  assert.equal(isSessionEvent(old), false, "an agent's event is not the session's");
  const own = parseHookPayload(JSON.stringify({ session_id: SID, hook_event_name: 'PreToolUse', tool_name: 'mcp__x__y', tool_input: { agent_id: 'z9' } }), 1000)!;
  assert.equal(own.agentId, undefined, "an agent_id in the tool's input is not the event's");
  assert.equal(isSessionEvent(own), true);
});

test('sub-agents: the end cache notices a rewrite with the same mtime; a stop is looked past only when written after it', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'st-cache-')), 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const meta = path.join(dir, 'agent-c1.meta.json');
  const transcript = path.join(dir, 'agent-c1.jsonl');
  fs.writeFileSync(meta, JSON.stringify({ agentType: 'Explore', description: 'c', requestShape: 'background' }));
  const line = (o: unknown) => JSON.stringify(o) + '\n';
  const at = Date.now() - 60_000;
  const touch = (f: string, t: number) => fs.utimesSync(f, new Date(t), new Date(t));
  fs.writeFileSync(transcript, line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } }));
  touch(transcript, at);
  touch(meta, at);
  const index = agents.newMetaIndex();
  const ends: agents.EndCache = new Map();
  const events = new Map<string, any>([['c1', { sessionId: SID, event: 'PostToolUse', at }]]);
  const collect = (now = at + 5000) => agents.collectAgents({ dir, sessionId: SID, events, now, staleAfterMs: 15 * 60_000, index, ends });
  assert.equal(collect()[0].status, 'running');
  fs.appendFileSync(transcript, line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done' }], stop_reason: 'end_turn' } }));
  touch(transcript, at); // same mtime, bigger file
  assert.equal(collect()[0].status, 'done', 'read again: the size changed');
  // stopped, then a new prompt within a second (resumed right away)
  events.set('c1', { sessionId: SID, event: 'SubagentStop', at: at + 1000 });
  fs.appendFileSync(transcript, line({ type: 'user', isMeta: true, origin: { kind: 'coordinator' }, message: { content: 'one more thing' } }));
  touch(transcript, at + 1500);
  assert.equal(collect(at + 3000)[0].status, 'running');
});

test('sub-agents without hooks: one that went quiet for long shows no signal and comes back when it writes again', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'st-quiet-')), 'subagents');
  const wf = path.join(dir, 'workflows', 'wf_1');
  fs.mkdirSync(wf, { recursive: true });
  const meta = path.join(wf, 'agent-q1.meta.json');
  const transcript = path.join(wf, 'agent-q1.jsonl');
  fs.writeFileSync(meta, JSON.stringify({ agentType: 'workflow-subagent', description: 'quiet', inWorkflowRun: true }));
  fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } }) + '\n');
  const start = Date.now() - 3600_000;
  const touch = (f: string, t: number) => fs.utimesSync(f, new Date(t), new Date(t));
  for (const f of [meta, transcript, wf]) touch(f, start);
  const index = agents.newMetaIndex();
  const ends: agents.EndCache = new Map();
  const collect = (now: number) => agents.collectAgents({ dir, sessionId: SID, events: new Map(), now, staleAfterMs: 15 * 60_000, index, ends });
  assert.equal(collect(start + 60_000)[0]?.status, 'running');
  // a 20-minute tool call: no signal, still listed and watched
  const quiet = collect(start + 20 * 60_000);
  assert.equal(quiet[0]?.status, 'stale');
  assert.equal(agents.visibleAgents(quiet, start + 20 * 60_000).length, 1, 'shown as no signal');
  assert.ok(index.live.has('q1'));
  // the call returns: working again (no meta or folder change)
  touch(transcript, start + 25 * 60_000);
  assert.equal(collect(start + 25 * 60_000 + 1000)[0]?.status, 'running');
  // silent for over an hour: no longer watched
  collect(start + 25 * 60_000 + agents.AGENT_DROP_MS + 1000);
  assert.ok(!index.live.has('q1'));
});

test('sub-agents: the start time is when the transcript began, also when first seen after the agent ended', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'st-start-')), 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, 'agent-s1.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' } }) + '\n');
  const born = fs.statSync(transcript).birthtimeMs;
  if (!(born > 0)) return; // no birth times on this file system
  await new Promise((r) => setTimeout(r, 1200));
  fs.writeFileSync(path.join(dir, 'agent-s1.meta.json'), JSON.stringify({ agentType: 'Explore', description: 's', finished: true }));
  const got = agents.collectAgents({ dir, sessionId: SID, events: new Map(), now: Date.now(), staleAfterMs: 15 * 60_000, index: agents.newMetaIndex(), ends: new Map() });
  assert.ok(Math.abs(got[0].startedAt - born) < 50, 'not the time the meta was written at the end');
});

test('hook command: its text and events are tied to its version (a change needs a new HOOK_VERSION)', () => {
  const known: Record<number, string> = { 2: '224a2c695dc67f9f8de28c234282454ee00b93b7e24844bf09c8a89f3996f08a', 3: 'bcccac801f549d277da0ec1381c2f5f26676c476bef128740c5340596039677e' };
  const hash = require('node:crypto').createHash('sha256').update(hooks.HOOK_COMMAND).update('\n').update(JSON.stringify(hooks.HOOK_SPECS)).digest('hex');
  assert.equal(hash, known[hooks.HOOK_VERSION], 'changing the command, an event or a matcher? bump HOOK_VERSION and add its hash here, so installed hooks get it');
});

test('writeSettings: keeps a group-writable mode, makes a new file private, refuses a link to nothing', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-mode-'));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{}');
  fs.chmodSync(file, 0o664);
  hooks.writeSettings(file, { a: 1 });
  assert.equal(fs.statSync(file).mode & 0o777, 0o664, 'the umask does not take the group bit away');
  const fresh = path.join(dir, 'new', 'settings.json');
  assert.equal(hooks.writeSettings(fresh, { a: 1 }), undefined, 'nothing to back up');
  assert.equal(fs.statSync(fresh).mode & 0o777, 0o600);
  const link = path.join(dir, 'linked.json');
  fs.symlinkSync(path.join(dir, 'dotfiles-not-synced-yet', 'settings.json'), link);
  const before = fs.readdirSync(dir).sort();
  assert.throws(() => hooks.writeSettings(link, { a: 1 }), /does not exist/);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'still the link');
  assert.deepEqual(fs.readdirSync(dir).sort(), before, 'no backup, no temp file');
});

test('writeSettings: a target that cannot be written leaves no backup behind (e.g. a link into a read-only store)', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-ro-'));
  const store = path.join(dir, 'store');
  fs.mkdirSync(store);
  const real = path.join(store, 'settings.json');
  fs.writeFileSync(real, JSON.stringify({ hooks: {} }));
  fs.chmodSync(real, 0o444);
  fs.chmodSync(store, 0o555);
  const file = path.join(dir, 'settings.json');
  fs.symlinkSync(real, file);
  try {
    for (let i = 0; i < 3; i++) assert.throws(() => hooks.writeSettings(file, { a: 1 }));
  } finally {
    fs.chmodSync(store, 0o755);
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), ['settings.json', 'store']);
  assert.deepEqual(fs.readdirSync(store), ['settings.json']);
});

test('makePrivate: the state folder and its files become private; links and others are left alone', { skip: process.platform === 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-priv-'));
  const parent = path.join(root, 'session-tree');
  const state = path.join(parent, 'state');
  const agentsDir = path.join(state, `${SID}.agents`);
  fs.mkdirSync(agentsDir, { recursive: true });
  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, 'x');
  fs.chmodSync(outside, 0o644);
  const files = [path.join(state, `${SID}.json`), path.join(agentsDir, 'a1.json'), path.join(agentsDir, 'a1.ask')];
  for (const f of files) {
    fs.writeFileSync(f, '{}');
    fs.chmodSync(f, 0o644);
  }
  for (const d of [parent, state, agentsDir]) fs.chmodSync(d, 0o755);
  fs.symlinkSync(outside, path.join(state, 'link.json'));
  hooks.makePrivate(state);
  for (const d of [parent, state, agentsDir]) assert.equal(fs.statSync(d).mode & 0o777, 0o700, d);
  for (const f of files) assert.equal(fs.statSync(f).mode & 0o777, 0o600, f);
  assert.equal(fs.statSync(outside).mode & 0o777, 0o644, 'not through a link');
  hooks.makePrivate(path.join(root, 'missing', 'state')); // no folder yet: nothing happens
});

test('check setup: a hook that writes readable files or misplaces sub-agent events is reported', { skip: process.platform === 'win32' }, () => {
  assert.match(hookSmokeTest(hooks.HOOK_COMMAND.replace('umask 077; ', 'umask 022; ')).error!, /readable by other users/);
  // without the sub-agent branch the agent event lands in the session's file
  const noAgents = hooks.HOOK_COMMAND.replace('if [ -n "$a" ]; then', 'if false; then');
  assert.match(hookSmokeTest(noAgents).error!, /sub-agent state file was not written/);
});

for (const shell of ['sh', 'bash', 'zsh', 'dash']) {
  const available = spawnSync('which', [shell]).status === 0;
  test(`hook command (${shell}): a sub-agent's permission question is noted (<agent>.ask), private`, { skip: !available || process.platform === 'win32' }, () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'st-ask-'));
    const dir = path.join(home, 'session-tree', 'state', `${SID}.agents`);
    assert.equal(runHook(shell, agentPayload('PreToolUse', 'a1b2', { tool_name: 'Bash', tool_input: {} }), home).status, 0);
    assert.ok(!fs.existsSync(path.join(dir, 'a1b2.ask')), 'not for a plain tool call');
    const r = runHook(shell, agentPayload('PermissionRequest', 'a1b2', { tool_name: 'Bash', tool_input: {} }), home);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.length + r.stderr.length, 0);
    assert.equal(fs.statSync(path.join(dir, 'a1b2.ask')).mode & 0o777, 0o600);
    // the session's own question is not an agent's
    assert.equal(runHook(shell, payload('PermissionRequest', { tool_name: 'Bash' }), home).status, 0);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['a1b2.ask', 'a1b2.json']);
  });

  test(`hook command (${shell}): the clean-up keeps files younger than a day and never holds the hook up`, { skip: !available || process.platform === 'win32' }, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'st-ttl-'));
    const other = path.join(home, 'session-tree', 'state', 'other.agents');
    fs.mkdirSync(other, { recursive: true });
    const young = path.join(other, 'young.json');
    const old = path.join(other, 'old.json');
    for (const [f, hours] of [[young, 23], [old, 25]] as const) {
      fs.writeFileSync(f, '{}');
      const t = new Date(Date.now() - hours * 3600 * 1000);
      fs.utimesSync(f, t, t);
    }
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const until = async (done: () => boolean): Promise<boolean> => {
      for (const t0 = Date.now(); !done() && Date.now() - t0 < 60_000; ) await sleep(50);
      return done();
    };
    // a `find` that does not end by itself (big folder, network home) — the hook must not wait for it.
    // It notes which event started it, and stops on the release file (or after 30 s).
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'st-bin-'));
    const marker = path.join(bin, 'ran');
    const release = path.join(bin, 'release');
    const fake = path.join(bin, 'find');
    fs.writeFileSync(fake, `#!/bin/sh\n[ -n "$ST_WARM" ] && exit 0\necho "$ST_EV" >> "${marker}"\nn=0; while [ ! -f "${release}" ] && [ $n -lt 600 ]; do sleep 0.05; n=$((n+1)); done\n`, { mode: 0o755 });
    spawnSync(fake, { env: { ST_WARM: '1' } }); // macOS checks a new script on its first run: not in the timed part
    const env = (ev: string) => ({ PATH: `${bin}:${process.env.PATH}`, HOME: '/nonexistent', CLAUDE_CONFIG_DIR: home, ST_EV: ev });
    const runs = () => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean) : []);
    try {
      // an ordinary agent event first: a clean-up it started by mistake would start before the right one
      assert.equal(spawnSync(shell, ['-c', hooks.HOOK_COMMAND], { input: agentPayload('PreToolUse', 'a1b2', { tool_name: 'Bash', tool_input: {} }), env: env('tool'), timeout: 10_000 }).status, 0);
      // a hook that waited for this find would be killed at the timeout (status null)
      const r = spawnSync(shell, ['-c', hooks.HOOK_COMMAND], { input: agentPayload('SubagentStop', 'a1b2'), env: env('stop'), timeout: 10_000 });
      assert.equal(r.status, 0, 'the clean-up runs in the background');
      assert.equal(r.error, undefined, 'and does not keep the output open (Claude Code reads it to the end)');
      assert.ok(await until(() => runs().includes('stop')), 'the clean-up starts when an agent ends');
      await sleep(300);
      assert.deepEqual(runs(), ['stop'], 'only when an agent ends, not on every event');
    } finally {
      fs.writeFileSync(release, '');
    }
    // the real find, wrapped to tell when it is done: a 25-hour-old file goes, a 23-hour-old one stays
    const realFind = spawnSync('sh', ['-c', 'command -v find'], { encoding: 'utf8' }).stdout.trim();
    const bin2 = fs.mkdtempSync(path.join(os.tmpdir(), 'st-bin-'));
    const done = path.join(bin2, 'done');
    fs.writeFileSync(path.join(bin2, 'find'), `#!/bin/sh\n[ -n "$ST_WARM" ] && exit 0\n"${realFind}" "$@"\n: > "${done}"\n`, { mode: 0o755 });
    spawnSync(path.join(bin2, 'find'), { env: { ST_WARM: '1' } });
    const r2 = spawnSync(shell, ['-c', hooks.HOOK_COMMAND], { input: agentPayload('SubagentStop', 'a1b2'), env: { ...env('stop'), PATH: `${bin2}:${process.env.PATH}` }, timeout: 10_000 });
    assert.equal(r2.status, 0);
    assert.ok(await until(() => fs.existsSync(done)), 'the clean-up finished');
    assert.ok(!fs.existsSync(old), 'older than a day: removed');
    assert.ok(fs.existsSync(young), 'younger than a day: kept');
  });
}

test('time: agoText reads as a sentence — never "now ago"', () => {
  const now = Date.UTC(2026, 0, 1);
  assert.equal(agoText(now - 5_000, now), 'just now');
  assert.equal(agoText(now + 5_000, now), 'just now', 'a clock a little ahead');
  assert.equal(agoText(now - 5 * 60_000, now), '5m ago');
  assert.equal(agoText(now - 3 * 3600_000, now), '3h ago');
});

test('labels: the row menu lists the default labels a tree still has under their names; the others under "Other Label…", or "Choose Label…" without those', () => {
  const shown = (o: boolean) => ({ todo: o, progress: o, review: o, testing: o, done: o });
  const s = model.emptyState();
  assert.deepEqual(model.labelMenu(s.labelDefs), { shown: shown(false), other: false, choose: false }, 'no labels: nothing to choose from');
  const blocked = model.addLabel(s, 'Blocked', 'red');
  assert.deepEqual(model.labelMenu(s.labelDefs), { shown: shown(false), other: false, choose: true }, 'own labels only: "Choose Label…"');
  // a tree that kept the defaults of earlier versions
  s.labelDefs = model.DEFAULT_LABELS.map((l) => ({ ...l }));
  assert.deepEqual(model.labelMenu(s.labelDefs), { shown: shown(true), other: false, choose: false });
  s.labelDefs.push(blocked);
  assert.deepEqual(model.labelMenu(s.labelDefs), { shown: shown(true), other: true, choose: false }, 'and one of its own: "Other Label…"');
  model.deleteLabel(s, blocked.id);
  model.renameLabel(s, 'testing', 'QA');
  assert.deepEqual(model.labelMenu(s.labelDefs), { shown: { ...shown(true), testing: false }, other: true, choose: false }, 'renamed: not under its old name');
  model.deleteLabel(s, 'done');
  assert.equal(model.labelMenu(s.labelDefs).shown.done, false, 'deleted');
  for (const id of ['todo', 'progress', 'review']) model.deleteLabel(s, id);
  assert.deepEqual(model.labelMenu(s.labelDefs), { shown: shown(false), other: false, choose: true }, 'only "QA" left');
  assert.deepEqual(model.labelMenu([]), { shown: shown(false), other: false, choose: false });
});
