import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Check, formatReport, hookBlockers, hookSmokeTest, latestEvent, managedSettingsFile, redact, SettingsSource, summarize } from './core/diagnostics';
import * as hooks from './core/hooks';
import { tabShowsTitle } from './core/model';
import { claudeHome, settingsFile, stateDir } from './core/paths';
import { listTranscripts, TranscriptCache } from './core/transcripts';
import { ago } from './core/time';
import type { SessionStore } from './store';
import type { SessionTreeProvider } from './tree';

const CLAUDE_EXTENSION = 'anthropic.claude-code';
const OPEN_COMMAND = 'claude-vscode.primaryEditor.open';
/** Claude Code wrote to a transcript this much later than the last hook event → hooks do not run. */
const HOOK_SILENCE_MS = 10 * 60 * 1000;

export interface SetupReport {
  text: string;
  problems: number;
  warnings: number;
}

function readJson(file: string): { settings?: Record<string, any>; error?: string; missing?: boolean } {
  if (!fs.existsSync(file)) return { missing: true };
  try {
    return { settings: hooks.readSettings(file) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Everything that decides whether the tree can work, as a report without conversation content
 * (no titles, no prompts; the home folder as "~") — safe to paste into a public issue.
 */
export async function checkSetup(ctx: vscode.ExtensionContext, store: SessionStore, provider: SessionTreeProvider): Promise<SetupReport> {
  const checks: Check[] = [];
  const add = (level: Check['level'], title: string, detail?: string, fix?: string): void => {
    checks.push({ level, title, detail, fix });
  };

  // Claude Code for VS Code
  const claude = vscode.extensions.getExtension(CLAUDE_EXTENSION);
  if (!claude && !vscode.workspace.isTrusted) {
    add('fail', 'Claude Code is off: this folder is in Restricted Mode', 'Claude Code runs only in trusted folders', 'Trust the folder: "Workspaces: Manage Workspace Trust".');
  } else if (!claude) {
    add('fail', 'Claude Code for VS Code is not installed', 'opening sessions needs it', 'Install "Claude Code for VS Code" (anthropic.claude-code).');
  } else {
    const version = String(claude.packageJSON?.version ?? '?');
    add(claude.isActive ? 'ok' : 'warn', `Claude Code for VS Code ${version}`, claude.isActive ? 'active' : 'installed, not active yet', claude.isActive ? undefined : 'Open a Claude Code tab once.');
    try {
      const schema = JSON.parse(fs.readFileSync(path.join(claude.extensionPath, 'claude-code-settings.schema.json'), 'utf8'));
      const known = new Set<string>(schema?.properties?.hooks?.propertyNames?.enum ?? []);
      if (known.size) {
        const unknown = hooks.HOOK_SPECS.map((s) => s.event).filter((e) => !known.has(e));
        if (unknown.length) add('warn', 'This Claude Code version does not know some hook events', unknown.join(', '), 'Update Claude Code.');
      }
    } catch {
      /* no schema in this version — nothing to compare */
    }
  }
  const commands = await vscode.commands.getCommands(true);
  if (claude && claude.isActive && !commands.includes(OPEN_COMMAND)) {
    add('warn', `Command ${OPEN_COMMAND} not found`, 'opening a session falls back to a vscode:// link', 'Update Claude Code; if it persists, please report it.');
  }

  // Claude Code settings and hooks
  const home = claudeHome();
  const configDir = process.env.CLAUDE_CONFIG_DIR ? ' (CLAUDE_CONFIG_DIR)' : '';
  if (!fs.existsSync(home)) add('fail', `Claude Code folder not found: ${home}${configDir}`, undefined, 'Run Claude Code once on this machine.');
  const user = readJson(settingsFile());
  const sources: SettingsSource[] = [{ label: settingsFile(), settings: user.settings }];
  if (user.error) add('fail', `${settingsFile()} is not valid JSON`, user.error, 'Fix the file — the extension does not touch it while it is invalid.');
  else if (user.missing) add('info', `${settingsFile()} does not exist yet`, 'it is created when the hooks are installed');
  const s = user.settings ?? {};
  if (hooks.hasOurHooks(s)) {
    if (hooks.ourHooksOutdated(s)) add('warn', 'Live-status hooks are from an older version', undefined, 'Reload the window — they are updated on start.');
    else add('ok', `Live-status hooks installed`, `${hooks.HOOK_SPECS.length} of ${hooks.HOOK_SPECS.length} events`);
  } else if (hooks.hasAnyOurHooks(s)) {
    add('warn', 'Live-status hooks are incomplete', undefined, 'Run "Session Tree: Install Claude Code Hooks".');
  } else {
    add('warn', 'Live-status hooks are not installed', 'the tree shows sessions, but not working / waiting / done', 'Run "Session Tree: Install Claude Code Hooks".');
  }

  for (const f of vscode.workspace.workspaceFolders ?? []) {
    if (f.uri.scheme !== 'file') continue;
    for (const name of ['settings.json', 'settings.local.json']) {
      const file = path.join(f.uri.fsPath, '.claude', name);
      const r = readJson(file);
      if (r.settings) sources.push({ label: `${f.name}/.claude/${name}`, settings: r.settings });
    }
  }
  const managed = readJson(managedSettingsFile());
  if (managed.settings) sources.push({ label: managedSettingsFile(), settings: managed.settings, managed: true });
  for (const b of hookBlockers(sources)) add('fail', 'Hooks are switched off', b, 'Remove the setting (managed settings: ask whoever manages this machine).');

  if (process.platform === 'win32') {
    add('warn', 'Live status needs a POSIX shell', 'Windows is not supported yet (WSL works)');
  } else {
    const smoke = hookSmokeTest();
    add(smoke.ok ? 'ok' : 'fail', smoke.ok ? 'The hook runs on this machine' : 'The hook does not run on this machine', smoke.ok ? `sh, ${smoke.ms} ms` : smoke.error, smoke.ok ? undefined : 'Check that /bin/sh works; please report it with this report.');
  }

  // Hook events vs. what Claude Code writes
  const last = latestEvent(stateDir());
  const newestMessage = Math.max(0, ...store.all().map((v) => v.messageAt));
  const hooksOn = hooks.hasOurHooks(s);
  if (last) add('info', `Last hook event ${ago(last.at) === 'now' ? 'just now' : `${ago(last.at)} ago`}`, last.event);
  else if (hooksOn) add('warn', 'No hook event has arrived yet', undefined, 'Send a prompt in Claude Code. Sessions that were running before the hooks were installed need to be reopened.');
  if (hooksOn && last && newestMessage - last.at > HOOK_SILENCE_MS) {
    add('warn', 'Hooks seem silent', `Claude Code wrote to a session ${ago(newestMessage)} ago, the last hook event is from ${ago(last.at)} ago`, 'Restart Claude Code sessions; check the settings above.');
  }

  // Transcripts of this window's folders
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (!folders.length) add('warn', 'No folder is open in this window', 'the tree shows the sessions of the open folder', 'Open the project folder you use with Claude Code.');
  const cache = new TranscriptCache();
  for (const dir of store.transcriptDirs) {
    const files = listTranscripts(dir);
    if (!fs.existsSync(dir)) {
      add('info', 'No Claude Code sessions for this folder yet', `expected in ${dir}`);
      continue;
    }
    const infos = files.map((f) => cache.read(f)).filter((i) => !!i);
    const titled = infos.filter((i) => i!.title !== 'Untitled session').length;
    const timed = infos.filter((i) => i!.lastMessageAt !== undefined).length;
    add('ok', `Transcripts: ${dir}`, `${infos.length} sessions, ${titled} with a title, ${timed} with message times`);
    if (infos.length >= 3 && timed === 0) {
      add('warn', 'No message times found in transcripts', 'the transcript format may have changed', 'Please report it with this report.');
    }
  }

  // The tree
  const counts = store.counts();
  add('info', `Sessions in the tree: ${store.all().length}`, `${counts.running} working, ${counts.waiting} waiting, ${counts.done} finished`);
  const tabs = provider.openTabs;
  if (tabs.length) {
    const matched = tabs.filter((t) => store.all().some((v) => tabShowsTitle(t, v.title))).length;
    add(matched === tabs.length ? 'ok' : 'info', `Claude tabs open in this window: ${tabs.length}`, `${matched} matched to sessions by title${matched < tabs.length ? ' (unmatched tabs cannot be marked as seen — e.g. sessions of another folder)' : ''}`);
  }

  const header = [
    `Session Tree for Claude Code ${ctx.extension.packageJSON.version} — Check Setup`,
    `VS Code ${vscode.version} · ${process.platform} ${process.arch} · ${vscode.env.appName}${configDir ? ' · CLAUDE_CONFIG_DIR set' : ''}`,
  ];
  const footer = [
    'No titles, prompts or other conversation content are included; your home folder is shown as ~ (folder names stay — edit them out if needed).',
    'Log: Output panel → "Session Tree for Claude Code".',
  ];
  const text = redact(formatReport(header, checks, footer));
  return { text, ...summarize(checks) };
}
