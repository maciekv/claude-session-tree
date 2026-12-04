import * as fs from 'fs';
import * as vscode from 'vscode';
import { managedSettingsFile, readSettingsFile } from './core/diagnostics';
import { findGitBash, GitBash, withSettingsEnv } from './core/gitbash';
import { settingsFile } from './core/paths';

/**
 * Git Bash as Claude Code in this window will find it: the environment it gets from VS Code and
 * from its own setting (claudeCode.environmentVariables), with the `env` of its settings on top.
 */
export function gitBashHere(): GitBash {
  const vars = vscode.workspace.getConfiguration('claudeCode').get<unknown>('environmentVariables');
  const fromVsCode: Record<string, string> = {};
  if (Array.isArray(vars)) {
    for (const v of vars) if (v && typeof v.name === 'string' && typeof v.value === 'string') fromVsCode[v.name] = v.value;
  }
  const env = withSettingsEnv({ ...process.env }, { env: fromVsCode }, readSettingsFile(settingsFile()).settings, readSettingsFile(managedSettingsFile()).settings);
  const folder = vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === 'file');
  return findGitBash({ env, exists: (f) => fs.existsSync(f), cwd: folder?.uri.fsPath });
}
