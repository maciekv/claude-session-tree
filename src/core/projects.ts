/**
 * "All projects" (sessionTree.showAllProjects): the sessions of every project in one tree.
 *
 * Every window publishes its tree state (folders, labels, seen) to a folder shared by all windows of
 * this VS Code (ExtensionContext.globalStorageUri — the same for every window and profile of one
 * installation), reads the others' and lists their sessions read-only. A session of another project
 * is never opened in this window (Claude would work in the wrong folder): an open request file goes
 * to the shared folder, the window of that project claims it (the one that creates its mark
 * exclusively wins) and opens the session there.
 *
 * No VS Code imports, unit-tested. File access is plain Node, like core/carry.ts.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as model from './model';
import { pathKey } from './paths';
import type { Status } from './status';

/** <globalStorage>/projects/<hash>.json — one file per project. */
export const PROJECTS_DIR = 'projects';
/** <globalStorage>/open/<id>.json — requests to open a session in the window of its project. */
export const REQUESTS_DIR = 'open';
/** A request nobody claimed in this time is dropped (the window of that project is not coming). */
export const REQUEST_TTL_MS = 2 * 60_000;
/** A published file of a project whose window is closed is removed after this long without a change. */
export const PUBLISHED_TTL_MS = 90 * 24 * 3600_000;
/** An open window writes its file again this often (its time), also when nothing changed. */
export const HEARTBEAT_MS = 60_000;
/**
 * A window whose file is older than this is taken for closed, whatever its pid: a window that ended
 * without closing (a crash, a forced quit, power loss) leaves its pid behind, and the system may give
 * that number to another program.
 */
export const OPEN_STALE_MS = 3 * HEARTBEAT_MS;
/** A published tree state is a few KB; anything far larger is not ours. */
const MAX_FILE_BYTES = 4 * 1024 * 1024;
/** Session ids, request ids: what Claude Code and this module make (UUIDs, hex). */
const ID_RE = /^[0-9A-Za-z_-]{1,80}$/;

/**
 * A path for comparing, the way VS Code compares workspace paths (extUriBiasedIgnorePathCase):
 * without case on macOS and Windows, with it on Linux; no separator at the end.
 */
export function normPath(p: string, platform: string = process.platform): string {
  let s = platform === 'win32' ? p.replace(/\//g, '\\') : p;
  while (s.length > 1 && /[\\/]$/.test(s) && !/^[A-Za-z]:\\$/.test(s)) s = s.slice(0, -1);
  return platform === 'win32' || platform === 'darwin' ? s.toLowerCase() : s;
}

/** A workspace folder or workspace file as VS Code gives it: its scheme, its file path, its URI. */
export interface Place {
  scheme: string;
  /** fsPath for "file", Uri.path otherwise */
  path: string;
  /** Uri.toString(): what vscode.openFolder gets to bring its window to the front */
  uri: string;
}

export interface WorkspaceShape {
  workspaceFile?: Place;
  folders: readonly Place[];
}

/**
 * The key of a project = what a window has open: its workspace file (saved, or an untitled
 * multi-root workspace), else its single folder. undefined: nothing that can be told apart on this
 * machine (no folder, a remote or virtual one).
 */
export function projectKey(w: WorkspaceShape, platform: string = process.platform): string | undefined {
  const wf = w.workspaceFile;
  if (wf) {
    if (wf.scheme === 'file') return `w:${normPath(wf.path, platform)}`;
    if (wf.scheme === 'untitled') {
      const id = wf.path.replace(/^\/+/, '');
      return id ? `u:${id}` : undefined;
    }
    return undefined;
  }
  if (!w.folders.length || w.folders.some((f) => f.scheme !== 'file')) return undefined;
  if (w.folders.length === 1) return folderProjectKey(w.folders[0].path, platform);
  return `m:${w.folders.map((f) => normPath(f.path, platform)).sort().join('\u0001')}`;
}

/** The key of a project that is one folder (also: the cwd of sessions whose project published nothing). */
export const folderProjectKey = (folder: string, platform: string = process.platform): string => `f:${normPath(folder, platform)}`;

/** File names come from a hash: keys hold ":" and "\" and can be longer than Windows allows. */
export function hashKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}

export interface PublishedProject {
  v: 1;
  key: string;
  /** vscode.workspace.name of its window */
  name: string;
  /** Uri.toString() of its workspace file (multi-root, or a saved workspace) */
  workspaceFile?: string;
  /** Uri.toString() of its folders */
  folders: string[];
  /** fsPaths of its folders (to match the cwd of sessions; shown in tooltips) */
  paths: string[];
  /** Its transcript folders: names under ~/.claude/projects */
  dirs: string[];
  state: model.TreeState;
  /** Extension host of the window that has the project open and takes open requests; absent: closed. */
  pid?: number;
  /** When it was written. */
  at: number;
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const strings = (x: unknown, max: number, ok: (s: string) => boolean = () => true): string[] =>
  Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string' && s.length > 0 && s.length <= 4096 && ok(s)).slice(0, max) : [];
/** A transcript folder name, never a path. */
const isDirName = (s: string): boolean => s.length <= 255 && s !== '.' && s !== '..' && !/[\\/\0]/.test(s);

/** Defensive read of a published file (another version or a broken write may have left anything). */
export function parsePublished(raw: unknown): PublishedProject | undefined {
  if (!isObj(raw) || raw.v !== 1 || typeof raw.key !== 'string' || !raw.key || raw.key.length > 8192) return undefined;
  const at = typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : 0;
  const p: PublishedProject = {
    v: 1,
    key: raw.key,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 200) : '',
    folders: strings(raw.folders, 64),
    paths: strings(raw.paths, 64),
    dirs: strings(raw.dirs, 64, isDirName),
    state: model.normalize(raw.state),
    at,
  };
  if (typeof raw.workspaceFile === 'string' && raw.workspaceFile && raw.workspaceFile.length <= 4096) p.workspaceFile = raw.workspaceFile;
  if (typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0) p.pid = raw.pid;
  if (!p.name) p.name = nameFromPath(p.paths[0] ?? '') || 'Project';
  return p;
}

/** What decides whether a published file needs to be written again (everything but its time). */
export function publishedBody(p: Omit<PublishedProject, 'at'>): string {
  const { v, key, name, workspaceFile, folders, paths, dirs, state, pid } = p;
  return JSON.stringify({ v, key, name, workspaceFile, folders, paths, dirs, state, pid });
}

/** Writes a file readable only by you: a temp file renamed over the old one (readers never see half of it). */
export function writePrivate(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** Reads a published file; undefined when it is not one (or too large to be one). */
export function readPublished(file: string): PublishedProject | undefined {
  try {
    if (fs.statSync(file).size > MAX_FILE_BYTES) return undefined;
    return parsePublished(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return undefined;
  }
}

/** Is a process still there? (the extension host of a window that published its project) */
export function processAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // it exists, it is just not ours to signal
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Is the window that published this file open (and does it take open requests)? Its process is there
 * and its file was written lately (it writes it every HEARTBEAT_MS while open). Not this window.
 */
export function publishedOpen(p: { pid?: number; at: number }, now: number, ownPid: number = process.pid, alive: (pid: number) => boolean = processAlive): boolean {
  return !!p.pid && p.pid !== ownPid && Math.abs(now - p.at) <= OPEN_STALE_MS && alive(p.pid);
}

/** The last segment of a path: the name of a project that published nothing. */
export function nameFromPath(p: string): string {
  return p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
}

// ---------------------------------------------------------------------------------------------
// Which transcript folder belongs to which project

export interface DirCandidate {
  /** Folder name under ~/.claude/projects (Claude Code's encoded cwd). */
  dir: string;
  /** The cwd its sessions ran in (from a transcript or a hook event), when known. */
  cwd?: string;
}

export interface ProjectGroup {
  key: string;
  /** Transcript folder names of the project. */
  dirs: string[];
  published?: PublishedProject;
  /** A project that published nothing: the cwd of its sessions. */
  cwd?: string;
}

/**
 * Which published copy is asked first for a folder: one whose window is open (it is the current
 * state of that folder) before closed ones; among open ones the more specific (fewer folders: a
 * folder open on its own before the same folder in a multi-root workspace — not by time, they
 * write in turn); among closed ones the last written, then the more specific; then by key.
 */
export function comparePublished(a: PublishedProject & { open?: boolean }, b: PublishedProject & { open?: boolean }): number {
  const open = Number(!!b.open) - Number(!!a.open);
  if (open) return open;
  if (!a.open && b.at !== a.at) return b.at - a.at;
  return a.folders.length - b.folders.length || a.paths.length - b.paths.length || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

/**
 * Which project each transcript folder belongs to — never two, so a session never shows twice:
 * this window's own folders first, then published projects (comparePublished: an open window's
 * copy before a closed one's), then folders nobody published — joined to a published project that
 * has their cwd open (again an open one first), else one project per cwd. A folder whose cwd is open
 * in this window is this window's (left out).
 */
export function groupDirs(
  own: { dirs: readonly string[]; paths: readonly string[] },
  published: readonly (PublishedProject & { open?: boolean })[],
  found: readonly DirCandidate[],
  platform: string = process.platform,
): ProjectGroup[] {
  const dk = (d: string) => pathKey(d, platform);
  const taken = new Set(own.dirs.map(dk));
  const ownPaths = new Set(own.paths.map((p) => normPath(p, platform)));
  const groups = new Map<string, ProjectGroup>();
  const pubs = [...published].sort(comparePublished);
  for (const p of pubs) {
    if (groups.has(p.key)) continue;
    const g: ProjectGroup = { key: p.key, dirs: [], published: p };
    groups.set(p.key, g);
    for (const d of p.dirs) {
      if (taken.has(dk(d))) continue;
      taken.add(dk(d));
      g.dirs.push(d);
    }
  }
  for (const c of found) {
    if (taken.has(dk(c.dir))) continue;
    const cwd = c.cwd ? normPath(c.cwd, platform) : undefined;
    if (cwd && ownPaths.has(cwd)) continue;
    const pub = cwd ? pubs.find((p) => p.paths.some((x) => normPath(x, platform) === cwd)) : undefined;
    const key = pub ? pub.key : c.cwd ? folderProjectKey(c.cwd, platform) : `d:${dk(c.dir)}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { key, dirs: [], cwd: c.cwd }));
    taken.add(dk(c.dir));
    g.dirs.push(c.dir);
  }
  return [...groups.values()];
}

// ---------------------------------------------------------------------------------------------
// What is listed, in which order

const LIVE: ReadonlySet<Status> = new Set<Status>(['running', 'waiting', 'done', 'stale']);
/** Working, waiting for you, finished and not seen yet, or no signal: something going on. */
export const isLive = (status: Status): boolean => LIVE.has(status);

export interface ListedSession {
  status: Status;
  lastActivity: number;
  folderId?: string;
  pinned?: boolean;
}

/**
 * Is a session of another project shown? As in its own window, but without "Older": sessions in a
 * folder always, loose ones only when active within recentDays, when something is going on or when
 * pinned (a pinned one never goes under "Older").
 */
export function shownElsewhere(v: ListedSession, cutoff: number): boolean {
  return !!v.folderId || !!v.pinned || v.lastActivity >= cutoff || isLive(v.status);
}

/** Is a project listed at all? Only with activity within recentDays, or a session with something going on. */
export function projectListed(sessions: readonly ListedSession[], cutoff: number): boolean {
  return sessions.some((v) => v.lastActivity >= cutoff || isLive(v.status));
}

/** Alphabetical, without case, numbers in order; the key keeps the order stable for equal names. */
export function compareProjects(a: { key: string; name: string }, b: { key: string; name: string }): number {
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

/**
 * Names as shown: two projects with the same name (two clones of one repository) get the folder
 * above theirs ("app — work", "app — personal"), or a short id when that does not tell them apart.
 */
export function displayNames(projects: readonly { key: string; name: string; path?: string }[]): Map<string, string> {
  const out = new Map<string, string>();
  const byName = new Map<string, { key: string; name: string; path?: string }[]>();
  for (const p of projects) {
    const n = p.name.toLowerCase();
    byName.set(n, [...(byName.get(n) ?? []), p]);
  }
  for (const group of byName.values()) {
    if (group.length === 1) {
      out.set(group[0].key, group[0].name);
      continue;
    }
    const parents = group.map((p) => nameFromPath(path.dirname(p.path ?? '')) || '');
    for (const [i, p] of group.entries()) {
      const parent = parents[i];
      const unique = parent && parents.filter((x) => x.toLowerCase() === parent.toLowerCase()).length === 1;
      out.set(p.key, `${p.name} — ${unique ? parent : hashKey(p.key).slice(0, 6)}`);
    }
  }
  return out;
}

/** What vscode.openFolder gets to bring a project's window to the front (or open one). */
export interface WindowTarget {
  /** A URI as the project's window published it (workspace file, or its one folder). */
  uri?: string;
  /** A folder path (a project that published nothing: the cwd of its sessions). */
  path?: string;
}

/**
 * A window with a workspace file (also one with a single folder) is found by VS Code only by that
 * file, a single-folder window only by its folder. A folder that is one of several in a multi-root
 * window is not found: VS Code would open a second window with it.
 */
export function windowTarget(p: { published?: PublishedProject; cwd?: string }): WindowTarget | undefined {
  const pub = p.published;
  if (pub?.workspaceFile) return { uri: pub.workspaceFile };
  if (pub && pub.folders.length === 1) return { uri: pub.folders[0] };
  if (!pub && p.cwd) return { path: p.cwd };
  return undefined;
}

/**
 * The file behind an untitled multi-root workspace ("untitled:<id>"): <user data>/Workspaces/<id>/
 * workspace.json. VS Code deletes it when that window closes without saving — then the workspace
 * cannot be opened again. globalStorage is <user data>/User/globalStorage/<extension id>.
 */
export function untitledWorkspaceFile(globalStorage: string, id: string): string | undefined {
  const clean = id.replace(/^\/+/, '');
  if (!ID_RE.test(clean)) return undefined;
  return path.join(globalStorage, '..', '..', '..', 'Workspaces', clean, 'workspace.json');
}

// ---------------------------------------------------------------------------------------------
// Open requests

export interface OpenRequest {
  v: 1;
  id: string;
  /** Key of the project whose window is to open the session. */
  project: string;
  session: string;
  at: number;
}

export const isSessionId = (s: unknown): s is string => typeof s === 'string' && ID_RE.test(s);

export function parseRequest(raw: unknown): OpenRequest | undefined {
  if (!isObj(raw) || raw.v !== 1 || !isSessionId(raw.id) || !isSessionId(raw.session)) return undefined;
  if (typeof raw.project !== 'string' || !raw.project || raw.project.length > 8192) return undefined;
  if (typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return undefined;
  return { v: 1, id: raw.id, project: raw.project, session: raw.session, at: raw.at };
}

export const requestFile = (dir: string, id: string): string => path.join(dir, `${id}.json`);

/** Writes a request (whole, in one rename: readers take only "*.json"); returns its id. */
export function writeRequest(dir: string, project: string, session: string, now: number, id = crypto.randomBytes(8).toString('hex')): string {
  const req: OpenRequest = { v: 1, id, project, session, at: now };
  writePrivate(requestFile(dir, id), JSON.stringify(req));
  return id;
}

/**
 * The mark a window creates to take a request. Created exclusively (O_EXCL — on Windows CreateFile
 * with CREATE_NEW): exactly one window can create it. A rename of the request is not enough on
 * Windows: Node renames through a handle opened first, so a window that opened the request before
 * another renamed it renames the same file again, and both think they took it (seen in CI).
 */
export const takenMark = (file: string): string => `${file}.taken`;
/** Marks outlive the requests (they expire after REQUEST_TTL_MS), so a late window still finds one. */
const MARK_TTL_MS = 2 * REQUEST_TTL_MS;

/** Is the request still there? (nobody claimed it, it did not expire) */
export const requestPending = (dir: string, id: string): boolean => {
  const file = requestFile(dir, id);
  return fs.existsSync(file) && !fs.existsSync(takenMark(file));
};

const expired = (at: number, now: number): boolean => now - at > REQUEST_TTL_MS || at - now > REQUEST_TTL_MS;

export interface ClaimResult {
  claimed: OpenRequest[];
  /** A request of ours could not be taken now (another program holds the file — Windows): try again soon. */
  retry: boolean;
}

/**
 * Takes the requests for this window's project: the window that creates the request's mark
 * (takenMark) has it, the others get EEXIST. The mark stays until cleanupRequests removes it, after
 * the request itself expired, so a window that read the request earlier cannot take it later.
 * Requests that expired are dropped by whoever sees them.
 */
export function claimRequests(dir: string, ownKey: string, now: number): ClaimResult {
  const out: ClaimResult = { claimed: [], retry: false };
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    let req: OpenRequest | undefined;
    let mtime = now;
    try {
      const st = fs.statSync(file);
      mtime = st.mtimeMs;
      req = st.size <= 64 * 1024 ? parseRequest(JSON.parse(fs.readFileSync(file, 'utf8'))) : undefined;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; // taken meanwhile
    }
    if (!req || expired(req.at, now)) {
      // not a request, or one nobody took in time
      if (!req && !expired(mtime, now)) continue;
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* held by another program (a virus scanner): next time */
      }
      continue;
    }
    if (req.project !== ownKey) continue;
    try {
      fs.closeSync(fs.openSync(takenMark(file), 'wx', 0o600));
    } catch (e) {
      // EEXIST: another window took it; anything else (EPERM, EBUSY: a virus scanner holds it): later
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') out.retry = true;
      continue;
    }
    // Ours now. Still there? Gone means it was taken under a mark that has since been cleaned up.
    if (!fs.existsSync(file)) continue;
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* held by another program: the mark keeps it taken, and it expires */
    }
    out.claimed.push(req);
  }
  return out;
}

/**
 * Leftovers: temp files of writers that were killed and files of an earlier version's claims, once
 * older than a request lives; the marks of taken requests once older than MARK_TTL_MS.
 */
export function cleanupRequests(dir: string, now: number): number {
  let n = 0;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    const mark = name.endsWith('.taken');
    if (!mark && !name.endsWith('.tmp') && !name.includes('.claimed-')) continue;
    const file = path.join(dir, name);
    try {
      if (now - fs.statSync(file).mtimeMs > (mark ? MARK_TTL_MS : REQUEST_TTL_MS)) {
        fs.rmSync(file, { force: true });
        n++;
      }
    } catch {
      /* gone */
    }
  }
  return n;
}
