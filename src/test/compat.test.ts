import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

/**
 * scripts/compat-check.js looks for patterns in minified code. These fixtures are written by hand
 * (invented names, the shapes the checks describe): each check passes on its fixture and fails, with
 * the right piece missing, when one relied-on part is taken out. Reading the binary in windows is
 * checked too: a match is found once whichever window it starts in, at its real offset, and a
 * lookbehind at the start of a window still sees what comes before it.
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { subAgentChecks, topLevelArgs } = require(path.resolve(__dirname, '..', '..', 'scripts', 'compat-check.js'));

const BASE = 'function Bq(a,b,c,d){let z=a.id;return{session_id:z,transcript_path:b,cwd:c,agent_id:d?.agentId,agent_type:e}}';
const call = (event: string, args = 't.session,Pw(),k,d', base = 'Bq') => `x={...${base}(${args}),hook_event_name:"${event}",tool_name:n,tool_input:i};`;
const EVENTS = ['PreToolUse', 'PostToolUse', 'PermissionRequest'];
const HOOK = BASE + EVENTS.map((e) => call(e)).join('');
const missingAgent = (...events: string[]) => events.map((e) => `${e}: base input with agent_id before tool_input`);

function checks(text: string, opts: Record<string, unknown> = {}) {
  return subAgentChecks(Buffer.from(text, 'latin1'), opts);
}

test('compat: agent_id in the base input of the tool events', () => {
  assert.deepEqual(checks(HOOK).hookAgentId(), []);
  // a nested call among the arguments still counts as one argument
  assert.deepEqual(checks(BASE + EVENTS.map((e) => call(e, 't.session,f(a,[b,c]),"x,y",d')).join('')).hookAgentId(), []);
  // the agent passed as an object literal, or with a nested call before it
  assert.deepEqual(checks(BASE + EVENTS.map((e) => call(e, 't.session,Pw(),t.permissions().mode,{agentId:t.agentId}')).join('')).hookAgentId(), []);
  // agent_type is not needed, and minified names hold $ and _
  assert.deepEqual(checks(BASE.replace(',agent_type:e', '') + EVENTS.map((e) => call(e)).join('')).hookAgentId(), []);
  const odd = 'function B$q_(a$,_b,c,$d){return{session_id:a$.id,agent_id:$d?.agentId}}';
  assert.deepEqual(checks(odd + EVENTS.map((e) => call(e, 't$.session,P_w(),k$,_d', 'B$q_')).join('')).hookAgentId(), []);
  // a second builder of an event that passes the agent too
  assert.deepEqual(checks(HOOK + call('PreToolUse', 'y.session,Pw(),m,{agentId:y.agentId}')).hookAgentId(), []);
});

test('compat: hookAgentId fails for the event whose builder loses the agent', () => {
  const lose = (event: string, args: string) => checks(BASE + EVENTS.map((e) => call(e, e === event ? args : undefined)).join('')).hookAgentId();
  // the argument dropped, or passed empty
  assert.deepEqual(lose('PermissionRequest', 't.session,Pw(),k'), missingAgent('PermissionRequest'));
  assert.deepEqual(lose('PermissionRequest', 't.session,Pw(),k,void 0'), missingAgent('PermissionRequest'));
  assert.deepEqual(lose('PostToolUse', 't.session,Pw(),k,null'), missingAgent('PostToolUse'));
  assert.deepEqual(lose('PreToolUse', 't.session,Pw(),k,undefined'), missingAgent('PreToolUse'));
  assert.deepEqual(lose('PreToolUse', 't.session,Pw(),k,{}'), missingAgent('PreToolUse'));
  // one event built on another base, without agent_id (defined or not)
  const other = 'function Zq(a,b,c,d){return{session_id:a.id,transcript_path:b,cwd:c}}';
  const viaOther = BASE + call('PreToolUse') + call('PostToolUse', undefined, 'Zq') + call('PermissionRequest');
  assert.deepEqual(checks(other + viaOther).hookAgentId(), missingAgent('PostToolUse'));
  assert.deepEqual(checks(viaOther).hookAgentId(), missingAgent('PostToolUse'));
  // a second builder of an event without the agent, next to a good one
  assert.deepEqual(checks(HOOK + call('PreToolUse', 'y.session,Pw(),m,void 0')).hookAgentId(), missingAgent('PreToolUse'));
  assert.deepEqual(checks(HOOK + call('PostToolUse', 'y.session,Pw(),m')).hookAgentId(), missingAgent('PostToolUse'));
  // a builder that spreads no call
  assert.deepEqual(checks(HOOK + 'x={...q,a:f(y),hook_event_name:"PermissionRequest",tool_name:n,tool_input:i};').hookAgentId(), missingAgent('PermissionRequest'));
  // agent_id gone from the base
  assert.deepEqual(checks(BASE.replace('agent_id:d?.agentId,', '') + EVENTS.map((e) => call(e)).join('')).hookAgentId(), missingAgent(...EVENTS));
  // no builder for an event
  const lost = checks(BASE + call('PreToolUse') + call('PostToolUse') + 'x={hook_event_name:"PermissionRequest",tool_name:n,tool_input:i};').hookAgentId();
  assert.deepEqual(lost, missingAgent('PermissionRequest'));
});

test('compat: arguments are split at top-level commas only', () => {
  assert.deepEqual(topLevelArgs('t.session,f(a,[b,c]),"x,y"'), ['t.session', 'f(a,[b,c])', '"x,y"']);
  assert.deepEqual(topLevelArgs('t.session,")",k,d'), ['t.session', '")"', 'k', 'd']);
  assert.deepEqual(topLevelArgs("a,'(',{b:1,c:[2,3]},`d,${e}`"), ['a', "'('", '{b:1,c:[2,3]}', '`d,${e}`']);
  assert.deepEqual(topLevelArgs('a,"b\\",(",d'), ['a', '"b\\",("', 'd']);
  assert.deepEqual(topLevelArgs(''), []);
  // not one whole argument list
  for (const text of ['a),b', 'a,(b', 'a,"b', 'a;b', 'a,b]']) assert.equal(topLevelArgs(text), null, text);

  // the same through the check: a dropped agent is not hidden by commas in brackets or strings,
  // and a bracket in a string does not end the call
  const with3 = (args: string) => checks(BASE + call('PreToolUse') + call('PostToolUse') + call('PermissionRequest', args)).hookAgentId();
  assert.deepEqual(with3('t.session,f(a,[b,c]),"x,y"'), missingAgent('PermissionRequest'));
  assert.deepEqual(with3('t.session,")",k,d'), []);
  assert.deepEqual(with3('t.session,"a\\")",k,d'), []);
});

test('compat: SubagentStop and the interrupt message', () => {
  const stop = 'let b=Bq(t.session,Pw(),k,d),r={...b,hook_event_name:"SubagentStop",stop_hook_active:!1,agent_id:g,agent_type:y};';
  assert.deepEqual(checks(stop).subagentStop(), []);
  assert.deepEqual(checks(stop.replace('agent_id:g,', '')).subagentStop(), ['SubagentStop: base input + agent_id']);
  assert.deepEqual(checks(stop.replace('b=Bq(t.session', 'b=Bq(t.other')).subagentStop(), ['SubagentStop: base input + agent_id']);

  const esc = 'var I="[Request interrupted by user]",J="[Request interrupted by user for tool use]";m={content:[{type:"text",text:f?J:I}]};';
  assert.deepEqual(checks(esc).interrupted(), []);
  assert.deepEqual(checks(esc.replace('text:f?J:I', 'text:I')).interrupted(), ['[Request interrupted by user] message']);
});

const META = 'Tp(a).replace(/\\.jsonl$/,".meta.json")';
const FILES =
  'function Sd(){return J(P(),S(),"subagents")}' +
  'function Tp(a){let d=Sd();return J(d,`agent-${a}.jsonl`)}' +
  'o={transcriptSubdir:r?`workflows/${r}`:void 0};' +
  `function Mp(a){return ${META}}`;
const METAF =
  'function Pm(a,b,c){return persistAgentMetadata(a,c)}' +
  'Pm(i,o,{agentType:t.agentType,...(d&&{description:d}),...(w&&{workflowPhase:w}),...{spawnDepth:s},requestShape:q,...(f&&{inWorkflowRun:!0})});' +
  'function Um(a,b,c){let p=Mp(a);return W(p,b,c)}' +
  'Um(K(t.id),{finished:!0},x);';
const ENDS =
  'm={content:[{type:"text",text:e}],isApiErrorMessage:!0,error:r};' +
  'function Ub({content:a,isMeta:b,toolEndsTurn:c,uuid:d}){return{type:"user",message:{role:"user",content:a},isMeta:b,toolEndsTurn:c,uuid:d}}' +
  'let et=r.endsTurn;out.push(Ub({content:z,isMeta:!1,toolEndsTurn:et,uuid:u}));' +
  'v={content:`<tool_use_error>InputValidationError: ${e}</tool_use_error>`,is_error:!0,tool_use_id:i}],toolUseResult:k};' +
  'v={content:`<tool_use_error>${e.message}</tool_use_error>`,is_error:!0,tool_use_id:i}],toolUseResult:`Error: ${e.message}`};';
const FINAL =
  'var SO="StructuredOutput";' +
  'T={name:SO,call(a){return{data:"ok",structured_output:a,endsTurn:!0}}};' +
  'H={name:"SubagentHandback",call(a){return{data:{success:!0,result:a},endsTurn:!0}}};';
const STOP = 'let b=Bq(t.session,Pw(),k,d),r={...b,hook_event_name:"SubagentStop",stop_hook_active:!1,agent_id:g,agent_type:y};';
const ESC = 'var I="[Request interrupted by user]",J2="[Request interrupted by user for tool use]";m={content:[{type:"text",text:f?J2:I}]};';
const BG =
  'r={status:"async_launched",agentId:a.agentId,description:d};' +
  'u={type:"user",origin:{kind:"task-notification"},message:{content:`<task-notification><task-id>${i}</task-id><status>${s}</status></task-notification>`}};' +
  'Um(K(t.id),{...(x&&{stoppedByUser:!0})},y);' +
  'function Wd(){let r=Xr();return J(r,Sx(),"workflows")}function Wf(a){return J(Wd(),`${a}.json`)}';
const PERM =
  'function Sh(e){if(Dx()&&(e===Rp))return Cd;switch(e){case Ob:return"Run a command on your computer"}return(e.split("__").pop()||e).replace(/_/g," ").replace(/\\b\\w/g,(r)=>r.toUpperCase())}' +
  'function Np(e,r,h){let k=setTimeout((o,A,y)=>{try{Sn(Vz(),{message:`Claude needs your permission to use ${o}`,notificationType:"permission_prompt"},{a:A}).catch(()=>{})}catch{}},Tq,e,r,h);return k.unref(),()=>clearTimeout(k)}' +
  'un=Np(Sh(o.name),y.storageV5,y.credentials);';
const ALL = FILES + METAF + ENDS + FINAL + HOOK + STOP + ESC + BG + PERM;
const NAMES = ['hookAgentId', 'subagentStop', 'files', 'metaFields', 'endMarkers', 'finalTools', 'interrupted', 'backgroundSignals', 'permissionPrompt'];
const MSG = 'permission_prompt message "…permission to use ${name}"';
const SHOWN = 'tool shown as the part after the last "__", "_" as a space, words capitalised';
const CALLED = 'the message names the tool as it is shown';

test('compat: files, meta fields, end markers and final tools', () => {
  for (const n of NAMES) assert.deepEqual(checks(ALL)[n](), [], n);
  // the workflows folder and a final tool's name can also come from a constant
  const viaConst = ALL.replace('`workflows/${r}`', '`${WF}/${r}`') + 'var WF="workflows";';
  assert.deepEqual(checks(viaConst).files(), []);
  assert.deepEqual(checks(ALL.replace('name:"SubagentHandback"', 'name:SH') + 'var SH="SubagentHandback";').finalTools(), []);
  // an arrow without parentheses; the tool's name from a deeper object
  assert.deepEqual(checks(ALL.replace('(r)=>r.toUpperCase()', 'r=>r.toUpperCase()').replace('Sh(o.name)', 'Sh(o.tool.name)')).permissionPrompt(), []);

  const cases: [string, string, string, string[], string?][] = [
    ['files', '"subagents"', '"other"', ['subagents folder', 'agent-<id>.jsonl in it', '.meta.json next to the .jsonl']],
    ['files', '`agent-${a}.jsonl`', '`agent-${a}.json`', ['agent-<id>.jsonl in it', '.meta.json next to the .jsonl']],
    ['files', '`workflows/${r}`', '`runs/${r}`', ['workflows/<run> sub-folder']],
    ['files', 'var WF="workflows";', 'var WF="runs";', ['workflows/<run> sub-folder'], viaConst],
    ['files', META, 'Tp(a)', ['.meta.json next to the .jsonl']],
    ['metaFields', 'persistAgentMetadata', 'saveIt', ['agentType … inWorkflowRun written at spawn']],
    ['metaFields', '{inWorkflowRun:!0}', '{inRun:!0}', ['agentType … inWorkflowRun written at spawn']],
    ['metaFields', '{finished:!0}', '{done:!0}', ['finished written to .meta.json']],
    ['metaFields', META, 'Tp(a)', ['finished written to .meta.json']],
    ['endMarkers', 'isApiErrorMessage:!0', 'isOther:!0', ['isApiErrorMessage']],
    ['endMarkers', 'isMeta:b,toolEndsTurn:c,uuid:d}}', 'isMeta:b,uuid:d}}', ['toolEndsTurn in the user message', 'toolEndsTurn from the tool result']],
    ['endMarkers', 'et=r.endsTurn', 'et=!1', ['toolEndsTurn from the tool result']],
    ['endMarkers', '`,is_error:!0,tool_use_id:i}],toolUseResult:k', '`,tool_use_id:i}],toolUseResult:k', ['is_error on turned-down tool calls']],
    ['endMarkers', '`,is_error:!0,tool_use_id:i}],toolUseResult:`', '`,tool_use_id:i}],toolUseResult:`', ['is_error on turned-down tool calls']],
    ['finalTools', 'structured_output:a,endsTurn:!0', 'structured_output:a', ['StructuredOutput']],
    ['finalTools', 'var SO="StructuredOutput"', 'var SO="Other"', ['StructuredOutput']],
    ['finalTools', 'result:a},endsTurn:!0', 'result:a}', ['SubagentHandback']],
    ['backgroundSignals', 'status:"async_launched"', 'status:"launched"', ['status:"async_launched",agentId:']],
    ['backgroundSignals', 'kind:"task-notification"', 'kind:"notice"', ['origin kind:"task-notification"']],
    ['backgroundSignals', '<task-id>', '<id>', ['<task-notification> with <task-id> and <status>']],
    ['backgroundSignals', 'stoppedByUser:!0', 'stopped:!0', ['stoppedByUser:!0 in the meta']],
    ['backgroundSignals', '"workflows")}', '"runs")}', ['workflows/<run>.json run file']],
    ['backgroundSignals', 'J(Wd(),`${a}.json`)', 'J(Wd(),`${a}.txt`)', ['workflows/<run>.json run file']],
    // the name is no longer last in the message, or the message is gone
    ['permissionPrompt', 'to use ${o}`', 'to use ${o} now`', [MSG, CALLED]],
    ['permissionPrompt', 'notificationType:"permission_prompt"', 'notificationType:"prompt"', [MSG, CALLED]],
    // another rule for the shown name: the whole name, "_" kept, nothing capitalised
    ['permissionPrompt', '.split("__").pop()', '.split("::").pop()', [SHOWN, CALLED]],
    ['permissionPrompt', '.replace(/_/g," ")', '', [SHOWN, CALLED]],
    ['permissionPrompt', '(r)=>r.toUpperCase()', '(r)=>r.toLowerCase()', [SHOWN, CALLED]],
    // the rule in a function of another argument
    ['permissionPrompt', 'function Sh(e){', 'function Sh(t){', [SHOWN, CALLED]],
    // the message given the name itself, or by another function
    ['permissionPrompt', 'Np(Sh(o.name)', 'Np(o.name', [CALLED]],
    ['permissionPrompt', 'un=Np(', 'un=xNp(', [CALLED]],
  ];
  for (const [n, from, to, want, text = ALL] of cases) {
    assert.ok(text.includes(from), from);
    assert.deepEqual(checks(text.replace(from, to))[n](), want, `${n}: ${from} → ${to}`);
  }
});

test('compat: a match on a window boundary is found once', () => {
  const isBuilders = (re: RegExp) => re.source.includes('hook_event_name:"(PreToolUse');
  const text = 'q'.repeat(37) + HOOK + 'q'.repeat(29);
  for (const window of [16, 61, 97, 1 << 20]) {
    const counts: number[] = [];
    const sub = checks(text, { window, trace: (re: RegExp, n: number) => isBuilders(re) && counts.push(n) });
    assert.deepEqual(sub.hookAgentId(), [], `window ${window}`);
    assert.deepEqual(counts, [3], `window ${window}`);
  }
  // windows after the first start 4 KiB early: every check still finds each match once, at its real offset
  const long = 'q'.repeat(5000) + ALL;
  for (let window = 4100; window < long.length + 50; window += 37) {
    const counts: number[] = [];
    const sub = checks(long, { window, overlap: 4000, trace: (re: RegExp, n: number) => isBuilders(re) && counts.push(n) });
    for (const n of NAMES) assert.deepEqual(sub[n](), [], `window ${window}: ${n}`);
    assert.deepEqual(counts, [3], `window ${window}`);
  }
});

test('compat: a lookbehind at the start of a window sees the text before it', () => {
  const filler = 'q'.repeat(6000);
  // the .meta.json replace starting right at a window start is found once
  const real = filler + FILES;
  const at = real.lastIndexOf(META);
  for (const window of [at - 1, at, at + 1]) {
    const counts: number[] = [];
    const sub = checks(real, { window, trace: (re: RegExp, n: number) => re.source.includes('meta') && counts.push(n) });
    assert.deepEqual(sub.files(), [], `window ${window}`);
    assert.deepEqual(counts, [1], `window ${window}`);
  }
  // xTp(…) is not a call of Tp: it stays rejected when a window starts between x and Tp
  const decoy = filler + FILES.replace(META, 'Tp(a)') + `;g=x${META};`;
  const tp = decoy.lastIndexOf(META);
  for (const window of [tp - 1, tp, tp + 1]) {
    assert.deepEqual(checks(decoy, { window }).files(), ['.meta.json next to the .jsonl'], `window ${window}`);
  }
});

test('compat: extension.js behind a loader is read, and a claude binary with compiled code passes on names only', () => {
  const { check, NAMES, NAMES_ONLY } = require(path.resolve(__dirname, '..', '..', 'scripts', 'compat-check.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-compat-'));
  try {
    const write = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    };
    write('package.json', JSON.stringify({ version: '9.9.9', main: './start.js', contributes: { commands: [{ command: 'claude-vscode.primaryEditor.open' }, { command: 'claude-vscode.editor.open' }] } }));
    write('start.js', "const file = path.join(__dirname, 'extension.js')");
    write('extension.js', 'viewType:"claudeVSCodePanel";case"/open":{let s=u.get("session")}');
    write('claude-code-settings.schema.json', JSON.stringify({ properties: { disableAllHooks: {}, hooks: { additionalProperties: {} } } }));
    // a string table of a compiled binary: every name, no code around them
    const names = new Set<string>(Object.values(NAMES as Record<string, string[]>).flat());
    for (const n of ['permission_prompt', 'elicitation_dialog', 'session_id', 'hook_event_name', 'transcript_path', 'tool_name', 'notification_type', '"custom-title"', 'customTitle', '"ai-title"', 'aiTitle', '"last-prompt"', 'lastPrompt', 'timestamp', 'gitBranch', 'isSidechain', 'backgroundTaskId', '<tool-use-id>', 'TaskStop', 'procStart', 'background_tasks']) names.add(n);
    write('resources/native-binary/claude', [...names].join(''));
    const byWhat = (r: { results: [string, string, unknown][] }) => new Map(r.results.map(([what, , missing]) => [what, missing]));
    let res = byWhat(check(dir));
    assert.deepEqual(res.get('tab type `claudeVSCodePanel`'), [], 'found in extension.js, not in the loader');
    assert.equal(res.get('`[Request interrupted by user` messages'), NAMES_ONLY);
    assert.equal(res.get('transcript markers `isApiErrorMessage`, `toolEndsTurn`, `is_error`'), NAMES_ONLY);
    // a name gone: that check fails, by name
    write('resources/native-binary/claude', [...names].filter((n) => n !== 'toolEndsTurn').join(''));
    res = byWhat(check(dir));
    assert.deepEqual(res.get('transcript markers `isApiErrorMessage`, `toolEndsTurn`, `is_error`'), ['name toolEndsTurn']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
