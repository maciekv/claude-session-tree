import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activityKind, sessionActivity, toolKind } from '../core/agents';
import { agentLine, KIND_ICONS, lineKey, secondLine, SecondLineInput, SecondLineOptions } from '../core/secondline';
import * as model from '../core/model';
import { parseHookPayload } from '../core/status';
import { normalizeViewState, sessionRowKey, VIEW_STATE_KEY, ViewStateStore } from '../core/viewstate';

const SID = '11111111-2222-4333-8444-555555555555';
const ALL: SecondLineOptions = { showActivity: true, showConversation: true, reduceMotion: false };

/** The line and kind a hook event gives, as the store takes them (core/agents.ts). */
function activity(event: string, extra: Record<string, unknown> = {}) {
  const text = JSON.stringify({ session_id: SID, hook_event_name: event, ...extra });
  const ev = parseHookPayload(text, 1)!;
  return { action: sessionActivity(text, ev), actionKind: activityKind(ev, text) };
}

test('second line: the kind of a tool by its name only', () => {
  assert.equal(toolKind('Bash'), 'shell');
  assert.equal(toolKind('BashOutput'), 'shell');
  for (const t of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) assert.equal(toolKind(t), 'edit', t);
  assert.equal(toolKind('Read'), 'read');
  for (const t of ['Grep', 'Glob', 'WebSearch']) assert.equal(toolKind(t), 'search', t);
  assert.equal(toolKind('WebFetch'), 'web');
  assert.equal(toolKind('Agent'), 'agent');
  assert.equal(toolKind('Task'), 'agent');
  assert.equal(toolKind('mcp__issues__get_issue'), 'mcp');
  assert.equal(toolKind('mcp__'), 'tool', 'not an MCP tool name');
  assert.equal(toolKind('TodoWrite'), 'tool');
  assert.equal(toolKind(undefined), 'tool');
});

test('second line: every event that gives a line gives a kind, and the other way round', () => {
  const cases: [string, Record<string, unknown>, string | undefined][] = [
    ['PreToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test', description: 'Run the tests' } }, 'shell'],
    ['PostToolUse', { tool_name: 'Edit', tool_input: { file_path: '/x/tree.ts' } }, 'edit'],
    ['PostToolUseFailure', { tool_name: 'Read', tool_input: { file_path: '/x/a.md' } }, 'read'],
    ['PreToolUse', { tool_name: 'Grep', tool_input: { pattern: 'secret' } }, 'search'],
    ['PreToolUse', { tool_name: 'WebFetch', tool_input: { url: 'https://example.com/x' } }, 'web'],
    ['PreToolUse', { tool_name: 'Agent', tool_input: { description: 'Find callers' } }, 'agent'],
    ['PreToolUse', { tool_name: 'mcp__issues__get_issue', tool_input: { id: 'X-1' } }, 'mcp'],
    ['PreToolUse', { tool_name: 'TodoWrite', tool_input: {} }, 'tool'],
    ['PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which?', header: 'Auth method' }] } }, 'question'],
    ['PreToolUse', { tool_name: 'ExitPlanMode', tool_input: { plan: 'x' } }, 'plan'],
    ['PostToolUse', { tool_name: 'AskUserQuestion', tool_input: {} }, undefined],
    ['PostToolUse', { tool_name: 'ExitPlanMode', tool_input: {} }, undefined],
    ['PermissionRequest', { tool_name: 'Write', tool_input: { file_path: '/x/.env' } }, 'permission'],
    // Claude Code asks for a question and a plan through its permission flow as well
    ['PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which?', header: 'Auth method' }] } }, 'question'],
    ['PermissionRequest', { tool_name: 'ExitPlanMode', tool_input: { plan: 'x' } }, 'plan'],
    ['Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }, 'permission'],
    ['Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use AskUserQuestion' }, 'question'],
    ['Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use ExitPlanMode' }, 'plan'],
    ['Notification', { notification_type: 'elicitation_dialog', message: 'x' }, 'input'],
    ['Notification', { notification_type: 'idle_prompt', message: 'Claude is waiting for your input' }, undefined],
    ['PreToolUse', {}, undefined],
    ['PostToolUse', {}, undefined],
    ['PermissionRequest', {}, undefined],
    ['UserPromptSubmit', {}, undefined],
    ['Stop', {}, undefined],
    ['SessionStart', {}, undefined],
  ];
  for (const [event, extra, kind] of cases) {
    const a = activity(event, extra);
    assert.equal(a.actionKind, kind, `${event} ${String(extra.tool_name ?? extra.notification_type ?? '')}`);
    assert.equal(a.action !== undefined, kind !== undefined, `line and kind go together: ${event} ${String(extra.tool_name ?? '')}`);
  }
});

test('second line: a working session shows what it does, by kind', () => {
  const run = (event: string, extra: Record<string, unknown>) => secondLine({ status: 'running', ...activity(event, extra) }, ALL);
  assert.deepEqual(run('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test -- --grep secret', description: 'Run the tests' } }), {
    text: 'Run the tests',
    icon: 'terminal',
  });
  assert.deepEqual(run('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: '/Users/x/app/src/tree.ts' } }), { text: 'Edit tree.ts', icon: 'edit' });
  assert.deepEqual(run('PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/Users/x/app/README.md' } }), { text: 'Read README.md', icon: 'file' });
  assert.deepEqual(run('PreToolUse', { tool_name: 'Grep', tool_input: { pattern: 'sk-secret' } }), { text: 'Grep', icon: 'search' }, 'no search terms');
  assert.deepEqual(run('PreToolUse', { tool_name: 'WebFetch', tool_input: { url: 'https://docs.example.com/a?b' } }), { text: 'WebFetch docs.example.com', icon: 'globe' });
  assert.deepEqual(run('PreToolUse', { tool_name: 'Task', tool_input: { description: 'Review it' } }), { text: 'Task Review it', icon: 'type-hierarchy-sub' });
  assert.deepEqual(run('PreToolUse', { tool_name: 'mcp__issues__get_issue', tool_input: {} }), { text: 'issues: get_issue', icon: 'plug' });
  assert.deepEqual(run('PreToolUse', { tool_name: 'TodoWrite', tool_input: {} }), { text: 'TodoWrite', icon: 'tools' });
  // no signal for a while: still what it was doing, the session's icon says the rest
  assert.deepEqual(secondLine({ status: 'stale', action: 'Run the tests', actionKind: 'shell' }, ALL), { text: 'Run the tests', icon: 'terminal' });
  // an action without a known kind (e.g. state from before this version) still gets an icon
  assert.deepEqual(secondLine({ status: 'running', action: 'Something' }, ALL), { text: 'Something', icon: 'tools' });
});

test('second line: thinking right after the prompt — spinning, or still when motion is reduced', () => {
  assert.deepEqual(secondLine({ status: 'running' }, ALL), { text: 'Thinking…', icon: 'loading~spin' });
  assert.deepEqual(secondLine({ status: 'running' }, { ...ALL, reduceMotion: true }), { text: 'Thinking…', icon: 'ellipsis' });
  // the session's own turn is over while one of its agents works
  assert.deepEqual(secondLine({ status: 'running', viaAgents: true }, ALL), { text: 'A sub-agent is working', icon: 'type-hierarchy-sub' });
  // waiting for its foreground agent: the call itself says it
  assert.deepEqual(secondLine({ status: 'running', viaAgents: true, action: 'Agent Find callers', actionKind: 'agent' }, ALL), {
    text: 'Agent Find callers',
    icon: 'type-hierarchy-sub',
  });
});

test('second line: a waiting session shows what it asks, in orange', () => {
  const wait = (event: string, extra: Record<string, unknown>) => secondLine({ status: 'waiting', ...activity(event, extra) }, ALL);
  assert.deepEqual(wait('PermissionRequest', { tool_name: 'Write', tool_input: { file_path: '/Users/x/app/.env' } }), {
    text: 'Allow? Write .env',
    icon: 'key',
    color: 'charts.orange',
  });
  const question = { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which login does the admin use?', header: 'Auth method' }] } };
  assert.deepEqual(wait('PreToolUse', question), { text: 'Question: Auth method', icon: 'question', color: 'charts.orange' }, 'the short header, never the question');
  assert.deepEqual(wait('PreToolUse', { tool_name: 'ExitPlanMode', tool_input: { plan: 'secret plan' } }), { text: 'Plan to approve', icon: 'checklist', color: 'charts.orange' });
  // the permission request that follows them a moment later says the same (it stays while the session waits)
  assert.deepEqual(wait('PermissionRequest', question), { text: 'Question: Auth method', icon: 'question', color: 'charts.orange' });
  assert.deepEqual(wait('PermissionRequest', { tool_name: 'ExitPlanMode', tool_input: { plan: 'secret plan' } }), { text: 'Plan to approve', icon: 'checklist', color: 'charts.orange' });
  assert.deepEqual(wait('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use AskUserQuestion' }), {
    text: 'Question',
    icon: 'question',
    color: 'charts.orange',
  });
  assert.deepEqual(wait('Notification', { notification_type: 'elicitation_dialog', message: 'x' }), { text: 'Asks for input', icon: 'comment', color: 'charts.orange' });
  assert.deepEqual(wait('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }), {
    text: 'Allow? Bash',
    icon: 'key',
    color: 'charts.orange',
  });
  // a sub-agent asks: that is what waits — also when the session's own line is about the work it waits on
  const viaAgent = { text: 'A sub-agent is waiting for you', icon: 'type-hierarchy-sub', color: 'charts.orange' };
  assert.deepEqual(secondLine({ status: 'waiting', viaAgents: true }, ALL), viaAgent);
  assert.deepEqual(secondLine({ status: 'waiting', viaAgents: true, action: 'Agent Find callers', actionKind: 'agent' }, ALL), viaAgent);
  // waiting with nothing known about the question (e.g. Claude Code's "waiting for your input")
  assert.deepEqual(secondLine({ status: 'waiting' }, ALL), { text: 'Waiting for you', icon: 'bell', color: 'charts.orange' });
});

test('second line: finished, not seen — the beginning of the reply, else your prompt; idle and no signal — a short word', () => {
  const resume = { lastPrompt: 'Fix the\nlogin  form', lastReply: 'Done:\n\n  the form   now checks the e-mail.', gitBranch: 'feature/login' };
  assert.deepEqual(secondLine({ status: 'done', resume }, ALL), { text: 'Done: the form now checks the e-mail.', icon: 'comment', color: 'disabledForeground' });
  assert.deepEqual(secondLine({ status: 'done', resume: { lastPrompt: 'Fix the\nlogin  form' } }, ALL), {
    text: 'You: Fix the login form',
    icon: 'comment',
    color: 'disabledForeground',
  });
  assert.deepEqual(secondLine({ status: 'done', resume: { lastReply: '   ', lastPrompt: 'Go' } }, ALL), { text: 'You: Go', icon: 'comment', color: 'disabledForeground' }, 'a blank reply is none');
  assert.deepEqual(secondLine({ status: 'done' }, ALL), { text: 'Finished', icon: 'check', color: 'disabledForeground' });
  // quiet: no conversation text on every row
  for (const r of [resume, undefined, { gitBranch: 'main' }]) {
    assert.deepEqual(secondLine({ status: 'idle', resume: r }, ALL), { text: 'Idle', icon: 'blank', color: 'disabledForeground' });
  }
  // no signal and nothing known about what it did
  assert.deepEqual(secondLine({ status: 'stale', resume }, ALL), { text: 'No signal', icon: 'debug-disconnect', color: 'disabledForeground' });
  // a finished session keeps no action (the store clears it), but the line would not show one anyway
  assert.equal(secondLine({ status: 'done', action: 'Edit tree.ts', actionKind: 'edit', resume }, ALL).text, 'Done: the form now checks the e-mail.');
});

test('second line: a quiet session with tasks in the background says how many — a number only, whatever the privacy settings', () => {
  const none: SecondLineOptions = { showActivity: false, showConversation: false, reduceMotion: true };
  for (const o of [ALL, none]) {
    assert.deepEqual(secondLine({ status: 'idle', backgroundTasks: 1 }, o), { text: '1 task in the background', icon: 'server-process' });
    assert.deepEqual(secondLine({ status: 'idle', backgroundTasks: 3 }, o).text, '3 tasks in the background');
  }
  // otherwise the line says what it said before
  assert.equal(secondLine({ status: 'done', backgroundTasks: 1, resume: { lastReply: 'Done.' } }, ALL).text, 'Done.');
  assert.equal(secondLine({ status: 'running', backgroundTasks: 1, action: 'Edit tree.ts', actionKind: 'edit' }, ALL).text, 'Edit tree.ts');
  assert.equal(secondLine({ status: 'idle', backgroundTasks: 0 }, ALL).text, 'Idle');
});

test('second line: privacy — no action without showSessionActivity, no conversation without showConversationInTooltip', () => {
  const resume = { lastPrompt: 'Ask about the contract', lastReply: 'The contract says…', gitBranch: 'fix/billing' };
  const noActivity = { ...ALL, showActivity: false };
  assert.deepEqual(secondLine({ status: 'running', action: 'Edit .env', actionKind: 'edit', resume }, noActivity), { text: 'Thinking…', icon: 'loading~spin' });
  assert.deepEqual(secondLine({ status: 'waiting', action: 'Allow? Write .env', actionKind: 'permission', resume }, noActivity), {
    text: 'Waiting for you',
    icon: 'bell',
    color: 'charts.orange',
  });
  assert.equal(secondLine({ status: 'stale', action: 'Run the tests', actionKind: 'shell', resume }, noActivity).text, 'No signal');
  const noConversation = { ...ALL, showConversation: false };
  assert.deepEqual(secondLine({ status: 'done', resume }, noConversation), { text: 'Finished', icon: 'check', color: 'disabledForeground' });
  assert.deepEqual(secondLine({ status: 'idle', resume: { lastPrompt: 'x' } }, noConversation), { text: 'Idle', icon: 'blank', color: 'disabledForeground' });
  // what it does is not conversation: shown with only the conversation off
  assert.equal(secondLine({ status: 'running', action: 'Edit tree.ts', actionKind: 'edit', resume }, noConversation).text, 'Edit tree.ts');
  // both off: nothing of the session's content at all
  const none = { ...ALL, showActivity: false, showConversation: false };
  for (const status of ['running', 'waiting', 'done', 'idle', 'stale'] as const) {
    const l = secondLine({ status, action: 'Allow? Write .env', actionKind: 'permission', resume }, none);
    assert.ok(!/env|contract/i.test(l.text), `${status}: ${l.text}`);
  }
});

test('second line: icons are codicons; the key changes with text, icon and colour', () => {
  for (const icon of Object.values(KIND_ICONS)) assert.match(icon, /^[a-z-]+$/);
  const inputs: SecondLineInput[] = [
    { status: 'running' },
    { status: 'running', action: 'Edit a.ts', actionKind: 'edit' },
    { status: 'running', action: 'Edit b.ts', actionKind: 'edit' },
    { status: 'waiting', action: 'Edit b.ts', actionKind: 'edit' },
    { status: 'done', resume: { lastReply: 'Edit b.ts' } },
  ];
  const keys = new Set(inputs.map((v) => lineKey(secondLine(v, ALL))));
  assert.equal(keys.size, inputs.length);
  assert.equal(lineKey(secondLine({ status: 'running' }, ALL)), lineKey(secondLine({ status: 'running' }, ALL)));
});

function memento(initial?: unknown) {
  const data = new Map<string, unknown>(initial === undefined ? [] : [[VIEW_STATE_KEY, initial]]);
  let writes = 0;
  return {
    get: (k: string) => data.get(k),
    update: (k: string, v: unknown) => {
      writes++;
      data.set(k, JSON.parse(JSON.stringify(v)));
      return Promise.resolve();
    },
    get writes() {
      return writes;
    },
    stored: () => data.get(VIEW_STATE_KEY) as { collapsed: Record<string, boolean> } | undefined,
  };
}

test('view state: collapsed rows are kept under their own key, only when not the default', () => {
  const m = memento();
  const vs = new ViewStateStore(m);
  const a = sessionRowKey('a');
  assert.equal(vs.isCollapsed(a, false), false);
  assert.equal(vs.setCollapsed(a, false, false), false, 'the default: nothing to keep');
  assert.equal(m.writes, 0);
  assert.equal(vs.setCollapsed(a, true, false), true);
  assert.equal(vs.setCollapsed(a, true, false), false, 'no change, no write');
  assert.equal(m.writes, 1);
  assert.deepEqual(m.stored()?.collapsed, { 's:a': true });
  // another kind of row that starts collapsed: an expanded one is what is kept
  assert.equal(vs.setCollapsed('p:shop', false, true), true);
  assert.equal(vs.isCollapsed('p:shop', true), false);
  // a new store (a reload) reads it back
  const again = new ViewStateStore(m);
  assert.equal(again.isCollapsed(a, false), true);
  assert.equal(again.isCollapsed('p:shop', true), false);
  assert.equal(again.setCollapsed(a, false, false), true, 'back to the default: forgotten');
  assert.deepEqual(m.stored()?.collapsed, { 'p:shop': false });
});

test('view state: rows of sessions that are gone are pruned, other kinds are left alone', () => {
  const m = memento({ v: 1, collapsed: { 's:a': true, 's:b': true, 'p:x': false } });
  const vs = new ViewStateStore(m);
  assert.equal(vs.prune('s:', new Set(['s:a'])), 1);
  assert.deepEqual(m.stored()?.collapsed, { 's:a': true, 'p:x': false });
  const writes = m.writes;
  assert.equal(vs.prune('s:', new Set(['s:a'])), 0);
  assert.equal(m.writes, writes, 'nothing pruned, nothing written');
  assert.deepEqual(vs.keys('s:'), ['s:a']);
});

test('view state: garbage is ignored; the list stays bounded, newest kept', () => {
  for (const raw of [undefined, null, 1, 'x', [], { collapsed: [] }, { collapsed: 'x' }]) assert.deepEqual(normalizeViewState(raw), { v: 1, collapsed: {} });
  assert.deepEqual(normalizeViewState({ collapsed: { 's:a': true, 's:b': 'yes', '': true, 's:c': false } }).collapsed, { 's:a': true, 's:c': false });
  const vs = new ViewStateStore(memento());
  for (let i = 0; i < 5100; i++) vs.setCollapsed(sessionRowKey(`x${i}`), true, false);
  const keys = vs.keys('s:');
  assert.equal(keys.length, 5000);
  assert.ok(keys.includes('s:x5099') && !keys.includes('s:x0'), 'the oldest go first');
  // works without storage (the provider's default)
  const loose = new ViewStateStore();
  loose.setCollapsed('s:z', true, false);
  assert.equal(loose.isCollapsed('s:z', false), true);
});

test('second line: the setting is off by default; "…" → View shows Show or Hide by it (no check marks for extensions)', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pkg = require('../../package.json');
  const c = pkg.contributes;
  assert.equal(c.configuration.properties['sessionTree.showSecondLine'].default, false);
  assert.equal(c.configuration.properties['sessionTree.showSubagentSecondLine'].default, true, 'sub-agents follow the second line unless turned off');
  const titles = Object.fromEntries(c.commands.map((x: { command: string; title: string }) => [x.command, x.title]));
  assert.equal(titles['sessionTree.showSecondLine'], 'Show Second Line');
  assert.equal(titles['sessionTree.hideSecondLine'], 'Hide Second Line');
  assert.equal(titles['sessionTree.showSubagentSecondLine'], 'Show Second Line Under Sub-agents');
  assert.equal(titles['sessionTree.hideSubagentSecondLine'], 'Hide Second Line Under Sub-agents');
  type Entry = { command?: string; submenu?: string; when?: string; group?: string };
  const menu = (list: Entry[], command: string) => list.find((m) => m.command === command);
  // the "View" submenu sits in the "…" menu of the view
  assert.ok(c.submenus.some((x: { id: string; label: string }) => x.id === 'sessionTree.viewMenu' && x.label === 'View'));
  const entry = (c.menus['view/title'] as Entry[]).find((m) => m.submenu === 'sessionTree.viewMenu')!;
  assert.ok(entry.group && !entry.group.startsWith('navigation'), 'in the "…" menu, not on the title bar');
  assert.equal(entry.when, 'view == sessionTree.view');
  for (const cmd of ['showSecondLine', 'hideSecondLine', 'showAllProjects', 'hideAllProjects']) assert.ok(!menu(c.menus['view/title'], `sessionTree.${cmd}`), `${cmd}: only in View`);
  const view = c.menus['sessionTree.viewMenu'] as Entry[];
  const pair = (key: string, extra = '') => {
    const [show, hide] = [menu(view, `sessionTree.show${key}`)!, menu(view, `sessionTree.hide${key}`)!];
    assert.equal(show.group, hide.group, `${key}: in the same place`);
    assert.equal(show.when, `${extra}!config.sessionTree.show${key}`);
    assert.equal(hide.when, `${extra}config.sessionTree.show${key}`);
    assert.equal(menu(c.menus.commandPalette, `sessionTree.show${key}`)?.when, `!config.sessionTree.show${key}`);
    assert.equal(menu(c.menus.commandPalette, `sessionTree.hide${key}`)?.when, `config.sessionTree.show${key}`);
  };
  pair('SecondLine');
  pair('SubagentSecondLine', 'config.sessionTree.showSecondLine && config.sessionTree.showSubagents && ');
  pair('Subagents');
  pair('AllProjects');
  // a line row has no menu of its own
  for (const m of c.menus['view/item/context'] as Entry[]) assert.ok(!/viewItem == line/.test(m.when ?? ''), m.command);
});

test('labels: the row menu\'s "Label" submenu lists the default labels a tree still has by their names, then the rest', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pkg = require('../../package.json');
  const c = pkg.contributes;
  type Entry = { command?: string; submenu?: string; when?: string; group?: string };
  const titles = Object.fromEntries(c.commands.map((x: { command: string; title: string }) => [x.command, x.title]));
  assert.ok(c.submenus.some((x: { id: string; label: string }) => x.id === 'sessionTree.labelMenu' && x.label === 'Label'));
  const row = (c.menus['view/item/context'] as Entry[]).find((m) => m.submenu === 'sessionTree.labelMenu')!;
  assert.equal(row.when, 'view == sessionTree.view && viewItem =~ /^session(Idle|Done|Stale)?(Pinned)?$/', "this window's sessions only (pinned too), not hidden ones");
  assert.ok((c.menus['view/item/context'] as Entry[]).some((m) => m.command === 'sessionTree.setLabel' && m.group?.startsWith('inline')), 'the tag icon stays');
  const list = c.menus['sessionTree.labelMenu'] as Entry[];
  // package.json cannot read the model: its default labels and these items must stay in step
  assert.deepEqual(
    list.filter((m) => m.group?.startsWith('1_')).map((m) => [titles[m.command!], m.when]),
    model.DEFAULT_LABELS.map((d) => [d.name, `sessionTree.label.${d.id}`]),
  );
  assert.deepEqual(list.filter((m) => !m.group?.startsWith('1_')).map((m) => titles[m.command!]), ['Other Label…', 'Choose Label…', 'No Label', 'New Label…', 'Manage Labels…']);
  assert.equal(list.find((m) => m.command === 'sessionTree.label.other')?.when, 'sessionTree.label.other', 'only with labels the menu does not list');
  assert.equal(list.find((m) => m.command === 'sessionTree.label.choose')?.when, 'sessionTree.label.choose', 'only with labels, and none of those one-click items');
  for (const m of list) if (m.command !== 'sessionTree.manageLabels') assert.equal(c.menus.commandPalette.find((x: Entry) => x.command === m.command)?.when, 'false', `${m.command}: needs a row`);
});

/** What a sub-agent's event gives its line, as the store takes it (agent_id comes before the event name). */
function agentActivity(event: string, extra: Record<string, unknown> = {}) {
  const text = JSON.stringify({ session_id: SID, agent_id: 'a1', agent_type: 'Explore', hook_event_name: event, ...extra });
  const ev = parseHookPayload(text, 1)!;
  return { line: sessionActivity(text, ev), lineKind: activityKind(ev, text) };
}

test('agent line: what it does, asks, or did last — with the icon of a session\'s line', () => {
  const bash = agentActivity('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls partials', description: 'Show landing partials' } });
  assert.deepEqual(bash, { line: 'Show landing partials', lineKind: 'shell' }, 'a shell command by its description alone, as for a session');
  assert.deepEqual(agentLine({ status: 'running', ...bash }, ALL), { text: 'Show landing partials', icon: 'terminal' });
  assert.deepEqual(agentLine({ status: 'stale', ...bash }, ALL), { text: 'Show landing partials', icon: 'terminal' });
  assert.deepEqual(agentLine({ status: 'done', ...bash }, ALL), { text: 'Show landing partials', icon: 'terminal', color: 'disabledForeground' }, 'what it did last, dimmed');
  const ask = agentActivity('PermissionRequest', { tool_name: 'Write', tool_input: { file_path: '/x/.env' } });
  assert.deepEqual(agentLine({ status: 'waiting', ...ask }, ALL), { text: 'Allow? Write .env', icon: KIND_ICONS.permission, color: 'charts.orange' });
  assert.deepEqual(agentLine({ status: 'waiting', ...bash }, ALL), { text: 'Show landing partials', icon: 'bell', color: 'charts.orange' }, 'waits, the line is about its work');
  assert.deepEqual(agentLine({ status: 'done', ...ask }, ALL), { text: 'Finished', icon: 'check', color: 'disabledForeground' }, 'finished: not a question it had asked');
});

test('agent line: without a line, or without showActivity, only its state', () => {
  const quiet = { ...ALL, showActivity: false };
  const bash = { line: 'Run the tests', lineKind: 'shell' as const };
  assert.deepEqual(agentLine({ status: 'running', ...bash }, quiet), { text: 'Thinking…', icon: 'loading~spin' });
  assert.deepEqual(agentLine({ status: 'running' }, { ...ALL, reduceMotion: true }), { text: 'Thinking…', icon: 'ellipsis' });
  assert.deepEqual(agentLine({ status: 'waiting', ...bash }, quiet), { text: 'Waiting for you', icon: 'bell', color: 'charts.orange' });
  assert.deepEqual(agentLine({ status: 'stale' }, ALL), { text: 'No signal for a while', icon: 'debug-disconnect' });
  assert.deepEqual(agentLine({ status: 'done', ...bash }, quiet), { text: 'Finished', icon: 'check', color: 'disabledForeground' });
  assert.deepEqual(agentLine({ status: 'running', line: '  two\n lines ' }, ALL), { text: 'two lines', icon: 'tools' }, 'one line, a tool without a kind');
  const stop = agentActivity('SubagentStop');
  assert.deepEqual(stop, { line: undefined, lineKind: undefined });
});
