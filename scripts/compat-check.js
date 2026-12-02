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

function check(dir) {
  const read = (rel) => fs.readFileSync(path.join(dir, rel));
  const pkg = JSON.parse(read('package.json'));
  const extJs = read(pkg.main ? pkg.main.replace(/^\.\//, '') : 'extension.js').toString('latin1');
  const schema = JSON.parse(read('claude-code-settings.schema.json'));
  const cliRel = ['resources/native-binary/claude', 'resources/native-binary/claude.exe'].find((r) => fs.existsSync(path.join(dir, r)));
  const cli = cliRel ? read(cliRel) : Buffer.alloc(0);
  const inCli = (...strings) => strings.filter((s) => cli.indexOf(s) < 0);
  const commands = new Set((pkg.contributes?.commands ?? []).map((c) => c.command));
  const hookEvents = new Set(schema.properties?.hooks?.propertyNames?.enum ?? []);

  /** [what we rely on, where it is used, missing pieces ([] = ok)] */
  const results = [
    ['command `claude-vscode.primaryEditor.open`', 'opening / focusing a session', commands.has('claude-vscode.primaryEditor.open') ? [] : ['command']],
    ['command `claude-vscode.editor.open`', 'New Claude Session', commands.has('claude-vscode.editor.open') ? [] : ['command']],
    ['tab type `claudeVSCodePanel`', 'which sessions are open, "seen"', extJs.includes('claudeVSCodePanel') ? [] : ['viewType']],
    ['URI `/open?session=`', 'fallback for opening', /case"\/open"[\s\S]{0,400}get\("session"\)/.test(extJs) ? [] : ['/open handler']],
    ['hook events in settings schema', 'live status', HOOK_SPECS.map((s) => s.event).filter((e) => !hookEvents.has(e))],
    ['setting `disableAllHooks`', 'Check Setup', schema.properties?.disableAllHooks ? [] : ['disableAllHooks']],
    ['Notification types', 'waiting for you', inCli('permission_prompt', 'elicitation_dialog')],
    ['hook payload fields', 'live status', inCli('session_id', 'hook_event_name', 'transcript_path', 'tool_name')],
    ['transcript title lines', 'titles', inCli('"custom-title"', 'customTitle', '"ai-title"', 'aiTitle', '"last-prompt"', 'lastPrompt')],
    ['transcript message fields', 'last activity, branch, sub-agents', inCli('timestamp', 'gitBranch', 'isSidechain')],
    ['`[Request interrupted by user`', 'interrupted = idle', inCli('[Request interrupted by user')],
    ['sub-agent hook fields and meta files', 'sub-agents under the session', inCli('agent_id', 'agent_type', 'agentType', 'requestShape', 'workflowPhase', 'inWorkflowRun', 'subagents', '.meta.json', '"StructuredOutput"', '"SubagentHandback"')],
  ];
  if (!cliRel) results.push(['bundled `claude` binary', 'transcript / hook checks', ['resources/native-binary/claude']]);
  return { version: pkg.version, results };
}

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
  const failed = results.filter(([, , missing]) => missing.length);

  console.log(`Claude Code for VS Code ${version} (${dir.replace(os.homedir(), '~')})\n`);
  for (const [what, usedFor, missing] of results) {
    console.log(`${missing.length ? '✗' : '✓'} ${what.replace(/`/g, '')} — ${usedFor}${missing.length ? `  MISSING: ${missing.join(', ')}` : ''}`);
  }
  console.log(failed.length ? `\n${failed.length} check(s) failed.` : '\nAll good.');

  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = results.map(([what, usedFor, missing]) => `| ${missing.length ? '❌' : '✅'} | ${what} | ${usedFor} | ${missing.map((m) => `\`${m}\``).join(', ')} |`);
    const md = [`### Claude Code for VS Code ${version}`, '', '| | Relied on | Used for | Missing |', '|---|---|---|---|', ...rows, ''].join('\n');
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
