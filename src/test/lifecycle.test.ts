import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as agents from '../core/agents';
import { extractAgentSignals } from '../core/transcripts';

const SID = '11111111-2222-4333-8444-555555555555';

const asst = (content: unknown[], stop_reason: string | null = null, extra: Record<string, unknown> = {}) => ({ type: 'assistant', ...extra, message: { role: 'assistant', content, stop_reason } });
const tool = (name: string) => ({ type: 'tool_use', id: 't', name, input: {} });
const text = (t: string) => ({ type: 'text', text: t });
const thinking = { type: 'thinking', thinking: 'hmm' };
const result = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } };
const accepted = { ...result, toolEndsTurn: true };
const prompt = (t: string) => ({ type: 'user', isMeta: true, message: { role: 'user', content: [text(t)] } });
const esc = { type: 'user', message: { role: 'user', content: [text('[Request interrupted by user for tool use]')] } };
const lines = (l: unknown[]) => l.map((x) => JSON.stringify(x)).join('\n') + '\n';

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('transcript end: a message still being written after a new prompt means the agent was resumed', () => {
  const dir = tmp('st-going-');
  const end = (name: string, l: unknown[]) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, lines(l));
    return agents.transcriptEnd(f);
  };
  const done = asst([text('All good')], 'end_turn');
  assert.equal(end('p.jsonl', [done, prompt('more')]), 'prompt');
  assert.equal(end('pt.jsonl', [done, prompt('more'), asst([thinking])]), 'prompt', 'thinking about the follow-up');
  assert.equal(end('ptt.jsonl', [done, prompt('more'), asst([thinking]), asst([text('Let me')], null)]), 'prompt', 'and starting to write');
  assert.equal(end('pa.jsonl', [done, prompt('more'), { type: 'attachment', attachment: 'x' }, asst([thinking])]), 'prompt', 'other lines are looked past');
  assert.equal(end('start.jsonl', [prompt('task'), asst([thinking])]), 'prompt', 'a new agent thinking about its task');
  assert.equal(end('nt.jsonl', [asst([text('Plan')], 'end_turn'), asst([thinking])]), 'open', 'it went on after an end without a prompt');
  assert.equal(end('rt.jsonl', [asst([tool('Bash')]), result, asst([thinking])]), 'open', 'thinking about a tool result');
  assert.equal(end('et.jsonl', [asst([tool('Bash')]), esc, asst([thinking])]), 'open', 'writing after a stop mark');
  assert.equal(end('at.jsonl', [asst([tool('Read')]), accepted, asst([thinking])]), 'open', 'writing after an accepted hand-back');
  assert.equal(end('think.jsonl', [asst([thinking], 'end_turn')]), 'open');
});

test('agent status: a stop mark against what the transcript did right after it', () => {
  const now = 10_000_000;
  const stopAt = now - 60_000;
  const base = { now, staleAfterMs: 15 * 60_000, metaAt: now - 120_000, waited: false, event: { sessionId: SID, event: 'SubagentStop', at: stopAt } };
  for (const after of [500, 2000, 4900]) {
    // the stop hook runs after Claude Code's nudge; the agent goes on answering it
    assert.equal(agents.agentStatus({ ...base, writtenAt: stopAt + after, end: 'prompt' }).status, 'running', `prompt ${after} ms after the stop`);
    // its last line came a moment after the stop, no new prompt: it ended
    assert.equal(agents.agentStatus({ ...base, writtenAt: stopAt + after, end: 'open' }).status, 'done', `a last line ${after} ms after the stop`);
  }
  assert.equal(agents.agentStatus({ ...base, writtenAt: stopAt + 6000, end: 'open' }).status, 'running', 'written 6 s after the stop: it goes on');
  assert.equal(agents.agentStatus({ ...base, writtenAt: stopAt + 6000, end: 'prompt' }).status, 'running');
  assert.equal(agents.agentStatus({ ...base, writtenAt: stopAt - 200, end: 'prompt' }).status, 'running', 'the nudge is written just before the stop');
  // the grace is 5 s, not 0 and not minutes
  assert.equal(agents.RESUME_GRACE_MS, 5000);
  assert.equal(agents.agentStatus({ ...base, writtenAt: stopAt + 4000, end: 'open' }).status, 'done');
  assert.equal(agents.agentStatus({ ...base, writtenAt: stopAt + 6000, end: 'open' }).status, 'running');
  // the same for the meta file
  const fin = { ...base, event: undefined, finished: true, metaAt: stopAt };
  assert.equal(agents.agentStatus({ ...fin, writtenAt: stopAt + 2000, end: 'prompt' }).status, 'running');
  assert.equal(agents.agentStatus({ ...fin, writtenAt: stopAt + 2000, end: 'open' }).status, 'done');
  // a probable end counts after 5 minutes of quiet, not after an hour
  const soft = { ...base, event: undefined, end: 'soft' as const };
  assert.equal(agents.SOFT_END_MS, 5 * 60_000);
  assert.equal(agents.agentStatus({ ...soft, writtenAt: now - 6 * 60_000 }).status, 'done');
  assert.equal(agents.agentStatus({ ...soft, writtenAt: now - 4 * 60_000 }).status, 'running');
});

test('agent status: the end of its workflow run or a task notification ends it, unless it went on', () => {
  const now = 10_000_000;
  const overAt = now - 60_000;
  const base = { now, staleAfterMs: 15 * 60_000, metaAt: now - 600_000, waited: false, end: 'open' as const };
  assert.deepEqual(agents.agentStatus({ ...base, writtenAt: overAt - 30_000, overAt }), { status: 'done', doneAt: overAt, lastAt: overAt - 30_000 });
  assert.equal(agents.agentStatus({ ...base, writtenAt: overAt + 3000, overAt }).status, 'done', 'a last line while it was being stopped');
  assert.equal(agents.agentStatus({ ...base, writtenAt: overAt + 20_000, overAt }).status, 'running', 'resumed after the notification');
  assert.equal(agents.agentStatus({ ...base, writtenAt: overAt + 2000, end: 'prompt', overAt }).status, 'running', 'resumed at once');
  assert.deepEqual(agents.agentStatus({ ...base, writtenAt: overAt - 10_000, end: 'prompt', overAt }), { status: 'done', doneAt: overAt, lastAt: overAt - 10_000 }, 'stopped on its first prompt, before any answer');
  assert.equal(agents.agentStatus({ ...base, writtenAt: overAt, end: 'prompt', overAt }).status, 'done', 'its prompt and the stop at the same moment');
  const cutOff = overAt - 20 * 60_000; // a stopped run resumed later: its file comes when the new run ends
  assert.deepEqual(agents.agentStatus({ ...base, writtenAt: cutOff, overAt }), { status: 'done', doneAt: cutOff, lastAt: cutOff }, 'ended back then, not shown as just finished');
  assert.deepEqual(agents.agentStatus({ ...base, writtenAt: overAt - 14 * 60_000, overAt }).doneAt, overAt, 'worked until the run was stopped');
  assert.deepEqual(agents.agentStatus({ ...base, writtenAt: overAt - 30_000, end: 'ended', overAt }).doneAt, overAt - 30_000, 'its own end is the more exact time');
  assert.equal(agents.agentStatus({ ...base, writtenAt: now - 30_000 }).status, 'running', 'no such sign');
});

test('agent status: the turn waits only for a plain agent call', () => {
  const plain = { requestShape: 'foreground', inWorkflow: false, spawnDepth: 1, resumed: false, detached: false };
  assert.equal(agents.agentWaited(plain), true);
  assert.equal(agents.agentWaited({ ...plain, requestShape: undefined, spawnDepth: undefined }), true, 'older meta files');
  assert.equal(agents.agentWaited({ ...plain, requestShape: 'background' }), false);
  assert.equal(agents.agentWaited({ ...plain, inWorkflow: true }), false);
  assert.equal(agents.agentWaited({ ...plain, spawnDepth: 2 }), false);
  assert.equal(agents.agentWaited({ ...plain, resumed: true }), false);
  assert.equal(agents.agentWaited({ ...plain, detached: true }), false, 'moved to the background');
});

test('session transcript: agents moved to the background and task notifications that end one', () => {
  const ts = '2026-12-01T10:00:00.000Z';
  const at = Date.parse(ts);
  const notif = (body: string, extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'user', timestamp: ts, origin: { kind: 'task-notification' }, message: { role: 'user', content: body }, ...extra });
  const tail = [
    JSON.stringify({ type: 'user', timestamp: ts, toolUseResult: { status: 'async_launched', agentId: 'a1b2' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'launched' }] } }),
    JSON.stringify({ type: 'user', toolUseResult: { status: 'async_launched', agentId: '../x' }, message: { content: 'x' } }),
    JSON.stringify({ type: 'assistant', toolUseResult: { status: 'async_launched', agentId: 'nope' }, message: { content: [] } }),
    notif('<task-notification>\n<task-id>a1b2</task-id>\n<status>stopped</status>\n</task-notification>'),
    notif('<task-notification><task-id>c3</task-id><status>completed</status></task-notification>', { message: { role: 'user', content: [text('<task-notification><task-id>c3</task-id><status>completed</status></task-notification>')] } }),
    notif('<task-notification><task-id>r1</task-id><status>running</status></task-notification>'),
    notif('<task-notification><task-id>o1</task-id><status>failed</status></task-notification>', { origin: { kind: 'human' } }),
    JSON.stringify({ type: 'user', timestamp: ts, message: { role: 'user', content: 'Why did <task-notification><task-id>q1</task-id><status>killed</status> show?' } }),
    '{"type":"user","toolUseResult":{"status":"async_lau',
  ];
  assert.deepEqual(extractAgentSignals(tail), {
    detached: ['a1b2'],
    taskEnds: [
      { id: 'a1b2', at },
      { id: 'c3', at },
    ],
  });
});

test('session transcript: a task notification ends an agent in any of its three forms, also several in one line', () => {
  const ts = (s: number) => new Date(Date.parse('2026-12-01T10:00:00.000Z') + s * 1000).toISOString();
  const body = (id: string, status = 'completed') => `<task-notification><task-id>${id}</task-id><tool-use-id>toolu_${id}</tool-use-id><status>${status}</status></task-notification>`;
  const tail = [
    // queued first (while Claude works, before it is handed over)
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: ts(1), sessionId: SID, content: body('q1') }),
    // handed over while Claude works: an attachment of a queued command
    JSON.stringify({ type: 'attachment', timestamp: ts(2), attachment: { type: 'queued_command', prompt: body('t1'), origin: { kind: 'task-notification', producer: 'session-task' } } }),
    // two in one queued line
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: ts(3), content: `${body('m1')}\n${body('m2', 'killed')}` }),
    // not Claude Code's: an attachment of another origin, a queued prompt of yours that quotes one, one still running
    JSON.stringify({ type: 'attachment', timestamp: ts(4), attachment: { type: 'queued_command', prompt: body('x1'), origin: { kind: 'human' } } }),
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: ts(5), content: `look at this: ${body('x2')}` }),
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: ts(6), content: body('r1', 'running') }),
    JSON.stringify({ type: 'queue-operation', operation: 'dequeue', timestamp: ts(7), content: body('x3') }),
    // without a time: no end
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: body('x4') }),
  ];
  assert.deepEqual(extractAgentSignals(tail).taskEnds, [
    { id: 'q1', at: Date.parse(ts(1)) },
    { id: 't1', at: Date.parse(ts(2)) },
    { id: 'm1', at: Date.parse(ts(3)) },
    { id: 'm2', at: Date.parse(ts(3)) },
  ]);
});

/** <tmp>/<session>/subagents with a meta file and a transcript per agent. */
function sessionDir(prefix: string) {
  const session = path.join(tmp(prefix), SID);
  const dir = path.join(session, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const touch = (f: string, at: number) => fs.utimesSync(f, new Date(at), new Date(at));
  const agent = (folder: string, id: string, meta: Record<string, unknown>, transcript: unknown[], at: number) => {
    fs.mkdirSync(folder, { recursive: true });
    const m = path.join(folder, `agent-${id}.meta.json`);
    const t = path.join(folder, `agent-${id}.jsonl`);
    fs.writeFileSync(m, JSON.stringify(meta));
    fs.writeFileSync(t, lines(transcript));
    touch(m, at);
    touch(t, at);
    return { meta: m, transcript: t };
  };
  return { session, dir, touch, agent };
}

test('sub-agents: the agents of a workflow run end when the run does (also when it was killed)', () => {
  const { session, dir, touch, agent } = sessionDir('st-run-');
  const now = Date.now();
  const lastAt = now - 120_000;
  const run = path.join(dir, 'workflows', 'wf_9');
  const w = agent(run, 'w1', { agentType: 'workflow-subagent', description: 'review', inWorkflowRun: true }, [prompt('go'), asst([tool('Bash')])], lastAt);
  const index = agents.newMetaIndex();
  const collect = () => agents.collectAgents({ dir, sessionId: SID, events: new Map(), now, staleAfterMs: 15 * 60_000, index, ends: new Map() });
  assert.equal(collect()[0].status, 'running', 'the run goes on');
  const runFile = path.join(session, 'workflows', 'wf_9.json');
  fs.mkdirSync(path.dirname(runFile), { recursive: true });
  fs.writeFileSync(runFile, JSON.stringify({ runId: 'wf_9', status: 'killed' }));
  touch(runFile, lastAt + 1000);
  const [over] = collect();
  assert.equal(over.status, 'done');
  assert.ok(Math.abs(over.doneAt! - (lastAt + 1000)) < 2, 'at the end of the run');
  // a run file of another run says nothing about this one
  fs.renameSync(runFile, path.join(session, 'workflows', 'wf_8.json'));
  assert.equal(collect()[0].status, 'running');
  // written well after the run ended: it is not this run's end
  fs.renameSync(path.join(session, 'workflows', 'wf_8.json'), runFile);
  touch(runFile, lastAt + 1000);
  touch(w.transcript, lastAt + 30_000);
  assert.equal(collect()[0].status, 'running');
});

test('sub-agents: a task notification ends a background agent; moved to the background, the turn does not wait for it', () => {
  const { dir, agent } = sessionDir('st-task-');
  const now = Date.now();
  const lastAt = now - 120_000;
  agent(dir, 'b1', { agentType: 'general-purpose', description: 'bg', requestShape: 'background' }, [prompt('go'), asst([tool('Bash')])], lastAt);
  agent(dir, 'f1', { agentType: 'general-purpose', description: 'fg', requestShape: 'foreground', spawnDepth: 1 }, [prompt('go'), asst([tool('Bash')])], lastAt);
  const parentStop = { sessionId: SID, event: 'Stop', at: lastAt + 30_000 };
  const index = agents.newMetaIndex();
  const collect = (parent?: agents.ParentSignals) =>
    new Map(agents.collectAgents({ dir, sessionId: SID, events: new Map(), now, staleAfterMs: 15 * 60_000, parentEvent: parentStop, parent, index, ends: new Map() }).map((a) => [a.id, a]));
  let by = collect();
  assert.equal(by.get('b1')!.status, 'running');
  assert.equal(by.get('f1')!.status, 'done', 'the turn that waited for it is over');
  by = collect({ detached: ['f1'], taskEnds: [{ id: 'b1', at: lastAt + 2000 }] });
  assert.equal(by.get('b1')!.status, 'done');
  assert.equal(by.get('b1')!.doneAt, lastAt + 2000);
  assert.equal(by.get('f1')!.status, 'running', 'moved to the background: the Stop of the turn does not end it');
  assert.equal(by.get('f1')!.background, true);
  // remembered after the lines left the tail of the session's transcript
  by = collect();
  assert.equal(by.get('f1')!.background, true);
  assert.equal(by.get('b1')!.status, 'done');
  // an older notification does not replace a newer one
  collect({ detached: [], taskEnds: [{ id: 'b1', at: lastAt - 50_000 }] });
  assert.equal(index.taskEnds.get('b1'), lastAt + 2000);
});

test('sub-agents: a meta set to stoppedByUser is a stop mark', () => {
  const { dir, agent } = sessionDir('st-stopped-');
  const now = Date.now();
  const a = agent(dir, 's1', { agentType: 'general-purpose', description: 's', requestShape: 'background', stoppedByUser: true }, [prompt('go'), asst([tool('Bash')])], now - 60_000);
  fs.utimesSync(a.meta, new Date(now - 58_000), new Date(now - 58_000));
  const [s] = agents.collectAgents({ dir, sessionId: SID, events: new Map(), now, staleAfterMs: 15 * 60_000, index: agents.newMetaIndex(), ends: new Map() });
  assert.equal(s.status, 'done');
  assert.ok(Math.abs(s.doneAt! - (now - 58_000)) < 2);
});

test('sub-agents: a resume is a new prompt after an end mark (the transcript is read on from where it stopped)', () => {
  const dir = tmp('st-pae-');
  const f = path.join(dir, 'a.jsonl');
  const cache = new Map<string, agents.ResumeScan>();
  const check = () => agents.promptAfterEnd(f, fs.statSync(f), cache);
  fs.writeFileSync(f, lines([prompt('task'), asst([tool('Bash')]), result, prompt('a reminder in the middle of the run'), asst([tool('Bash')]), result]));
  assert.equal(check(), false, 'a prompt during the run is no resume');
  fs.appendFileSync(f, lines([asst([text('Done')], 'end_turn')]));
  assert.equal(check(), false);
  const offset = cache.get(f)!.offset;
  assert.equal(offset, fs.statSync(f).size, 'read to the end');
  // half a line: not read yet
  const next = JSON.stringify(prompt('one more thing'));
  fs.appendFileSync(f, next.slice(0, 20));
  assert.equal(check(), false);
  assert.equal(cache.get(f)!.offset, offset);
  fs.appendFileSync(f, next.slice(20) + '\n');
  assert.equal(check(), true);
  assert.equal(check(), true, 'remembered');
  for (const [name, endMark] of [
    ['esc', esc],
    ['api', asst([text('API Error')], 'stop_sequence', { isApiErrorMessage: true })],
    ['handback', accepted],
  ] as const) {
    const g = path.join(dir, `${name}.jsonl`);
    fs.writeFileSync(g, lines([prompt('task'), asst([tool('Read')]), endMark, prompt('go on')]));
    assert.equal(agents.promptAfterEnd(g, fs.statSync(g), cache), true, name);
  }
  const h = path.join(dir, 'compact.jsonl');
  fs.writeFileSync(h, lines([asst([text('Done')], 'end_turn'), { type: 'user', isCompactSummary: true, message: { content: 'Summary' } }]));
  assert.equal(agents.promptAfterEnd(h, fs.statSync(h), cache), false, 'a compact summary is not a prompt');
  // the file was replaced by a shorter one: read from the start
  fs.writeFileSync(f, lines([prompt('task')]));
  assert.equal(agents.promptAfterEnd(f, fs.statSync(f), new Map([[f, { offset: 10_000, ended: true, found: false }]])), false);
});

// The meta file's birth time can be set only where setting an older mtime moves the birth time back (macOS).
const birthMoves = (() => {
  try {
    const f = path.join(tmp('st-birth-'), 'x');
    fs.writeFileSync(f, '');
    const at = Date.now() - 3600_000;
    fs.utimesSync(f, new Date(at), new Date(at));
    return Math.abs(fs.statSync(f).birthtimeMs - at) < 2000;
  } catch {
    return false;
  }
})();

test('sub-agents: a meta rewritten during the run is no resume; one rewritten after an end and a new prompt is', { skip: !birthMoves }, () => {
  const { dir, touch, agent } = sessionDir('st-resumed-');
  const now = Date.now();
  const born = now - 10 * 60_000;
  const lastAt = now - 60_000;
  const run = [prompt('task'), asst([tool('Bash')]), result, asst([tool('Bash')])];
  const a = agent(dir, 'f1', { agentType: 'general-purpose', description: 'fg', requestShape: 'foreground', spawnDepth: 1 }, run, born);
  // Claude Code writes the meta anew (new file, new birth time) — here for a worktree change
  fs.writeFileSync(`${a.meta}.tmp`, JSON.stringify({ agentType: 'general-purpose', description: 'fg', requestShape: 'foreground', spawnDepth: 1, cwd: '/x' }));
  fs.renameSync(`${a.meta}.tmp`, a.meta);
  touch(a.transcript, lastAt);
  assert.ok(fs.statSync(a.meta).birthtimeMs > fs.statSync(a.transcript).birthtimeMs + 60_000);
  const parentStop = { sessionId: SID, event: 'Stop', at: lastAt + 20_000 };
  const index = agents.newMetaIndex();
  const collect = () => agents.collectAgents({ dir, sessionId: SID, events: new Map(), now, staleAfterMs: 15 * 60_000, parentEvent: parentStop, index, ends: new Map() })[0];
  let f1 = collect();
  assert.equal(f1.background, false, 'still the turn it was started in');
  assert.equal(f1.status, 'done', "the turn's Stop ends it");
  // it had ended, and was resumed with a new prompt
  fs.appendFileSync(a.transcript, lines([result, asst([text('Done')], 'end_turn'), prompt('one more thing'), asst([tool('Bash')])]));
  touch(a.transcript, lastAt);
  f1 = collect();
  assert.equal(f1.background, true);
  assert.equal(f1.status, 'running', 'the turn that resumed it does not wait for it');
});

test('sub-agents: a stop that comes right after a new prompt does not end it (the transcript is read near a stop)', () => {
  const { dir, agent } = sessionDir('st-nudge-');
  const now = Date.now();
  const at = now - 30_000;
  agent(dir, 'n1', { agentType: 'general-purpose', description: 'n', requestShape: 'background' }, [prompt('task'), asst([text('Done')], 'end_turn'), prompt('Stop hook feedback: go on')], at);
  const events = new Map([['n1', { sessionId: SID, event: 'SubagentStop', at: at + 300 }]]);
  const [n] = agents.collectAgents({ dir, sessionId: SID, events, now, staleAfterMs: 15 * 60_000, index: agents.newMetaIndex(), ends: new Map() });
  assert.equal(n.status, 'running');
  // the same with the meta file's "finished" written a moment after the prompt
  const m = agent(dir, 'n2', { agentType: 'general-purpose', description: 'n', requestShape: 'background', finished: true }, [prompt('task'), asst([text('Done')], 'end_turn'), prompt('go on')], at);
  fs.utimesSync(m.meta, new Date(at + 300), new Date(at + 300));
  const [n2] = agents.collectAgents({ dir, sessionId: SID, events: new Map(), now, staleAfterMs: 15 * 60_000, index: agents.newMetaIndex(), ends: new Map() }).filter((a) => a.id === 'n2');
  assert.equal(n2.status, 'running');
});
