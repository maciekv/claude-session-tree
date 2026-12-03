import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Claude Code's config directory (~/.claude unless CLAUDE_CONFIG_DIR is set). */
export function claudeHome(): string {
  const env = process.env.CLAUDE_CONFIG_DIR;
  return env && env.trim() ? env : path.join(os.homedir(), '.claude');
}

/** Where our hook writes the latest event of every session (one small file per session). */
export const stateDir = (): string => path.join(claudeHome(), 'session-tree', 'state');
export const projectsRoot = (): string => path.join(claudeHome(), 'projects');
export const settingsFile = (): string => path.join(claudeHome(), 'settings.json');

/**
 * A path for comparing: on Windows without case (VS Code gives the drive as c:\, Claude Code
 * as C:\, and NTFS does not tell them apart).
 */
export function pathKey(p: string, platform: string = process.platform): string {
  return platform === 'win32' ? p.toLowerCase() : p;
}

/**
 * Claude Code keeps transcripts in ~/.claude/projects/<cwd>, where every character
 * other than a-z, A-Z, 0-9 is replaced with "-".
 */
export function encodeProjectPath(p: string): string {
  return p.replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * Transcript directory for a workspace folder. When the encoded name does not exist
 * (e.g. Claude shortened a very long path) we look for a directory with the same prefix
 * whose transcripts were recorded with this cwd.
 */
export function findProjectDir(folderPath: string): string {
  const root = projectsRoot();
  const encoded = encodeProjectPath(folderPath);
  const direct = path.join(root, encoded);
  if (fs.existsSync(direct)) return direct;
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return direct;
  }
  const prefix = pathKey(encoded.slice(0, 80));
  const needle = pathKey(`"cwd":${JSON.stringify(folderPath)}`);
  for (const d of dirs) {
    if (!pathKey(d).startsWith(prefix)) continue;
    const dir = path.join(root, d);
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const f of files.slice(0, 3)) {
      try {
        const fd = fs.openSync(path.join(dir, f), 'r');
        const buf = Buffer.alloc(64 * 1024);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        fs.closeSync(fd);
        if (pathKey(buf.toString('utf8', 0, n)).includes(needle)) return dir;
      } catch {
        /* ignore */
      }
    }
  }
  return direct;
}
