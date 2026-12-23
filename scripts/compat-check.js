#!/usr/bin/env node
/*
 * Does the current Claude Code for VS Code still have everything this extension relies on?
 * None of it is a public API (command ids, the tab type, transcript line types, hook payloads),
 * so CI runs this every week against the latest version from the Marketplace.
 *
 *   node scripts/compat-check.js              newest installed anthropic.claude-code-* in ~/.vscode/extensions
 *   node scripts/compat-check.js <dir>        an unpacked extension (the folder with package.json)
 *   node scripts/compat-check.js --download   the latest linux-x64 build from the Marketplace
 *
 * Needs `npm run compile` first (reads the hook events from out/core/hooks.js).
 * Exit code 1 when something is missing; a Markdown table goes to $GITHUB_STEP_SUMMARY in CI.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { HOOK_SPECS } = require(path.join(ROOT, 'out', 'core', 'hooks.js'));

async function download() {
  const res = await fetch('https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json;api-version=7.2-preview.1' },
    // flags: versions + files + asset URI + latest version only
    body: JSON.stringify({ filters: [{ criteria: [{ filterType: 7, value: 'anthropic.claude-code' }], pageSize: 1 }], flags: 914 }),
  });
  if (!res.ok) throw new Error(`Marketplace query: HTTP ${res.status}`);
  const ext = (await res.json()).results?.[0]?.extensions?.[0];
  const version = ext?.versions?.find((v) => v.targetPlatform === 'linux-x64');
  if (!version) throw new Error('Marketplace: no linux-x64 build of anthropic.claude-code');
  const url = `${version.assetUri}/Microsoft.VisualStudio.Services.VSIXPackage`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-code-'));
  const vsix = path.join(tmp, 'claude-code.vsix');
  const pkg = await fetch(url);
  if (!pkg.ok) throw new Error(`download: HTTP ${pkg.status}`);
  fs.writeFileSync(vsix, Buffer.from(await pkg.arrayBuffer()));
  execFileSync('unzip', ['-q', vsix, 'extension/*', '-d', tmp]);
  return path.join(tmp, 'extension');
}

function newestInstalled() {
  const dir = path.join(os.homedir(), '.vscode', 'extensions');
  const found = fs
    .readdirSync(dir)
    .filter((d) => d.startsWith('anthropic.claude-code-'))
    .map((d) => path.join(dir, d))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  if (!found.length) throw new Error(`no anthropic.claude-code-* in ${dir}`);
  return found[0];
}

/**
 * The arguments of a call, from the text between its parentheses. Commas inside brackets and
 * strings do not split it. null when the text is not one whole argument list (it closes early,
 * leaves a bracket or string open, or ends a statement).
 */
function topLevelArgs(text) {
  const args = [];
  let depth = 0;
  let quote = '';
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'" || c === '`') quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) {
      if (--depth < 0) return null;
    } else if (c === ';' && depth === 0) return null;
    else if (c === ',' && depth === 0) {
      args.push(text.slice(from, i).trim());
      from = i + 1;
    }
  }
  if (depth || quote) return null;
  const last = text.slice(from).trim();
  return last || args.length ? [...args, last] : [];
}

/**
 * Sub-agents, transcript ends and the permission notification, checked in the code of the bundled
 * CLI (minified JS inside the binary, read as latin1) that produces what the extension reads — the
 * bare words occur hundreds of times elsewhere, so finding them proves nothing. Minified names change
 * every release: they are matched as [\w$]+, captured and followed from one regex to the next; gaps
 * are bounded.
 * Each check returns the missing pieces ([] = ok). `trace(regex, matches)` sees every search.
 */
function subAgentChecks(cli, { trace, window = 256 * 2 ** 20, overlap = 2 ** 20 } = {}) {
  // A V8 string holds at most ~512 MiB and the binary grows, so it is read in windows. Each one
  // starts 4 KiB early (lookbehinds see what precedes it) and ends 1 MiB late (far more than any
  // match is long); a match is kept by the window it starts in.
  const lead = 4096;
  let windows;
  const texts = () =>
    (windows ??= Array.from({ length: Math.max(1, Math.ceil(cli.length / window)) }, (_, i) => {
      const from = Math.max(0, i * window - lead);
      return { from, start: i * window - from, text: cli.toString('latin1', from, Math.min(cli.length, (i + 1) * window + overlap)) };
    }));
  const all = (regex) => {
    const g = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
    const found = [];
    let end = 0;
    for (const { from, start, text } of texts()) {
      g.lastIndex = Math.max(start, end - from); // the lead is only looked back at; skip a match already kept
      for (let m; (m = g.exec(text)) && m.index < start + window; ) {
        if (!m[0]) g.lastIndex++;
        m.index += from;
        end = m.index + m[0].length;
        found.push(m);
      }
    }
    trace?.(regex, found.length);
    return found;
  };
  const has = (regex) => all(regex).length > 0;
  /** re`…${x}…`: a regex; a captured minified name in it matches literally, anything else is regex source. */
  const re = (parts, ...xs) => new RegExp(String.raw(parts, ...xs.map((x) => (/^[\w$]+$/.test(x) ? x.replace(/[$]/g, '\\$') : x))));
  /** The text just before a match (regexes ending in $ look back from it without a slow lookbehind). */
  const before = (m, n) => cli.toString('latin1', Math.max(0, m.index - n), m.index);
  /** Names of the constants holding a string: X="value" */
  const constNames = (value) =>
    all(new RegExp(`="${value.replace(/[[\]]/g, '\\$&')}"[,;]`))
      .map((m) => /(?<![\w$])([\w$]+)$/.exec(before(m, 64))?.[1])
      .filter(Boolean);
  const missing = (pieces) => pieces.filter(([, ok]) => !ok).map(([what]) => what);
  const META = String.raw`\.replace\(/\\\.jsonl\$/,"\.meta\.json"\)`;

  return {
    // The hook cuts a payload at its first "tool_input" and looks for agent_id before it.
    hookAgentId() {
      // {...base(…),hook_event_name:"PreToolUse",…}: each event needs such a builder, and every one of
      // them must carry agent_id — a single one without it sends that event's sub-agent payloads to
      // the session's own file. Its base is the {...x( whose argument list closes right at the ")".
      const builders = all(/\),hook_event_name:"(PreToolUse|PostToolUse|PermissionRequest)"[,}]/).map((m) => {
        const back = before(m, 2000);
        for (const h of back.matchAll(/\{\.\.\.([\w$]+)\(/g)) {
          const args = topLevelArgs(back.slice(h.index + h[0].length));
          if (args) return { event: m[1], base: h[1], args };
        }
        return { event: m[1] };
      });
      // the base input: session_id first (the hook keeps 8 KB), then the sub-agent's agent_id, taken
      // from one of the function's parameters. Minified names repeat across modules: any match will do.
      const agentAt = new Map();
      const agentParams = (name) => {
        if (!agentAt.has(name)) {
          const defs = all(re`function ${name}\(([\w$,]*)\)\{(?:(?!function )[\s\S]){0,2000}?return\{session_id:[^,]{1,80}[^;]{0,300}?,agent_id:([\w$]+)\?\.agentId[,}]`);
          agentAt.set(name, defs.map((d) => d[1].split(',').indexOf(d[2])).filter((at) => at >= 0));
        }
        return agentAt.get(name);
      };
      // void 0 / null / {} pass no agent; an object literal must name agentId or spread something in
      const passesAgent = (arg) => arg !== undefined && !/^(?:void 0|null|undefined)$/.test(arg) && (!arg.startsWith('{') || /agentId|\.\.\./.test(arg));
      const ok = (b) => b.base !== undefined && agentParams(b.base).some((at) => passesAgent(b.args[at]));
      return missing(
        ['PreToolUse', 'PostToolUse', 'PermissionRequest'].map((e) => {
          const of = builders.filter((b) => b.event === e);
          return [`${e}: base input with agent_id before tool_input`, of.length && of.every(ok)];
        }),
      );
    },

    subagentStop() {
      // b=base(ctx.session,…), … {...b,hook_event_name:"SubagentStop",…,agent_id:id,…}
      const ok = all(/\{\.\.\.([\w$]+),hook_event_name:"SubagentStop",[^;]{0,200}?(?<![\w$])agent_id:[\w$]+[,}]/).some((m) =>
        re`(?<![\w$])${m[1]}=[\w$]+\([\w$]+\.session,[^;]{0,120}$`.test(before(m, 300)),
      );
      return missing([['SubagentStop: base input + agent_id', ok]]);
    },

    files() {
      // <project>/<session>/subagents
      const dirs = all(/function ([\w$]+)\(\)\{return [\w$]+\([\w$]+\(\),[\w$]+\(\),"subagents"\)\}/).map((m) => m[1]);
      // agent-<id>.jsonl in it, or in a sub-folder of it set per agent
      const transcripts = dirs.flatMap((d) =>
        all(re`function ([\w$]+)\(([\w$]+)\)\{[^}]{0,300}?(?<![\w$])${d}\(\)[^}]{0,200}?return [\w$]+\([\w$]+,\`agent-\$\{\2\}\.jsonl\`\)\}`).map((m) => m[1]),
      );
      // the sub-folder of a workflow agent: workflows/<run>
      const workflows = all(/transcriptSubdir:[\w$]+\?`(?:workflows|\$\{([\w$]+)\})\/\$\{[\w$]+\}`:void 0/).some(
        (m) => m[1] === undefined || constNames('workflows').includes(m[1]),
      );
      // agent-<id>.meta.json: the transcript path with .jsonl → .meta.json
      const meta = transcripts.some((t) => has(re`(?<![\w$.])${t}\([\w$]+\)${META}`));
      return missing([
        ['subagents folder', dirs.length],
        ['agent-<id>.jsonl in it', transcripts.length],
        ['workflows/<run> sub-folder', workflows],
        ['.meta.json next to the .jsonl', meta],
      ]);
    },

    metaFields() {
      // spawn: persist(id, …, {agentType, …description, …workflowPhase, …spawnDepth, requestShape, …inWorkflowRun})
      const spawn = all(
        /\{agentType:[\w$]+\.agentType,[^;]{0,1500}?\{description:[\w$]+\}[^;]{0,300}?\{workflowPhase:[\w$]+\}[^;]{0,600}?\{spawnDepth:[^;{}]{0,80}\},requestShape:[\w$]+,[^;]{0,800}?\{inWorkflowRun:!0\}/,
      )
        .map((m) => /(?<![\w$])([\w$]+)\([\w$]+,[\w$]+,$/.exec(before(m, 80))?.[1])
        .filter(Boolean)
        .some((name) => has(re`function ${name}\([\w$,]*\)\{(?:(?!function )[\s\S]){0,3000}?persistAgentMetadata`));
      // the end: update(id, {finished:!0}, …), update = write to the .meta.json of that id
      const finished = all(/\([\w$]+\([\w$.]+\),\{finished:!0\},/)
        .map((m) => /(?<![\w$])([\w$]+)$/.exec(before(m, 64))?.[1])
        .filter(Boolean)
        .some((update) =>
          all(re`function ${update}\(([\w$]+)[,)][^}]{0,120}?=([\w$]+)\(\1\)[;,]`).some((m) => has(re`function ${m[2]}\(([\w$]+)\)\{return [\w$]+\(\1\)${META}\}`)),
        );
      return missing([
        ['agentType … inWorkflowRun written at spawn', spawn],
        ['finished written to .meta.json', finished],
      ]);
    },

    endMarkers() {
      // the assistant message made up for an API error
      const apiError = has(/\{content:\[\{type:"text",text:[^\]]{0,80}\}\],isApiErrorMessage:!0,/);
      // the user-message builder writes toolEndsTurn into {type:"user",…}
      const builders = all(
        /function ([\w$]+)\(\{content:[\w$]+,[^{}]{0,3000}?toolEndsTurn:([\w$]+),[^{}]{0,1500}\}\)\{(?:(?!function )[\s\S]){0,1500}?return\{type:"user",message:\{role:"user",(?:(?!function )[\s\S]){0,4000}?toolEndsTurn:\2[,}]/,
      ).map((m) => m[1]);
      // … and the tool runner gives it the tool's own {endsTurn}
      const endsTurn = builders.some((b) =>
        all(re`(?<![\w$]|function )${b}\(\{content:[\w$]+,[^;]{0,1500}?toolEndsTurn:([\w$]+),`).some((m) => re`(?<![\w$])${m[1]}=[\w$]+\.endsTurn[,;]`.test(before(m, 8000))),
      );
      // a final tool call that is turned down (input schema, validateInput) gets a tool_result with is_error
      const rejected =
        has(/content:`<tool_use_error>InputValidationError: \$\{[\w$]+\}<\/tool_use_error>`,is_error:!0,tool_use_id:[\w$]+\}\],toolUseResult:/) &&
        has(/content:`<tool_use_error>\$\{([\w$]+)\.message\}<\/tool_use_error>`,is_error:!0,tool_use_id:[\w$]+\}\],toolUseResult:`Error: \$\{\1\.message\}`/);
      return missing([
        ['isApiErrorMessage', apiError],
        ['toolEndsTurn in the user message', builders.length],
        ['toolEndsTurn from the tool result', endsTurn],
        ['is_error on turned-down tool calls', rejected],
      ]);
    },

    finalTools() {
      // name:X (X="…") …{…,endsTurn:!0} in the same tool definition
      const tool = (name, result) =>
        all(new RegExp(String.raw`name:([\w$]+|"${name}"),(?:(?!name:)[\s\S]){0,4000}?${result}`)).some(
          (m) => m[1] === `"${name}"` || constNames(name).includes(m[1]),
        );
      return missing([
        ['StructuredOutput', tool('StructuredOutput', String.raw`structured_output:[\w$]+,endsTurn:!0\}`)],
        ['SubagentHandback', tool('SubagentHandback', String.raw`\{data:\{success:!0,[^}]{0,80}\},[^;]{0,60}?endsTurn:!0\}`)],
      ]);
    },

    backgroundSignals() {
      // the tool result of an Agent call that went to the background, the task notification added
      // to the session (its origin and tags), stoppedByUser in the meta, and the run file
      // <session>/workflows/<run>.json written when a workflow run ends
      const runDirs = all(/function ([\w$]+)\(\)\{[^{}]{0,200}?return [\w$]+\([\w$]+,[\w$]+\(\),"workflows"\)\}/g).map((m) => m[1]);
      const runFile = runDirs.some((f) => has(re`\{return [\w$]+\(${f}\(\),\`\$\{[\w$]+\}\.json\`\)\}`));
      return missing([
        ['status:"async_launched",agentId:', has(/status:"async_launched",agentId:/)],
        ['origin kind:"task-notification"', has(/kind:"task-notification"/)],
        ['<task-notification> with <task-id> and <status>', has(/<task-notification>/) && has(/<task-id>/) && has(/<status>/)],
        ['stoppedByUser:!0 in the meta', has(/stoppedByUser:!0/)],
        ['workflows/<run>.json run file', runFile],
      ]);
    },

    interrupted() {
      // the text of the user message written on Esc: either constant
      const a = constNames('[Request interrupted by user]');
      const b = constNames('[Request interrupted by user for tool use]');
      const ok = a.some((x) => b.some((y) => has(re`content:\[\{type:"text",text:[\w$]+\?(?:${x}:${y}|${y}:${x})\}\]`)));
      return missing([['[Request interrupted by user] message', ok]]);
    },

    permissionPrompt() {
      // The notification a few seconds into a permission prompt names the tool as Claude Code shows
      // it to people; promptToolNames in src/core/agents.ts follows that rule (the part after the
      // last "__", "_" as a space, each word capitalised: "Click", "Get Issue") to keep the line of
      // the request it is about. A function F(e){…return(e.split("__").pop()||e).replace(…)}…
      const shown = all(/return\(([\w$]+)\.split\("__"\)\.pop\(\)\|\|\1\)\.replace\(\/_\/g," "\)\.replace\(\/\\b\\w\/g,\(?([\w$]+)\)?=>\2\.toUpperCase\(\)\)\}/g)
        .map((m) => {
          const head = [...before(m, 1000).matchAll(/function ([\w$]+)\(([\w$]+)\)\{/g)].pop();
          return head?.[2] === m[1] ? head[1] : undefined;
        })
        .filter(Boolean);
      // …a function N(…) that sends `Claude needs your permission to use ${name}` (the name last)…
      const notify = all(/message:`Claude needs your permission to use \$\{[\w$]+\}`,notificationType:"permission_prompt"/g)
        .map((m) => [...before(m, 600).matchAll(/function ([\w$]+)\(/g)].pop()?.[1])
        .filter(Boolean);
      // …called as N(F(tool.name), …)
      const called = notify.some((n) => shown.some((f) => all(re`${n}\(${f}\([\w$.]+\.name\)`).some((m) => !/[\w$.]$/.test(before(m, 1)))));
      return missing([
        ['permission_prompt message "…permission to use ${name}"', notify.length > 0],
        ['tool shown as the part after the last "__", "_" as a space, words capitalised', shown.length > 0],
        ['the message names the tool as it is shown', called],
      ]);
    },
  };
}

function check(dir) {
  const read = (rel) => fs.readFileSync(path.join(dir, rel));
  const pkg = JSON.parse(read('package.json'));
  // the code: pkg.main, and extension.js behind a loader (2.1.353: start.js runs it from what V8 compiled)
  const mainRel = pkg.main ? pkg.main.replace(/^\.\//, '') : 'extension.js';
  const extJs = [mainRel, ...(mainRel !== 'extension.js' && fs.existsSync(path.join(dir, 'extension.js')) ? ['extension.js'] : [])]
    .map((rel) => read(rel).toString('latin1'))
    .join('\n');
  const schema = JSON.parse(read('claude-code-settings.schema.json'));
  const cliRel = ['resources/native-binary/claude', 'resources/native-binary/claude.exe'].find((r) => fs.existsSync(path.join(dir, r)));
  const cli = cliRel ? read(cliRel) : Buffer.alloc(0);
  const inCli = (...strings) => strings.filter((s) => cli.indexOf(s) < 0);
  const sub = subAgentChecks(cli);
  /**
   * A claude binary that carries its code compiled (bytecode, 2.1.353 on) and not as source: the
   * shape of that code cannot be read, only the names and texts it uses. A check whose code pattern
   * is not found then passes as "names only" when every name it relies on is there.
   */
  const sourceless = cli.length > 0 && cli.indexOf('hook_event_name:"') < 0;
  const viaNames = (key, missing) => {
    if (!missing.length || !sourceless) return missing;
    const gone = NAMES[key].filter((n) => cli.indexOf(n) < 0);
    return gone.length ? gone.map((n) => `name ${n}`) : NAMES_ONLY;
  };
  const commands = new Set((pkg.contributes?.commands ?? []).map((c) => c.command));
  const hookEvents = new Set(schema.properties?.hooks?.propertyNames?.enum ?? []);

  /** [what we rely on, where it is used, missing pieces ([] = ok)] */
  const results = [
    ['command `claude-vscode.primaryEditor.open`', 'opening / focusing a session', commands.has('claude-vscode.primaryEditor.open') ? [] : ['command']],
    ['command `claude-vscode.editor.open`', 'New Claude Session, Open to the Side', commands.has('claude-vscode.editor.open') ? [] : ['command']],
    ['command `claude-vscode.renameSessionTab`', 'Rename… of a session open in a tab', commands.has('claude-vscode.renameSessionTab') ? [] : ['command']],
    ['command `claude-vscode.terminal.open` with claude arguments', 'Open in Terminal', commands.has('claude-vscode.terminal.open') ? (/"claude-vscode\.terminal\.open",\(\w+,\w+,\w+,\w+\)=>/.test(extJs) ? [] : ['its arguments']) : ['command']],
    ['side file `custom-title.json` of a custom title', 'titles', extJs.includes('custom-title.json') ? [] : ['custom-title.json']],
    ['tab type `claudeVSCodePanel`', 'which sessions are open, "seen"', extJs.includes('claudeVSCodePanel') ? [] : ['viewType']],
    ['URI `/open?session=`', 'fallback for opening', /case"\/open"[\s\S]{0,400}get\("session"\)/.test(extJs) ? [] : ['/open handler']],
    ['hook events in settings schema', 'live status', HOOK_SPECS.map((s) => s.event).filter((e) => !hookEvents.has(e))],
    ['setting `disableAllHooks`', 'Check Setup', schema.properties?.disableAllHooks ? [] : ['disableAllHooks']],
    ['Notification types', 'waiting for you', inCli('permission_prompt', 'elicitation_dialog')],
    ['permission notification names the tool as Claude Code shows it ("Click")', 'the line of a waiting session', viaNames('permissionPrompt', sub.permissionPrompt())],
    ['hook payload fields', 'live status', inCli('session_id', 'hook_event_name', 'transcript_path', 'tool_name', 'notification_type')],
    ['transcript title lines', 'titles, Rename…', inCli('"custom-title"', 'customTitle', '"ai-title"', 'aiTitle', '"last-prompt"', 'lastPrompt')],
    ['transcript message fields', 'last activity, branch, sub-agents', inCli('timestamp', 'gitBranch', 'isSidechain')],
    ['`[Request interrupted by user` messages', 'interrupted = idle', viaNames('interrupted', sub.interrupted())],
    ['sub-agent hook payloads: `agent_id` before `tool_input`', 'sub-agent live status', viaNames('hookAgentId', sub.hookAgentId())],
    ['`SubagentStop` payload with `agent_id`', 'sub-agent ended', viaNames('subagentStop', sub.subagentStop())],
    ['files `subagents/[workflows/<run>/]agent-<id>.jsonl` and `.meta.json`', 'sub-agents under the session', viaNames('files', sub.files())],
    ['meta fields agentType, description, workflowPhase, spawnDepth, requestShape, inWorkflowRun, finished', 'sub-agent type, phase, background, ended', viaNames('metaFields', sub.metaFields())],
    ['transcript markers `isApiErrorMessage`, `toolEndsTurn`, `is_error`', 'last reply, sub-agent ended', viaNames('endMarkers', sub.endMarkers())],
    ['final tools `StructuredOutput`, `SubagentHandback` end the turn', 'sub-agent ended', viaNames('finalTools', sub.finalTools())],
    ['background agents: `async_launched`, task notifications, `stoppedByUser`, workflow run file', 'sub-agent ended, moved to the background', viaNames('backgroundSignals', sub.backgroundSignals())],
    ['background tasks: `backgroundTaskId`, `<tool-use-id>` in task notifications, `TaskStop`, the registry of processes (`procStart`)', 'tasks in the background under the session', inCli('backgroundTaskId', '<tool-use-id>', 'TaskStop', 'procStart')],
    ['Stop hook lists `background_tasks`', 'tasks in the background under the session', inCli('background_tasks')],
  ];
  if (!cliRel) results.push(['bundled `claude` binary', 'transcript / hook checks', ['resources/native-binary/claude']]);
  return { version: pkg.version, results };
}

/** What each code check relies on, by name: looked for where the code cannot be read (bytecode). */
const NAMES = {
  hookAgentId: ['agent_id', 'tool_input', 'hook_event_name', 'PreToolUse', 'PostToolUse', 'PermissionRequest'],
  subagentStop: ['SubagentStop', 'agent_id', 'agent_transcript_path'],
  files: ['subagents', 'workflows', '.meta.json', 'agent-', '.jsonl'],
  metaFields: ['agentType', 'workflowPhase', 'spawnDepth', 'requestShape', 'inWorkflowRun', 'finished', 'persistAgentMetadata'],
  endMarkers: ['isApiErrorMessage', 'toolEndsTurn', 'is_error', 'endsTurn'],
  finalTools: ['StructuredOutput', 'SubagentHandback', 'endsTurn'],
  backgroundSignals: ['async_launched', 'task-notification', '<task-notification>', '<task-id>', '<status>', 'stoppedByUser'],
  interrupted: ['[Request interrupted by user]', '[Request interrupted by user for tool use]'],
  permissionPrompt: ['Claude needs your permission to use', 'permission_prompt'],
};
/** A check passed on names alone (the code is compiled: its shape cannot be checked). */
const NAMES_ONLY = 'names';
const failedOf = (missing) => Array.isArray(missing) && missing.length > 0;

async function main() {
  const arg = process.argv[2];
  const downloaded = arg === '--download';
  const dir = downloaded ? await download() : arg ? path.resolve(arg) : newestInstalled();
  let checked;
  try {
    checked = check(dir);
  } finally {
    if (downloaded) fs.rmSync(path.dirname(dir), { recursive: true, force: true }); // ~600 MB unpacked
  }
  const { version, results } = checked;
  const failed = results.filter(([, , missing]) => failedOf(missing));
  const namesOnly = results.filter(([, , missing]) => missing === NAMES_ONLY).length;

  console.log(`Claude Code for VS Code ${version} (${dir.replace(os.homedir(), '~')})\n`);
  for (const [what, usedFor, missing] of results) {
    const mark = missing === NAMES_ONLY ? '~' : failedOf(missing) ? '✗' : '✓';
    console.log(`${mark} ${what.replace(/`/g, '')} — ${usedFor}${failedOf(missing) ? `  MISSING: ${missing.join(', ')}` : missing === NAMES_ONLY ? '  (names only)' : ''}`);
  }
  if (namesOnly) console.log(`\n~ ${namesOnly} check(s) by names only: this claude binary carries its code compiled, so the shape of the code cannot be read — the names and texts it relies on are there.`);
  console.log(failed.length ? `\n${failed.length} check(s) failed.` : '\nAll good.');

  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = results.map(([what, usedFor, missing]) => `| ${missing === NAMES_ONLY ? '🟡 names only' : failedOf(missing) ? '❌' : '✅'} | ${what} | ${usedFor} | ${failedOf(missing) ? missing.map((m) => `\`${m}\``).join(', ') : ''} |`);
    const md = [`### Claude Code for VS Code ${version}`, '', '| | Relied on | Used for | Missing |', '|---|---|---|---|', ...rows, ''].join('\n');
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  }
  process.exit(failed.length ? 1 : 0);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { check, subAgentChecks, topLevelArgs, NAMES, NAMES_ONLY };
