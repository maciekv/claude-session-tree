import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { hookSmokeTest } from '../core/diagnostics';
import { DEFAULT_GIT_BASH, findGitBash, hookEnv, whichGit, withSettingsEnv } from '../core/gitbash';
import * as hooks from '../core/hooks';
import { parseHookPayload } from '../core/status';

const SID = '11111111-2222-4333-8444-555555555555';
const win = process.platform === 'win32';

const files = (...list: string[]) => {
  const set = new Set(list.map((f) => f.toLowerCase()));
  return (f: string) => set.has(f.toLowerCase());
};

// ---------- finding Git Bash, as Claude Code does ----------

test('Git Bash: CLAUDE_CODE_GIT_BASH_PATH first, then the default folders, then the git on PATH', () => {
  const own = 'D:\\Tools\\Git\\bin\\bash.exe';
  const all = files(own, DEFAULT_GIT_BASH[0], DEFAULT_GIT_BASH[1], 'E:\\Git\\cmd\\git.exe', 'E:\\Git\\bin\\bash.exe');
  assert.deepEqual(findGitBash({ env: { CLAUDE_CODE_GIT_BASH_PATH: own }, exists: all }), { path: own, via: 'CLAUDE_CODE_GIT_BASH_PATH' });
  assert.deepEqual(findGitBash({ env: { claude_code_git_bash_path: own }, exists: all }).path, own, 'Windows reads its environment ignoring case');
  assert.deepEqual(findGitBash({ env: {}, exists: all }), { path: DEFAULT_GIT_BASH[0], via: 'default folder', ignored: undefined });
  assert.equal(findGitBash({ env: {}, exists: files(DEFAULT_GIT_BASH[1]) }).path, DEFAULT_GIT_BASH[1]);
  const viaPath = findGitBash({ env: { Path: 'C:\\Windows\\system32;E:\\Git\\cmd' }, exists: files('E:\\Git\\cmd\\git.exe', 'E:\\Git\\bin\\bash.exe') });
  assert.deepEqual(viaPath, { path: 'E:\\Git\\bin\\bash.exe', via: 'git on PATH', ignored: undefined });
  // a git without a bash.exe next to it (e.g. a shim): Claude Code finds nothing either
  assert.deepEqual(findGitBash({ env: { PATH: 'C:\\Users\\x\\scoop\\shims' }, exists: files('C:\\Users\\x\\scoop\\shims\\git.exe') }), { ignored: undefined });
  assert.deepEqual(findGitBash({ env: {}, exists: () => false }), { ignored: undefined });
});

test('Git Bash: a CLAUDE_CODE_GIT_BASH_PATH Claude Code would ignore is reported, and the search goes on', () => {
  for (const bad of ['D:\\Tools\\Git\\bin\\git.exe', 'bash.exe', 'Tools\\bash.exe', 'C:bash.exe', 'D:\\missing\\bash.exe', '\\\\server\\share\\bash.exe']) {
    const r = findGitBash({ env: { CLAUDE_CODE_GIT_BASH_PATH: bad }, exists: files(DEFAULT_GIT_BASH[0], 'D:\\Tools\\Git\\bin\\git.exe', '\\\\server\\share\\bash.exe') });
    assert.equal(r.ignored, bad, bad);
    assert.equal(r.path, DEFAULT_GIT_BASH[0], bad);
  }
  for (const ok of ['D:\\x\\sh.exe', 'D:/x/bash', 'd:\\X\\BASH.EXE']) {
    assert.equal(findGitBash({ env: { CLAUDE_CODE_GIT_BASH_PATH: ok }, exists: files(ok) }).path, ok, ok);
  }
});

test('git on PATH: PATHEXT, quoted folders; not from the start folder or a project tool folder', () => {
  const exists = files('C:\\proj\\git.exe', 'C:\\proj\\node_modules\\.bin\\git.cmd', 'C:\\venvs\\.venv\\Scripts\\git.exe', 'C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Tools\\git.cmd');
  const env = { PATH: 'C:\\proj;C:\\proj\\node_modules\\.bin;C:\\venvs\\.venv\\Scripts;"C:\\Program Files\\Git\\cmd";relative\\dir' };
  assert.equal(whichGit({ env, exists, cwd: 'C:\\proj' }), 'C:\\Program Files\\Git\\cmd\\git.exe');
  assert.equal(whichGit({ env: { PATH: 'C:\\Tools', PATHEXT: '.EXE;.CMD' }, exists }), 'C:\\Tools\\git.cmd');
  assert.equal(whichGit({ env: { PATH: 'C:\\Tools', PATHEXT: '.EXE' }, exists }), undefined);
});

test('settings env: a later source wins, whatever the case of the name; other values are kept', () => {
  const env = withSettingsEnv({ PATH: 'p', Claude_Code_Git_Bash_Path: 'from-process' }, { env: { CLAUDE_CODE_GIT_BASH_PATH: 'from-vscode' } }, { env: { CLAUDE_CODE_GIT_BASH_PATH: 'from-user', N: 1 } }, undefined, { env: [] });
  assert.deepEqual(env, { PATH: 'p', CLAUDE_CODE_GIT_BASH_PATH: 'from-user' });
});

test('hook environment: the folder of bash.exe first on PATH, under the name Windows uses', () => {
  assert.deepEqual(hookEnv('C:\\Program Files\\Git\\bin\\bash.exe', { Path: 'C:\\Windows' }), { Path: 'C:\\Program Files\\Git\\bin;C:\\Windows' });
  assert.deepEqual(hookEnv('C:\\Git\\bin\\bash.exe', {}), { PATH: 'C:\\Git\\bin' });
});

// ---------- settings.json entries ----------

test('our hook entries go on when they fail (a settings.json copied to Windows without Git Bash)', () => {
  const s: any = {};
  hooks.addOurHooks(s);
  for (const spec of hooks.HOOK_SPECS) assert.deepEqual(s.hooks[spec.event][0].hooks, [{ type: 'command', command: hooks.HOOK_COMMAND, timeout: 5, onFailure: 'continue' }], spec.event);
  // an older version's entries get it with the new command
  const old: any = { hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: ': session-tree-hook v2; exit 0 # session-tree/state', timeout: 5 }] }] } };
  hooks.upgradeOurHooks(old);
  assert.deepEqual(old.hooks.PreToolUse[0].hooks[0], { type: 'command', command: hooks.HOOK_COMMAND, timeout: 5, onFailure: 'continue' });
});

// ---------- the hook in Git Bash ----------

/** Git Bash's bash sets OSTYPE=msys; given in the environment, sh and bash on macOS / Linux keep it too. */
for (const shell of ['sh', 'bash', 'dash']) {
  const skip = win || spawnSync('which', [shell]).status !== 0;
  test(`hook command (${shell}): in Git Bash, ~/.claude is in USERPROFILE, whatever HOME is`, { skip }, () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'st-profile-'));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'st-home-'));
    const input = JSON.stringify({ session_id: SID, hook_event_name: 'Stop' });
    const run = (env: Record<string, string>) => spawnSync(shell, ['-c', hooks.HOOK_COMMAND], { input, env: { PATH: process.env.PATH!, ...env } });
    const under = (dir: string) => path.join(dir, '.claude', 'session-tree', 'state', `${SID}.json`);
    assert.equal(run({ OSTYPE: 'msys', HOME: home, USERPROFILE: profile }).status, 0);
    assert.ok(fs.existsSync(under(profile)) && !fs.existsSync(under(home)));
    fs.rmSync(path.join(profile, '.claude'), { recursive: true });
    // elsewhere (macOS, Linux, WSL with USERPROFILE passed in): HOME
    assert.equal(run({ OSTYPE: 'linux-gnu', HOME: home, USERPROFILE: profile }).status, 0);
    assert.ok(fs.existsSync(under(home)) && !fs.existsSync(under(profile)));
    // CLAUDE_CONFIG_DIR always wins
    const config = fs.mkdtempSync(path.join(os.tmpdir(), 'st-config-'));
    assert.equal(run({ OSTYPE: 'msys', HOME: home, USERPROFILE: profile, CLAUDE_CONFIG_DIR: config }).status, 0);
    assert.ok(fs.existsSync(path.join(config, 'session-tree', 'state', `${SID}.json`)));
    assert.ok(!fs.existsSync(path.join(profile, '.claude')));
  });
}

test('hook command: no "session_id" key, or a value that is not a plain id — nothing is written', () => {
  const shell = win ? findGitBash({ env: process.env, exists: (f) => fs.existsSync(f) }).path : 'sh';
  if (!shell) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-bad-'));
  const env = { ...(win ? hookEnv(shell, process.env) : process.env), CLAUDE_CONFIG_DIR: dir };
  const inputs = [
    'a'.repeat(20_000), // the whole input would be taken for an id if the key were not looked for
    'x',
    '"'.repeat(9000),
    JSON.stringify({ x: 'y'.repeat(9000), session_id: SID }), // the key only after the first 8 KB
    JSON.stringify({ session_id: 'a b', hook_event_name: 'Stop' }),
    JSON.stringify({ session_id: '', hook_event_name: 'Stop', tool_input: { session_id: SID } }),
    JSON.stringify({ session_id: SID, agent_id: '../x', hook_event_name: 'PreToolUse' }),
  ];
  for (const input of inputs) {
    const r: SpawnSyncReturns<Buffer> = spawnSync(shell, ['-c', hooks.HOOK_COMMAND], { input, env });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.length + r.stderr.length, 0);
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

/**
 * On the Windows runner: the hook run exactly as Claude Code runs it — Git Bash's bin\bash.exe
 * with its folder first on PATH, the Windows environment (no MSYS PATH, HOME not set), a profile
 * folder with a space and Polish letters — and timed, since it runs before and after every tool call.
 */
test('Windows: the hook in Git Bash as Claude Code starts it — profile folders with spaces and Polish letters, timing', { skip: !win }, () => {
  const bash = findGitBash({ env: process.env, exists: (f) => fs.existsSync(f) }).path;
  assert.ok(bash, 'Git Bash on the runner');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-win-'));
  const profile = path.join(root, 'Łukasz Żółć');
  fs.mkdirSync(profile);
  const sys = process.env.SystemRoot ?? 'C:\\Windows';
  const env: Record<string, string> = {
    PATH: `${path.dirname(bash!)};${sys}\\system32;${sys}`,
    USERPROFILE: profile,
    SystemRoot: sys,
    TEMP: process.env.TEMP ?? root,
    TMP: process.env.TMP ?? root,
  };
  const run = (input: string): SpawnSyncReturns<Buffer> & { ms: number } => {
    const t0 = process.hrtime.bigint();
    const r = spawnSync(bash!, ['-c', hooks.HOOK_COMMAND], { input, env, timeout: 15_000, windowsHide: true });
    return { ...r, ms: Number(process.hrtime.bigint() - t0) / 1e6 };
  };
  const state = path.join(profile, '.claude', 'session-tree', 'state');
  const ev = (event: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ session_id: SID, transcript_path: `${profile}\\.claude\\projects\\C--app\\${SID}.jsonl`, cwd: 'C:\\app', hook_event_name: event, ...extra });

  const first = run(ev('UserPromptSubmit'));
  assert.equal(first.status, 0, first.stderr.toString());
  assert.equal(first.stdout.length + first.stderr.length, 0);
  assert.equal(parseHookPayload(fs.readFileSync(path.join(state, `${SID}.json`), 'utf8'), 0)!.event, 'UserPromptSubmit');

  // a sub-agent, its question, the clean-up when it ends, the Notification check (find, head)
  for (const input of [
    JSON.stringify({ session_id: SID, agent_id: 'a1b2', agent_type: 'Explore', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: {} }),
    ev('Notification', { notification_type: 'permission_prompt', message: 'x' }),
    JSON.stringify({ session_id: SID, agent_id: 'a1b2', agent_type: 'Explore', hook_event_name: 'SubagentStop' }),
  ]) {
    const r = run(input);
    assert.equal(r.status, 0, r.stderr.toString());
    assert.equal(r.stdout.length + r.stderr.length, 0, r.stderr.toString());
  }
  assert.deepEqual(fs.readdirSync(path.join(state, `${SID}.agents`)).sort(), ['a1b2.ask', 'a1b2.json']);
  assert.equal(parseHookPayload(fs.readFileSync(path.join(state, `${SID}.json`), 'utf8'), 0)!.event, 'UserPromptSubmit', "the agent's Notification stays out");

  // what a tool call costs: PreToolUse + PostToolUse, the latter with a big response
  const times: number[] = [];
  const big = 'żółć '.repeat(50_000);
  for (let i = 0; i < 10; i++) {
    for (const input of [ev('PreToolUse', { tool_name: 'Read', tool_input: { file_path: 'C:\\app\\a.ts' } }), ev('PostToolUse', { tool_name: 'Read', tool_input: {}, tool_response: big })]) {
      const r = run(input);
      assert.equal(r.status, 0, r.stderr.toString());
      times.push(r.ms);
    }
  }
  times.sort((a, b) => a - b);
  const median = times[times.length >> 1];
  console.log(`hook in Git Bash (${bash}): median ${median.toFixed(0)} ms, max ${times[times.length - 1].toFixed(0)} ms over ${times.length} events`);
  assert.deepEqual(fs.readdirSync(state).filter((n) => n.endsWith('.tmp')), []);

  // and what Check Setup reports
  const smoke = hookSmokeTest(hooks.HOOK_COMMAND, bash!);
  assert.ok(smoke.ok, smoke.error);
});
