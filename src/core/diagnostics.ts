import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HOOK_COMMAND } from './hooks';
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
 * Runs the hook command the way Claude Code does (sh -c, the event on stdin) against a
 * throw-away folder: proves a POSIX shell is there and the hook writes its state file.
 */
export function hookSmokeTest(command = HOOK_COMMAND): { ok: boolean; ms: number; error?: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tree-check-'));
  try {
    const sid = '00000000-0000-4000-8000-0000000c4ec5';
    const payload = JSON.stringify({ session_id: sid, hook_event_name: 'UserPromptSubmit', transcript_path: path.join(tmp, 'x.jsonl'), cwd: tmp });
    const t0 = Date.now();
    const r = spawnSync('sh', ['-c', command], { input: payload, env: { ...process.env, CLAUDE_CONFIG_DIR: tmp }, encoding: 'utf8', timeout: 5000 });
    const ms = Date.now() - t0;
    if (r.error) return { ok: false, ms, error: r.error.message };
    if (r.status !== 0) return { ok: false, ms, error: `exit code ${r.status}${r.stderr ? `: ${r.stderr.trim().slice(0, 200)}` : ''}` };
    if (r.stdout) return { ok: false, ms, error: 'the hook printed output (Claude Code would show it to the model)' };
    const file = path.join(tmp, 'session-tree', 'state', `${sid}.json`);
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== payload) return { ok: false, ms, error: 'the state file was not written' };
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
