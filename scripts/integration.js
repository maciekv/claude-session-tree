#!/usr/bin/env node
/* Runs out/integration/index.js inside a throw-away VS Code instance with fake Claude data. */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAC_CODE = '/Applications/Visual Studio Code.app/Contents/MacOS/Code';

/** VSCODE_BIN, the installed VS Code on macOS, or a downloaded one (VSCODE_VERSION, default stable — e.g. in CI). */
async function codeBinary() {
  if (process.env.VSCODE_BIN) return process.env.VSCODE_BIN;
  if (process.platform === 'darwin' && !process.env.VSCODE_VERSION && fs.existsSync(MAC_CODE)) return MAC_CODE;
  const { downloadAndUnzipVSCode } = require('@vscode/test-electron');
  return downloadAndUnzipVSCode(process.env.VSCODE_VERSION || 'stable');
}
const root = path.resolve(__dirname, '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'st-int-')));
const ws = path.join(tmp, 'workspace');
const claude = path.join(tmp, 'claude');
const proj = path.join(claude, 'projects', ws.replace(/[^a-zA-Z0-9]/g, '-'));
const state = path.join(claude, 'session-tree', 'state');
for (const d of [ws, proj, state]) fs.mkdirSync(d, { recursive: true });

const now = Date.now();
const id = (n) => `aaaaaaaa-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const sessions = [
  { n: 1, title: 'Session A', event: 'PreToolUse', tool: 'Bash' },
  { n: 2, title: 'Session B', event: 'PermissionRequest', tool: 'Bash' },
  { n: 3, title: 'Session C', event: 'Stop' },
  { n: 4, title: 'Session D', old: true },
  { n: 5, title: 'Session I', event: 'PreToolUse', tool: 'Bash', interrupted: true },
  { n: 6, title: 'Session S', event: 'PreToolUse', tool: 'Bash', staleMin: 20 },
];
for (const s of sessions) {
  const sid = id(s.n);
  const file = path.join(proj, `${sid}.jsonl`);
  const lines = [
    { type: 'session-owner', sessionId: sid },
    { type: 'user', message: { role: 'user', content: 'hello' }, sessionId: sid },
    { type: 'ai-title', aiTitle: s.title, sessionId: sid },
  ];
  if (s.n === 1) lines.push({ type: 'assistant', gitBranch: 'feature/x', message: { role: 'assistant', content: [{ type: 'text', text: 'Working on **it**' }] } });
  if (s.interrupted) lines.push({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const tAgo = s.old ? 30 * 24 * 3600 : s.staleMin ? s.staleMin * 60 : s.interrupted ? 5 : 30;
  fs.utimesSync(file, (now - tAgo * 1000) / 1000, (now - tAgo * 1000) / 1000);
  if (s.event) {
    const sf = path.join(state, `${sid}.json`);
    fs.writeFileSync(sf, JSON.stringify({ session_id: sid, transcript_path: file, cwd: ws, hook_event_name: s.event, tool_name: s.tool }));
    const evAgo = s.staleMin ? s.staleMin * 60 : s.interrupted ? 20 : 10;
    fs.utimesSync(sf, (now - evAgo * 1000) / 1000, (now - evAgo * 1000) / 1000);
  }
}
// Session A has two sub-agents: one working (hook event a moment ago), one that just finished.
{
  const sid = id(1);
  const sub = path.join(proj, sid, 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  const meta = (aid, m) => {
    fs.writeFileSync(path.join(sub, `agent-${aid}.meta.json`), JSON.stringify(m));
    fs.writeFileSync(path.join(sub, `agent-${aid}.jsonl`), '{}\n');
  };
  meta('ag1', { agentType: 'Explore', description: 'Find the callers', requestShape: 'background' });
  meta('ag2', { agentType: 'general-purpose', description: 'Review the change', requestShape: 'background', finished: true });
  const agents = path.join(state, `${sid}.agents`);
  fs.mkdirSync(agents, { recursive: true });
  const ev = (aid, event, extra, ago) => {
    const f = path.join(agents, `${aid}.json`);
    fs.writeFileSync(f, JSON.stringify({ session_id: sid, cwd: ws, agent_id: aid, agent_type: 'Explore', hook_event_name: event, ...extra }));
    fs.utimesSync(f, (now - ago * 1000) / 1000, (now - ago * 1000) / 1000);
  };
  ev('ag1', 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test', description: 'Run the tests' } }, 5);
  ev('ag2', 'SubagentStop', { agent_transcript_path: path.join(sub, 'agent-ag2.jsonl') }, 30);
}

// a session that only sent SessionStart (no transcript yet)
fs.writeFileSync(
  path.join(state, `${id(7)}.json`),
  JSON.stringify({ session_id: id(7), transcript_path: path.join(proj, `${id(7)}.jsonl`), cwd: ws, hook_event_name: 'SessionStart', source: 'startup', session_title: 'Brand new' }),
);

const result = path.join(tmp, 'result.json');
const env = { ...process.env, CLAUDE_CONFIG_DIR: claude, ST_RESULT: result };
for (const k of Object.keys(env)) if (k.startsWith('VSCODE_') || k.startsWith('ELECTRON_')) delete env[k];

async function main() {
  const CODE = await codeBinary();
  // a downloaded old VS Code would update itself on exit and be gone for the next run
  const userDir = path.join(tmp, 'user-data', 'User');
  fs.mkdirSync(userDir, { recursive: true });
  fs.writeFileSync(path.join(userDir, 'settings.json'), JSON.stringify({ 'update.mode': 'none' }));
  const code = (tests, userData, extraEnv, timeout) =>
    spawnSync(
      CODE,
      [
        // Ubuntu 24.04 blocks the Chromium sandbox for unprivileged users (CI runners).
        ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-gpu'] : []),
        ws,
        `--extensionDevelopmentPath=${root}`,
        `--extensionTestsPath=${path.join(root, 'out', 'integration', tests)}`,
        `--user-data-dir=${userData}`,
        `--extensions-dir=${path.join(tmp, 'extensions')}`,
        '--disable-extensions',
        '--skip-welcome',
        '--skip-release-notes',
        '--disable-workspace-trust',
        '--new-window',
      ],
      { env: { ...env, ...extraEnv }, encoding: 'utf8', timeout },
    );
  const check = (r, file) => {
    const out = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { ok: false, error: 'no result file' };
    console.log(out.log ? out.log.join('\n') : '');
    if (!out.ok) {
      console.log('FAILED:', out.error);
      console.log('exit', r.status, r.signal, (r.stderr || '').split('\n').filter((l) => /error|Error/.test(l)).slice(-10).join('\n'));
      process.exit(1);
    }
  };
  const r = code('index.js', path.join(tmp, 'user-data'), {}, 240_000);
  check(r, result);

  // A second, short run: a window that starts with "All Projects" on while a request of another
  // window to open one of its sessions waits for it (src/integration/startup.ts).
  {
    const { folderProjectKey } = require(path.join(root, 'out', 'core', 'projects.js'));
    const pkg = require(path.join(root, 'package.json'));
    const userData = path.join(tmp, 'user-data-start');
    fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
    fs.writeFileSync(path.join(userData, 'User', 'settings.json'), JSON.stringify({ 'update.mode': 'none', 'sessionTree.showAllProjects': true }));
    // Session C finished a moment ago: not seen in this window yet
    const session = id(3);
    fs.writeFileSync(path.join(state, `${session}.json`), JSON.stringify({ session_id: session, transcript_path: path.join(proj, `${session}.jsonl`), cwd: ws, hook_event_name: 'Stop' }));
    const requests = path.join(userData, 'User', 'globalStorage', `${pkg.publisher}.${pkg.name}`.toLowerCase(), 'open');
    fs.mkdirSync(requests, { recursive: true });
    const at = Date.now();
    const request = 'start0000000001';
    fs.writeFileSync(path.join(requests, `${request}.json`), JSON.stringify({ v: 1, id: request, project: folderProjectKey(ws), session, at }));
    const result2 = path.join(tmp, 'result-start.json');
    const r2 = code('startup.js', userData, { ST_RESULT: result2, ST_START_SESSION: session, ST_START_REQUEST: request, ST_START_AT: String(at) }, 120_000);
    check(r2, result2);
  }
  console.log(`\nintegration OK (exit ${r.status}) — ${tmp}`);
  // ST_KEEP=1 keeps the folder: VS Code's logs (e.g. warnings about the manifest's menus) are in user-data*/logs
  if (!process.env.ST_KEEP) fs.rmSync(tmp, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
