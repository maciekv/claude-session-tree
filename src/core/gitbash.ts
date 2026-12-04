import * as path from 'path';

/**
 * Git Bash on Windows, found the way Claude Code finds it (so the extension says what Claude Code
 * will do): CLAUDE_CODE_GIT_BASH_PATH, then the default install folders, then the bash.exe of the
 * `git` on PATH. Claude Code runs command hooks in it; without it, in PowerShell — where the POSIX
 * hook of this extension cannot run.
 */
export interface GitBash {
  /** bash.exe to run the hook with; undefined when Claude Code would not find one either. */
  path?: string;
  /** How it was found. */
  via?: 'CLAUDE_CODE_GIT_BASH_PATH' | 'default folder' | 'git on PATH';
  /** CLAUDE_CODE_GIT_BASH_PATH is set but not usable — Claude Code ignores it too. */
  ignored?: string;
}

export const DEFAULT_GIT_BASH = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe'];

/** Where to get Git for Windows (the link Claude Code itself gives). */
export const GIT_FOR_WINDOWS_URL = 'https://git-scm.com/downloads/win';

const P = path.win32;

/** Folders whose programs Claude Code does not take for `git` (a project's own tools, virtual environments). */
const SKIPPED_FOLDERS = new Set(['node_modules', '.venv', 'venv', 'env', '.env', 'virtualenv', '.tox', '.nox', '.direnv', '__pypackages__']);

export interface GitBashProbe {
  /** The environment Claude Code starts with: the process's, then the env of its settings on top. */
  env: Record<string, string | undefined>;
  exists: (file: string) => boolean;
  /** The folder Claude Code starts in: a `git` inside it is not used. */
  cwd?: string;
}

/** A case-insensitive read, as Windows reads its environment. */
function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/** C:\… or C:/… — not relative, not drive-relative (C:x), not a network or device path. */
const isFixedAbsolute = (p: string): boolean => /^[A-Za-z]:[\\/]/.test(p);

const inside = (file: string, dir: string): boolean => {
  const rel = P.relative(dir.toLowerCase(), file.toLowerCase());
  return !!rel && !rel.startsWith('..') && !P.isAbsolute(rel);
};

/** `git` on PATH (with PATHEXT), skipping one in the start folder or in a project's tool folders. */
export function whichGit(probe: GitBashProbe): string | undefined {
  const exts = (envValue(probe.env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  for (const raw of (envValue(probe.env, 'PATH') ?? '').split(';')) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || !isFixedAbsolute(dir)) continue;
    if (probe.cwd && (inside(dir, probe.cwd) || dir.toLowerCase() === probe.cwd.toLowerCase())) continue;
    if (dir.split(/[\\/]/).some((part) => SKIPPED_FOLDERS.has(part.toLowerCase()))) continue;
    for (const ext of exts) {
      const file = P.join(dir, `git${ext}`);
      if (probe.exists(file)) return file;
    }
  }
  return undefined;
}

export function findGitBash(probe: GitBashProbe): GitBash {
  let ignored: string | undefined;
  const set = envValue(probe.env, 'CLAUDE_CODE_GIT_BASH_PATH');
  if (set) {
    const name = P.basename(set).toLowerCase();
    if (['bash.exe', 'sh.exe', 'bash', 'sh'].includes(name) && isFixedAbsolute(set) && probe.exists(set)) {
      return { path: set, via: 'CLAUDE_CODE_GIT_BASH_PATH' };
    }
    ignored = set;
  }
  for (const file of DEFAULT_GIT_BASH) if (probe.exists(file)) return { path: file, via: 'default folder', ignored };
  const git = whichGit(probe);
  if (git) {
    const bash = P.join(git, '..', '..', 'bin', 'bash.exe');
    if (probe.exists(bash)) return { path: bash, via: 'git on PATH', ignored };
  }
  return { ignored };
}

/**
 * The environment of a hook as Claude Code gives it: the folder of bash.exe first on PATH
 * (Git Bash's own launcher adds its tools behind it).
 */
export function hookEnv(bash: string, env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out = { ...env };
  const key = Object.keys(out).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  out[key] = out[key] ? `${P.dirname(bash)};${out[key]}` : P.dirname(bash);
  return out;
}

/** CLAUDE_CODE_GIT_BASH_PATH and the like from the `env` of Claude Code settings (later ones win). */
export function withSettingsEnv(env: Record<string, string | undefined>, ...settings: (Record<string, any> | undefined)[]): Record<string, string | undefined> {
  const out = { ...env };
  for (const s of settings) {
    const e = s?.env;
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    for (const [k, v] of Object.entries(e)) {
      if (typeof v !== 'string') continue;
      const existing = Object.keys(out).find((x) => x.toUpperCase() === k.toUpperCase());
      if (existing !== undefined) delete out[existing];
      out[k] = v;
    }
  }
  return out;
}
