import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { hookEnv } from './gitbash';
import * as hooks from './hooks';
import { encodeProjectPath } from './paths';
import { HookEvent, parseHookPayload } from './status';

/** "Check Setup": each line of the report. */
export type Level = 'ok' | 'info' | 'warn' | 'fail';

export interface Check {
  level: Level;
  title: string;
  detail?: string;
  /** What to do about it. */
  fix?: string;
}

const MARK: Record<Level, string> = { ok: '✓', info: '·', warn: '⚠', fail: '✗' };

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The home folder becomes "~" — also inside Claude Code's encoded project folder names
 * (-Users-name-…) — so a report can be pasted into a public issue.
 */
export function redact(text: string, home = os.homedir()): string {
  if (!home || home === '/' || home.length < 3) return text;
  const end = '(?=$|[\\\\/\\s"\'),:;])';
  return text
    .replace(new RegExp(escapeRe(home) + end, 'g'), '~')
    .replace(new RegExp(escapeRe(encodeProjectPath(home)) + '(?=$|-|[\\\\/\\s"\'),:;])', 'g'), '~');
}

export function summarize(checks: Check[]): { problems: number; warnings: number } {
  return {
    problems: checks.filter((c) => c.level === 'fail').length,
    warnings: checks.filter((c) => c.level === 'warn').length,
  };
}

export function formatReport(header: string[], checks: Check[], footer: string[] = []): string {
  const lines = [...header, ''];
  for (const c of checks) {
    lines.push(`${MARK[c.level]} ${c.title}${c.detail ? ` — ${c.detail}` : ''}`);
    if (c.fix) lines.push(`    → ${c.fix}`);
  }
  const { problems, warnings } = summarize(checks);
  lines.push('', problems || warnings ? `${problems} problem(s), ${warnings} warning(s).` : 'Everything looks fine.');
  if (footer.length) lines.push('', ...footer);
  return lines.join('\n') + '\n';
}

/**
 * Runs the hook command the way Claude Code does (sh -c, or Git Bash's bash.exe -c on Windows,
 * the event on stdin) against a throw-away folder: proves the shell is there and the hook writes
 * its state file. `ms`: the first event (one run of the hook).
 */
export function hookSmokeTest(command = hooks.HOOK_COMMAND, shell = 'sh'): { ok: boolean; ms: number; error?: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tree-check-'));
  try {
    const sid = '00000000-0000-4000-8000-0000000c4ec5';
    const payload = JSON.stringify({ session_id: sid, hook_event_name: 'UserPromptSubmit', transcript_path: path.join(tmp, 'x.jsonl'), cwd: tmp });
    const t0 = Date.now();
    const env = shell === 'sh' ? { ...process.env } : hookEnv(shell, process.env);
    env.CLAUDE_CONFIG_DIR = tmp;
    const r = spawnSync(shell, ['-c', command], { input: payload, env, encoding: 'utf8', timeout: 5000, windowsHide: true });
    const ms = Date.now() - t0;
    // EPIPE: the command ended before reading its input (Claude Code goes on then too) — its exit code tells
    if (r.error && ((r.error as NodeJS.ErrnoException).code !== 'EPIPE' || r.status === null)) return { ok: false, ms, error: r.error.message };
    if (r.status !== 0) return { ok: false, ms, error: `exit code ${r.status}${r.stderr ? `: ${r.stderr.trim().slice(0, 200)}` : ''}` };
    if (r.stdout) return { ok: false, ms, error: 'the hook printed output (Claude Code would show it to the model)' };
    const file = path.join(tmp, 'session-tree', 'state', `${sid}.json`);
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== payload) return { ok: false, ms, error: 'the state file was not written' };
    if (process.platform !== 'win32' && (fs.statSync(file).mode & 0o077) !== 0) return { ok: false, ms, error: 'the state file is readable by other users' };
    // a sub-agent's event goes to its own file and leaves the session's alone
    const agent = JSON.stringify({ session_id: sid, agent_id: 'c4ec5a', agent_type: 'Explore', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} });
    const ra = spawnSync(shell, ['-c', command], { input: agent, env, encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (ra.status !== 0 || ra.stdout) return { ok: false, ms, error: `a sub-agent event failed${ra.stderr ? `: ${ra.stderr.trim().slice(0, 200)}` : ''}` };
    const agentFile = path.join(tmp, 'session-tree', 'state', `${sid}.agents`, 'c4ec5a.json');
    if (!fs.existsSync(agentFile) || fs.readFileSync(agentFile, 'utf8') !== agent) return { ok: false, ms, error: 'the sub-agent state file was not written' };
    if (fs.readFileSync(file, 'utf8') !== payload) return { ok: false, ms, error: "a sub-agent event replaced the session's state" };
    return { ok: true, ms };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** The newest hook event of any session in the state folder. */
export function latestEvent(dir: string): HookEvent | undefined {
  let newest: { file: string; at: number } | undefined;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return undefined;
  }
  for (const n of names) {
    try {
      const at = fs.statSync(path.join(dir, n)).mtimeMs;
      if (!newest || at > newest.at) newest = { file: path.join(dir, n), at };
    } catch {
      /* replaced right now */
    }
  }
  if (!newest) return undefined;
  try {
    return parseHookPayload(fs.readFileSync(newest.file, 'utf8'), newest.at);
  } catch {
    return undefined;
  }
}

/** A settings file as Check Setup reads it. */
export interface SettingsRead {
  settings?: Record<string, any>;
  /** Not valid JSON (or not an object). */
  error?: string;
  missing?: boolean;
  /** A link to nothing: the missing file it ends at. */
  dangling?: string;
  /** Why the file cannot be written (read-only, or in a read-only folder). */
  readOnly?: string;
}

export function readSettingsFile(file: string): SettingsRead {
  const dangling = hooks.danglingLink(file);
  if (dangling) return { dangling };
  const ro = hooks.notWritable(file);
  const readOnly = ro ? { readOnly: ro } : {};
  if (!fs.existsSync(file)) return { missing: true, ...readOnly };
  try {
    return { settings: hooks.readSettings(file), ...readOnly };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Check Setup's lines about the user's settings.json and our hooks in it. `upgradeError`: why the
 * update of older hooks failed in this window.
 */
export function settingsChecks(file: string, read: SettingsRead, upgradeError?: string): Check[] {
  const out: Check[] = [];
  const add = (level: Level, title: string, detail?: string, fix?: string): void => {
    out.push({ level, title, detail, fix });
  };
  if (read.dangling) {
    // Installing would fail: the link is left alone, so no advice to install.
    add('warn', `${file} is a link to a missing file`, `${read.dangling} does not exist; the link is left as it is, so live-status hooks cannot be installed`, 'Restore the file it links to (e.g. clone your dotfiles), then reload the window.');
    return out;
  }
  if (read.error) add('fail', `${file} is not valid JSON`, read.error, 'Fix the file — the extension does not touch it while it is invalid.');
  else if (read.missing) add('info', `${file} does not exist yet`, 'it is created when the hooks are installed');
  const s = read.settings ?? {};
  const newest = hooks.newestOurHookVersion(s) ?? hooks.HOOK_VERSION;
  // a file that cannot be written: Install would only fail, so no advice to run it
  const blocked = read.readOnly ?? upgradeError;
  const writable = `Make ${file} writable, or add the hooks where it comes from (e.g. your dotfiles or home-manager source), then reload the window.`;
  const install = 'Run "Session Tree: Install Claude Code Hooks".';
  if (hooks.hasOurHooks(s)) {
    if (hooks.ourHooksOutdated(s)) {
      if (blocked) add('warn', 'Live-status hooks are from an older version and could not be updated', blocked, writable);
      else add('warn', 'Live-status hooks are from an older version', undefined, 'Reload the window — they are updated on start.');
    } else add('ok', 'Live-status hooks installed', newest > hooks.HOOK_VERSION ? undefined : `${hooks.HOOK_SPECS.length} of ${hooks.HOOK_SPECS.length} events`);
    if (newest > hooks.HOOK_VERSION) add('info', 'Live-status hooks are from a newer version of this extension', `hook v${newest}, this version uses v${hooks.HOOK_VERSION}`, 'Left as they are; update this extension where it is older (another editor or profile).');
  } else if (hooks.hasAnyOurHooks(s)) {
    add('warn', 'Live-status hooks are incomplete', blocked, blocked ? writable : install);
  } else {
    add('warn', 'Live-status hooks are not installed', blocked ?? 'the tree shows sessions, but not working / waiting / done', blocked ? writable : install);
  }
  return out;
}

export interface SettingsSource {
  label: string;
  settings?: Record<string, any>;
  /** Managed (IT policy) settings — the only place where allowManagedHooksOnly counts. */
  managed?: boolean;
}

/** Settings that stop this extension's hooks from running. */
export function hookBlockers(sources: SettingsSource[]): string[] {
  const out: string[] = [];
  for (const s of sources) {
    if (s.settings?.disableAllHooks === true) out.push(`${s.label}: "disableAllHooks": true`);
    if (s.managed && s.settings?.allowManagedHooksOnly === true) out.push(`${s.label}: "allowManagedHooksOnly": true`);
  }
  return out;
}

/** Where Claude Code reads managed (IT policy) settings from. */
export function managedSettingsFile(platform = process.platform): string {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  if (platform === 'win32') return 'C:\\Program Files\\ClaudeCode\\managed-settings.json';
  return '/etc/claude-code/managed-settings.json';
}
