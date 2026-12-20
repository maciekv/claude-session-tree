/**
 * Background tasks of a session (core/tasks.ts) and Claude Code's registry of processes
 * (core/registry.ts), on synthetic transcripts and registry files.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { bootTime, pidAlive, ProcessRegistry } from '../core/registry';
import { hookTasks, MONITOR_GRACE_MS, newTaskScan, reconcileTasks, scanTaskLines, TASK_FORGET_MS, TASK_WINDOW_BYTES, taskLabel, TaskTracker, type BackgroundTask } from '../core/tasks';

const T0 = Date.parse('2026-12-18T10:00:00.000Z');
const ts = (at: number) => new Date(at).toISOString();
const call = (id: string, name: string, input: Record<string, unknown>, at = T0) =>
  JSON.stringify({ type: 'assistant', timestamp: ts(at), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const result = (id: string, toolUseResult: unknown, at = T0 + 1000, isError = false) =>
  JSON.stringify({ type: 'user', timestamp: ts(at), toolUseResult, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x', ...(isError ? { is_error: true } : {}) }] } });
const notification = (body: string, at = T0 + 60_000) =>
  JSON.stringify({ type: 'user', timestamp: ts(at), origin: { kind: 'task-notification', producer: 'session-task', runId: 'r1' }, message: { role: 'user', content: `<task-notification>${body}</task-notification>` } });
const bashStarted = (id: string, taskId: string, input: Record<string, unknown> = { command: 'npm run dev', description: 'Start the dev server', run_in_background: true }) => [
  call(id, 'Bash', input),
  result(id, { stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: taskId }),
];
const scan = (lines: string[]) => {
  const s = newTaskScan();
  scanTaskLines(lines, s, T0 + 999_999);
  return [...s.running.values()];
};
const ids = (tasks: BackgroundTask[]) => tasks.map((t) => t.id);

test('tasks: a shell command started in the background runs until a notification, a TaskStop or nothing at all', () => {
  const started = scan(bashStarted('toolu_1', 'b1'));
  assert.deepEqual(started, [{ id: 'toolu_1', taskId: 'b1', tool: 'Bash', description: 'Start the dev server', program: 'npm', startedAt: T0 + 1000 }]);
  // ended by a notification: by the tool call, or by the task id alone
  assert.deepEqual(scan([...bashStarted('toolu_1', 'b1'), notification('<task-id>b1</task-id><tool-use-id>toolu_1</tool-use-id><status>completed</status>')]), []);
  assert.deepEqual(scan([...bashStarted('toolu_1', 'b1'), notification('<task-id>b1</task-id><status>stopped</status>')]), []);
  assert.deepEqual(ids(scan([...bashStarted('toolu_1', 'b1'), notification('<task-id>b9</task-id><status>failed</status>')])), ['toolu_1'], 'another task');
  // a monitor's event: no status, it goes on; a notification quoted in your prompt is none
  assert.deepEqual(ids(scan([...bashStarted('toolu_1', 'b1'), notification('<task-id>b1</task-id><event>line</event>')])), ['toolu_1']);
  const quoted = JSON.stringify({ type: 'user', timestamp: ts(T0 + 5000), message: { role: 'user', content: '<task-notification><task-id>b1</task-id><status>completed</status></task-notification>' } });
  assert.deepEqual(ids(scan([...bashStarted('toolu_1', 'b1'), quoted])), ['toolu_1']);
  // TaskStop: ended once its result is no error
  const stop = (id: string, isError = false) => [call(id, 'TaskStop', { task_id: 'b1' }, T0 + 2000), result(id, isError ? 'Error: no such task' : { task_id: 'b1', task_type: 'local_bash' }, T0 + 2500, isError)];
  assert.deepEqual(scan([...bashStarted('toolu_1', 'b1'), ...stop('toolu_s')]), []);
  assert.deepEqual(ids(scan([...bashStarted('toolu_1', 'b1'), ...stop('toolu_s', true)])), ['toolu_1'], 'TaskStop failed');
  // several at once; the order of lines decides
  assert.deepEqual(ids(scan([...bashStarted('toolu_1', 'b1'), ...bashStarted('toolu_2', 'b2'), notification('<task-id>b1</task-id><status>completed</status>')])), ['toolu_2']);
});

test('tasks: the notification as Claude Code queues it, and as it hands it over while Claude works', () => {
  const body = '<task-notification><task-id>b1</task-id><tool-use-id>toolu_1</tool-use-id><output-file>/x</output-file><status>completed</status><summary>s</summary></task-notification>';
  const queued = (operation: string, content: string) => JSON.stringify({ type: 'queue-operation', operation, timestamp: ts(T0 + 5000), sessionId: 's', content });
  const attached = (origin: unknown) =>
    JSON.stringify({ type: 'attachment', timestamp: ts(T0 + 6000), attachment: { type: 'queued_command', prompt: body, commandMode: 'task-notification', ...(origin ? { origin } : {}) } });
  assert.deepEqual(scan([...bashStarted('toolu_1', 'b1'), queued('enqueue', body)]), [], 'queued');
  assert.deepEqual(scan([...bashStarted('toolu_1', 'b1'), attached({ kind: 'task-notification', producer: 'session-task' })]), [], 'handed over as an attachment');
  // not Claude Code's: a prompt of yours queued while Claude works, an attachment of another origin
  assert.deepEqual(ids(scan([...bashStarted('toolu_1', 'b1'), queued('enqueue', `Look at this: ${body}`)])), ['toolu_1']);
  assert.deepEqual(ids(scan([...bashStarted('toolu_1', 'b1'), attached(undefined)])), ['toolu_1']);
  assert.deepEqual(ids(scan([...bashStarted('toolu_1', 'b1'), queued('remove', '<task-notification><task-id>b9</task-id><status>completed</status></task-notification>')])), ['toolu_1'], 'only an enqueue');
  // a copy of what was sent to the API quotes calls and notifications: none of them counts
  const blob = (content: unknown) => JSON.stringify({ type: 'api-request-blob', sessionId: 's', hash: 'h', message: { role: 'user', content } });
  assert.deepEqual(ids(scan([...bashStarted('toolu_1', 'b1'), blob(body)])), ['toolu_1']);
  // a task that ends at once: its notification may be queued before the result that started it
  const [callLine, resultLine] = bashStarted('toolu_1', 'b1');
  assert.deepEqual(scan([callLine, queued('enqueue', body), resultLine]), []);
});

test('tasks: only what the tool result says went to the background — not an error, not a command run in front', () => {
  assert.deepEqual(scan([call('toolu_1', 'Bash', { command: 'npm run dev', run_in_background: true }), result('toolu_1', 'Error: command not allowed', T0 + 1000, true)]), [], 'an error');
  assert.deepEqual(scan([call('toolu_1', 'Bash', { command: 'ls', description: 'List' }), result('toolu_1', { stdout: 'a', stderr: '', interrupted: false })]), [], 'in front');
  assert.deepEqual(scan([call('toolu_1', 'Bash', { command: 'npm run dev', run_in_background: true })]), [], 'no result yet');
  // moved to the background while it ran: no run_in_background in its input
  assert.deepEqual(ids(scan(bashStarted('toolu_1', 'b1', { command: 'npm test', description: 'Run the tests' }))), ['toolu_1']);
  // a result line of another call, or one with several results: its toolUseResult is not this one's
  const two = JSON.stringify({ type: 'user', timestamp: ts(T0), toolUseResult: { backgroundTaskId: 'b1' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1' }, { type: 'tool_result', tool_use_id: 'toolu_x' }] } });
  assert.deepEqual(scan([call('toolu_1', 'Bash', { command: 'x', run_in_background: true }), two]), []);
  assert.deepEqual(scan([result('toolu_1', { backgroundTaskId: 'b1' })]), [], 'no call seen');
  // an id that cannot go into a row id or a URI
  assert.deepEqual(scan([call('toolu/1', 'Bash', { command: 'x', run_in_background: true }), result('toolu/1', { backgroundTaskId: 'b1' })]), []);
});

test('tasks: agents, workflows and monitors in the background', () => {
  const agent = scan([
    call('toolu_a', 'Agent', { description: 'Review the change', prompt: 'p', run_in_background: true }),
    result('toolu_a', { status: 'async_launched', agentId: 'a12f', isAsync: true, description: 'Review the change', outputFile: '/x' }),
  ]);
  assert.deepEqual(agent.map((t) => [t.tool, t.taskId, t.description]), [['Agent', 'a12f', 'Review the change']]);
  assert.deepEqual(scan([call('toolu_a', 'Agent', { description: 'Find it', prompt: 'p' }), result('toolu_a', { status: 'completed', agentId: 'a12f' })]), [], 'an agent the session waited for');
  assert.deepEqual(scan([call('toolu_a', 'Task', { description: 'Old name', prompt: 'p' }), result('toolu_a', { status: 'async_launched', agentId: 'a1' })]).map((t) => t.tool), ['Agent']);
  const wf = scan([call('toolu_w', 'Workflow', { script: 'x' }), result('toolu_w', { status: 'async_launched', taskId: 'w1', runId: 'r1', workflowName: 'review' })]);
  assert.deepEqual(wf.map((t) => [t.tool, t.taskId]), [['Workflow', 'w1']]);
  assert.deepEqual(scan([call('toolu_w', 'Workflow', { script: 'x' }), result('toolu_w', 'Error: bad script', T0 + 1000, true)]), []);
  const mon = scan([call('toolu_m', 'Monitor', { command: 'tail -f log', description: 'Watch the log', timeout_ms: 1000 }), result('toolu_m', { taskId: 'm1', persistent: false, timeoutMs: 1000 })]);
  assert.deepEqual(mon.map((t) => [t.tool, t.taskId, t.description]), [['Monitor', 'm1', 'Watch the log']]);
});

test('tasks: a monitor ends with the notice that it expired, timed out or stopped (no status), and at its timeout anyway', () => {
  const monitor = (res: Record<string, unknown>) => [
    call('toolu_m', 'Monitor', { command: 'tail -f log', description: 'Watch the log', timeout_ms: 1_800_000 }),
    result('toolu_m', { taskId: 'm1', ...res }),
  ];
  const [t] = scan(monitor({ persistent: false, timeoutMs: 1_800_000 }));
  assert.equal(t.expiresAt, T0 + 1000 + 1_800_000 + MONITOR_GRACE_MS, 'its timeout, with a margin');
  assert.equal(scan(monitor({ persistent: true, timeoutMs: 1_800_000 }))[0].expiresAt, undefined, 'a persistent one has none');
  assert.equal(scan(monitor({}))[0].expiresAt, undefined, 'no timeout given');
  const event = (text: string) => notification(`<task-id>m1</task-id><summary>s</summary><event>${text}</event>`);
  for (const over of ['[Monitor expired after 30m with 2 events delivered. Re-arm it if you still need the watch.]', '[Monitor timed out — re-arm if needed.]', '[Monitor stopped]']) {
    assert.deepEqual(scan([...monitor({ persistent: false, timeoutMs: 1_800_000 }), event(over)]), [], over);
  }
  assert.deepEqual(ids(scan([...monitor({ persistent: false, timeoutMs: 1_800_000 }), event('ERROR: disk full')])), ['toolu_m'], 'an event of what it watches: it goes on');
  assert.deepEqual(ids(scan([...monitor({ persistent: false, timeoutMs: 1_800_000 }), event('the [Monitor expired] text in a log line')])), ['toolu_m'], 'only the notice itself');
  // the notice missed (or worded otherwise): gone once its time is up
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-tasks-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, monitor({ persistent: false, timeoutMs: 60_000 }).join('\n') + '\n');
  const tracker = new TaskTracker();
  assert.deepEqual(ids(tracker.read(file, T0 + 60_000)!), ['toolu_m']);
  assert.deepEqual(ids(tracker.read(file, T0 + 1000 + 60_000 + MONITOR_GRACE_MS - 1)!), ['toolu_m']);
  assert.deepEqual(tracker.read(file, T0 + 1000 + 60_000 + MONITOR_GRACE_MS), []);
  assert.ok(tracker.ended(file).has('m1'), 'its task id is noted as ended too: a Stop that still listed it does not bring it back');
  assert.deepEqual(reconcileTasks([{ taskId: 'm1', tool: 'Monitor' }], [], tracker.ended(file), () => T0, T0 + 999_999), []);
});

test('tasks: what a row says — a description, else the program, never the command; nothing of it without showSessionActivity', () => {
  const t = (tool: BackgroundTask['tool'], more: Partial<BackgroundTask> = {}): BackgroundTask => ({ id: 'x', taskId: 'y', tool, startedAt: 1, ...more });
  assert.equal(taskLabel(t('Bash', { description: 'Start the dev server', program: 'npm' }), true), 'Start the dev server');
  const [noDesc] = scan(bashStarted('toolu_1', 'b1', { command: 'API_KEY=secret ./serve --port 8080', run_in_background: true }));
  assert.equal(noDesc.program, 'serve');
  assert.equal(taskLabel(noDesc, true), 'serve', 'the program only');
  assert.equal(taskLabel(t('Bash'), true), 'Shell command', 'no program to tell for sure');
  assert.equal(taskLabel(t('Monitor', { program: 'tail' }), true), 'tail');
  assert.equal(taskLabel(t('Agent', { description: 'Review the change' }), true), 'Review the change');
  assert.equal(taskLabel(t('Agent'), true), 'Sub-agent');
  assert.equal(taskLabel(t('Workflow', { description: 'release notes' }), true), 'Workflow', 'a workflow by a word');
  assert.equal(taskLabel(t('Bash', { description: 'x'.repeat(100) }), true).length, 48);
  for (const tool of ['Bash', 'Agent', 'Workflow', 'Monitor'] as const) assert.equal(taskLabel(t(tool, { description: 'Start the dev server' }), false), 'Task');
});

test('tasks: TaskTracker reads only what was added; a start far back stays known; a first look reads the end', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-tasks-'));
  const file = path.join(dir, 's.jsonl');
  const filler = JSON.stringify({ type: 'assistant', timestamp: ts(T0), message: { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(100 * 1024) }] } });
  fs.writeFileSync(file, [JSON.stringify({ type: 'user', message: { content: 'hi' } }), ...bashStarted('toolu_1', 'b1')].join('\n') + '\n');
  const tracker = new TaskTracker();
  assert.deepEqual(ids(tracker.read(file)!), ['toolu_1']);
  // the session goes on: more than the window is added, a little at a time — the start stays known
  for (let i = 0; i < 25; i++) {
    fs.appendFileSync(file, `${filler}\n`);
    assert.deepEqual(ids(tracker.read(file)!), ['toolu_1']);
  }
  assert.ok(fs.statSync(file).size > TASK_WINDOW_BYTES, 'the start is out of what a first look reads');
  assert.deepEqual(new TaskTracker().read(file), [], 'a first look (a reload) reads the end only');
  // a partial last line: taken once it is whole
  const end = notification('<task-id>b1</task-id><status>completed</status>');
  fs.appendFileSync(file, end.slice(0, 40));
  assert.deepEqual(ids(tracker.read(file)!), ['toolu_1']);
  fs.appendFileSync(file, `${end.slice(40)}\n`);
  assert.deepEqual(tracker.read(file), []);
  // a start right after a big jump, a look that starts inside a line
  fs.appendFileSync(file, [...bashStarted('toolu_2', 'b2')].join('\n') + '\n');
  assert.deepEqual(ids(new TaskTracker().read(file)!), ['toolu_2']);
  // shrunk (written anew): read again from the end
  fs.writeFileSync(file, bashStarted('toolu_3', 'b3').join('\n') + '\n');
  assert.deepEqual(ids(tracker.read(file)!), ['toolu_3']);
  // gone
  fs.rmSync(file);
  assert.equal(tracker.read(file), undefined);
  assert.equal(tracker.size, 0);
  // not asked about for a refresh or two (its process read as gone for a moment): kept; forgotten later
  const now = Date.now();
  fs.writeFileSync(file, bashStarted('toolu_4', 'b4').join('\n') + '\n');
  tracker.read(file, now);
  tracker.retain(new Set(), now + 60_000);
  assert.equal(tracker.size, 1, 'kept for a while');
  tracker.retain(new Set([file]), now + 2 * TASK_FORGET_MS);
  assert.equal(tracker.size, 1, 'kept while asked about');
  tracker.retain(new Set(), now + TASK_FORGET_MS);
  assert.equal(tracker.size, 0, 'forgotten');
});

test('tasks: a start far back stays known through a short gap, and when much more is added at once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-tasks-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, bashStarted('toolu_1', 'b1').join('\n') + '\n');
  const tracker = new TaskTracker();
  const now = Date.now();
  assert.deepEqual(ids(tracker.read(file, now)!), ['toolu_1']);
  // a gap: the session not looked at for a refresh, meanwhile the transcript grew past the window
  tracker.retain(new Set(), now + 20_000);
  fs.appendFileSync(file, `${JSON.stringify({ type: 'assistant', timestamp: ts(T0), message: { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(TASK_WINDOW_BYTES + 1000) }] } })}\n`);
  assert.deepEqual(ids(tracker.read(file, now + 40_000)!), ['toolu_1'], 'what was read before stays');
  // more than 16 MB added at once: only its end is read, the task stays
  fs.appendFileSync(file, `${'z'.repeat(17 * 1024 * 1024)}\n`);
  assert.deepEqual(ids(tracker.read(file, now + 60_000)!), ['toolu_1']);
  fs.appendFileSync(file, notification('<task-id>b1</task-id><status>completed</status>') + '\n');
  assert.deepEqual(tracker.read(file, now + 80_000), [], 'and its end after it is read');
});

test('tasks: a first look that starts right at a line keeps that line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-tasks-'));
  const file = path.join(dir, 's.jsonl');
  const head = JSON.stringify({ type: 'user', message: { content: 'x' } });
  const res = result('toolu_1', { backgroundTaskId: 'b1' });
  // the call takes the whole window but its result: the window starts right at the call's line
  const callOf = (n: number) => call('toolu_1', 'Bash', { command: 'x'.repeat(n), run_in_background: true });
  const target = TASK_WINDOW_BYTES - Buffer.byteLength(res) - 2;
  const callLine = callOf(target - Buffer.byteLength(callOf(0)));
  assert.equal(Buffer.byteLength(callLine), target);
  fs.writeFileSync(file, `${head}\n${callLine}\n${res}\n`);
  assert.equal(fs.statSync(file).size - TASK_WINDOW_BYTES, Buffer.byteLength(head) + 1);
  assert.deepEqual(ids(new TaskTracker().read(file)!), ['toolu_1']);
  // one byte more at the front: the window starts inside the call's line, which is skipped
  fs.writeFileSync(file, `${head}\n${callOf(target + 1 - Buffer.byteLength(callOf(0)))}\n${res}\n`);
  assert.deepEqual(new TaskTracker().read(file), []);
});

test('tasks: the list of a Stop — what runs, its kind and what it says; nothing when it is cut off or missing', () => {
  const stop = (tasks: unknown, reply = 'Done.') =>
    JSON.stringify({ session_id: 's1', transcript_path: '/t.jsonl', cwd: '/x', hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: reply, background_tasks: tasks, session_crons: [] });
  const listed = hookTasks(
    stop([
      { id: 'bsh1', type: 'shell', status: 'running', description: 'Start the dev server', command: 'npm run dev -- --port 4000' },
      { id: 'bsh2', type: 'shell', status: 'pending', description: '', command: 'pytest -x tests/' },
      { id: 'a1b2c3', type: 'subagent', status: 'running', description: 'Review the diff', agent_type: 'general-purpose' },
      { id: 'w1', type: 'workflow', status: 'running', description: 'Its script says…', name: 'review' },
      { id: 'm1', type: 'monitor', status: 'running', description: 'Watch the log' },
      { id: 'x1', type: 'MCP task', status: 'running', description: 'Index the docs', server: 's', tool: 't' },
      { id: 'over', type: 'shell', status: 'completed', description: 'Ended', command: 'true' },
      { id: 'later1', type: 'shell', status: 'backgrounded', description: 'A status this code does not know yet', command: 'make' },
      { id: 'bad id!', type: 'shell', status: 'running', description: 'x' },
      'junk',
    ]),
  )!;
  assert.deepEqual(listed, [
    { taskId: 'bsh1', tool: 'Bash', description: 'Start the dev server', program: 'npm' },
    { taskId: 'bsh2', tool: 'Bash', program: 'pytest' },
    { taskId: 'a1b2c3', tool: 'Agent', description: 'Review the diff' },
    { taskId: 'w1', tool: 'Workflow', description: 'Its script says…' },
    { taskId: 'm1', tool: 'Monitor', description: 'Watch the log' },
    { taskId: 'x1', tool: 'Other', description: 'Index the docs' },
    { taskId: 'later1', tool: 'Bash', description: 'A status this code does not know yet', program: 'make' },
  ]);
  assert.ok(!JSON.stringify(listed).includes('--port'), 'never the command line');
  assert.deepEqual(hookTasks(stop([])), [], 'nothing runs');
  assert.equal(hookTasks(JSON.stringify({ session_id: 's1', hook_event_name: 'Stop', last_assistant_message: 'x' })), undefined, 'an older Claude Code: no list');
  const long = stop([{ id: 'bsh1', type: 'shell', status: 'running', description: 'Start the dev server', command: 'npm run dev' }], 'x'.repeat(9000));
  assert.equal(hookTasks(long.slice(0, 8192)), undefined, 'cut off with the event (the hook keeps 8 KB): not read');
  assert.equal(hookTasks(long)!.length, 1);
  // the reply may quote the key: escaped in its string, it is not the list
  const quoted = JSON.stringify({ session_id: 's1', hook_event_name: 'Stop', last_assistant_message: 'see "background_tasks":[{"id":"fake1","type":"shell","status":"running"}]' });
  assert.equal(hookTasks(quoted.slice(0, quoted.length - 2)), undefined);
  assert.equal(hookTasks(quoted), undefined);
  assert.equal(taskLabel({ id: 'hook-x1', taskId: 'x1', tool: 'Other', description: 'Index the docs', startedAt: T0 }, true), 'Index the docs');
  assert.equal(taskLabel({ id: 'hook-x1', taskId: 'x1', tool: 'Other', startedAt: T0 }, true), 'Task');
});

test('tasks: a notification that names only the tool call ends the task by its task id too (a Stop names it so)', () => {
  const s = newTaskScan();
  scanTaskLines([...bashStarted('toolu_9', 'bsh9'), notification('<tool-use-id>toolu_9</tool-use-id><status>completed</status>')], s, T0 + 999_999);
  assert.deepEqual([...s.running.values()], []);
  assert.ok(s.ended.has('bsh9') && s.ended.has('toolu_9'));
  assert.deepEqual(reconcileTasks([{ taskId: 'bsh9', tool: 'Bash', description: 'Start the dev server' }], [], s.ended, () => T0, T0 + 999_999), [], 'not back as a row of the list');
});

test('tasks: after a Stop that lists them — as the transcript knows them, else as listed; the rest ended', () => {
  const known: BackgroundTask[] = [
    { id: 'toolu_1', taskId: 'bsh1', tool: 'Bash', description: 'Start the dev server', startedAt: T0 },
    { id: 'toolu_2', taskId: 'bsh2', tool: 'Bash', description: 'Run the tests', startedAt: T0 + 5000 },
    { id: 'toolu_3', taskId: 'm1', tool: 'Monitor', description: 'Watch', startedAt: T0, expiresAt: T0 + 60_000 },
  ];
  const listed = [
    { taskId: 'bsh1', tool: 'Bash' as const, description: 'Start the dev server' },
    { taskId: 'far1', tool: 'Bash' as const, description: 'Started far back in the session', program: 'node' },
    { taskId: 'gone1', tool: 'Bash' as const, description: 'Ended after the Stop' },
    { taskId: 'm1', tool: 'Monitor' as const },
  ];
  const seen = (id: string) => (id === 'far1' ? T0 - 3_600_000 : T0 + 9000);
  const out = reconcileTasks(listed, known, new Set(['gone1']), seen, T0 + 30_000);
  assert.deepEqual(
    out.map((t) => [t.id, t.taskId, t.startedAt]),
    [
      ['toolu_1', 'bsh1', T0],
      ['hook-far1', 'far1', T0 - 3_600_000],
      ['toolu_3', 'm1', T0],
    ],
    'bsh2: running by the transcript, left out of the list — over; gone1: its notification came after the Stop',
  );
  assert.equal(out[1].program, 'node');
  assert.deepEqual(
    reconcileTasks(listed, known, new Set(), seen, T0 + 120_000).map((t) => t.taskId),
    ['bsh1', 'far1', 'gone1'],
    'a monitor past its timeout is over (also when its notice was missed)',
  );
});

test('registry: live processes by session — a pid that runs, not one that is gone; no folder: none at all', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-reg-'));
  const reg = path.join(dir, 'sessions');
  let asked = 0;
  const alive = new Set<number>([111, process.pid]);
  const registry = new ProcessRegistry(
    () => reg,
    (pid) => (asked++, alive.has(pid)),
    () => T0 - 86_400_000, // booted a day before the entries, whenever the machine running the test did
  );
  assert.equal(registry.read(), undefined, 'Claude Code before the registry');
  fs.mkdirSync(reg);
  assert.deepEqual(registry.read(), new Map(), 'none running');
  const entry = (pid: number, sessionId: string, startedAt = T0) => fs.writeFileSync(path.join(reg, `${pid}.json`), JSON.stringify({ pid, sessionId, cwd: '/x', startedAt, procStart: 'x', status: 'idle' }));
  entry(111, 'S1');
  entry(222, 'S2');
  fs.writeFileSync(path.join(reg, '333.json'), '{"pid":');
  fs.writeFileSync(path.join(reg, '444.1234abcd.key'), 'x');
  fs.writeFileSync(path.join(reg, '0.json'), JSON.stringify({ pid: 0, sessionId: 'S0' }));
  const live = registry.read()!;
  assert.deepEqual([...live.keys()], ['S1'], 'S2: its process is gone; a half-written file and others are skipped');
  assert.deepEqual(live.get('S1'), [{ pid: 111, sessionId: 'S1', startedAt: T0 }]);
  // the files are read again only when they change; the pids are asked every time
  asked = 0;
  registry.read();
  assert.equal(asked, 2);
  alive.delete(111);
  assert.deepEqual([...registry.read()!.keys()], [], 'its process ended');
  alive.add(222);
  entry(222, 'S3', T0 + 1);
  assert.deepEqual([...registry.read()!.keys()], ['S3'], 'its file changed: read again');
  fs.rmSync(reg, { recursive: true });
  assert.equal(registry.read(), undefined);
});

test('registry: a file rewritten in place, read empty or cut for a moment, keeps its process', () => {
  const reg = fs.mkdtempSync(path.join(os.tmpdir(), 'st-reg-'));
  const registry = new ProcessRegistry(
    () => reg,
    () => true,
  );
  const f = path.join(reg, '111.json');
  const entry = JSON.stringify({ pid: 111, sessionId: 'S1', startedAt: Date.now() - 60_000, status: 'idle' });
  fs.writeFileSync(f, entry);
  assert.deepEqual([...registry.read()!.keys()], ['S1']);
  fs.writeFileSync(f, '');
  assert.deepEqual([...registry.read()!.keys()], ['S1'], 'empty for a moment');
  fs.writeFileSync(f, entry.slice(0, 20));
  assert.deepEqual([...registry.read()!.keys()], ['S1'], 'cut');
  // written again: read again, not taken as read when it was cut
  fs.writeFileSync(f, entry.replace('"S1"', '"S2"'));
  fs.utimesSync(f, new Date(Date.now() + 5000), new Date(Date.now() + 5000)); // a new time also where the file system counts in seconds
  assert.deepEqual([...registry.read()!.keys()], ['S2']);
  // a file never read whole: nothing
  fs.writeFileSync(path.join(reg, '222.json'), '{"pid":2');
  assert.deepEqual([...registry.read()!.keys()], ['S2']);
});

test('registry: a file left by a process of before the system started is left out (its pid may be another program\'s)', () => {
  const reg = fs.mkdtempSync(path.join(os.tmpdir(), 'st-reg-'));
  const boot = Date.now() - 3600_000;
  const registry = new ProcessRegistry(
    () => reg,
    () => true,
    () => boot,
  );
  const entry = (pid: number, sessionId: string, startedAt?: number) => fs.writeFileSync(path.join(reg, `${pid}.json`), JSON.stringify({ pid, sessionId, ...(startedAt ? { startedAt } : {}) }));
  entry(111, 'before', boot - 24 * 3600_000);
  entry(222, 'at boot', boot - 30_000); // the clock and the uptime's rounding
  entry(333, 'after', boot + 600_000);
  entry(444, 'no time');
  assert.deepEqual([...registry.read()!.keys()].sort(), ['after', 'at boot', 'no time']);
  assert.ok(Math.abs(bootTime() - (Date.now() - os.uptime() * 1000)) < 2000);
});

test('registry: pidAlive — this process runs; 0, negative and odd numbers are no process', () => {
  assert.equal(pidAlive(process.pid), true);
  for (const pid of [0, -1, 1.5, NaN, 2 ** 31]) assert.equal(pidAlive(pid), false, String(pid));
});
