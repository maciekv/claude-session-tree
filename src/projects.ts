/**
 * "All projects" (sessionTree.showAllProjects), the part that talks to VS Code and the shared
 * folder: this window publishes its project (its folders, labels and "seen", where it is open),
 * reads what the other windows published and takes the requests to open a session that are meant
 * for it. The rules (keys, files, the claim) are in core/projects.ts.
 *
 * Nothing here runs while the setting is off: no files written, no folders watched, no timers.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { redact } from './core/diagnostics';
import type * as model from './core/model';
import * as core from './core/projects';

/** This window's project, as it is published. */
export interface OwnProject {
  key: string;
  hash: string;
  name: string;
  workspaceFile?: string;
  folders: string[];
  /** fsPaths of the folders on this machine */
  paths: string[];
}

/** A project another window published, and whether that window is open now. */
export interface PublishedView extends core.PublishedProject {
  /** Its window is open and takes open requests (its extension host is running). */
  open: boolean;
}

/** What the store needs from here (a stand-in in unit tests). */
export interface ProjectSource {
  readonly own?: OwnProject;
  published(): PublishedView[];
  publish(state: model.TreeState, dirs: readonly string[]): void;
}

/** Checks open requests and tidies the shared folder (as often as the store refreshes). */
const TICK_MS = 20_000;
/** Published files of closed windows are looked at for removal this often. */
const PRUNE_EVERY_MS = 3600_000;

/** What this window has open; undefined when there is nothing another window could be told about. */
export function currentProject(): OwnProject | undefined {
  const ws = vscode.workspace;
  const wf = ws.workspaceFile;
  const folders = ws.workspaceFolders ?? [];
  const place = (u: vscode.Uri): core.Place => ({ scheme: u.scheme, path: u.scheme === 'file' ? u.fsPath : u.path, uri: u.toString() });
  const key = core.projectKey({ workspaceFile: wf ? place(wf) : undefined, folders: folders.map((f) => place(f.uri)) });
  if (!key) return undefined;
  const paths = folders.filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
  return {
    key,
    hash: core.hashKey(key),
    name: ws.name || core.nameFromPath(paths[0] ?? '') || 'Project',
    workspaceFile: wf?.toString(),
    folders: folders.map((f) => f.uri.toString()),
    paths,
  };
}

export class ProjectHub implements ProjectSource, vscode.Disposable {
  /** globalStorageUri on disk: one folder for every window of this VS Code (none: the feature stays off). */
  readonly root?: string;
  private on = false;
  private disposed = false;
  private watchers = new Map<string, fs.FSWatcher>();
  private ticker?: NodeJS.Timeout;
  private claimTimer?: NodeJS.Timeout;
  /** Published files read: re-read only when they change (inode, size, time — a rename gives a new inode). */
  private files = new Map<string, { stamp: string; p?: core.PublishedProject }>();
  /** What this window wrote last (written again only when it changes). */
  private written?: { file: string; body: string; payload: Omit<core.PublishedProject, 'at'> };
  private prunedAt = 0;
  private failed = false;
  own?: OwnProject;
  private readonly publishedChanged = new vscode.EventEmitter<void>();
  /** Another window published a change. */
  readonly onDidChangePublished = this.publishedChanged.event;
  private readonly requested = new vscode.EventEmitter<core.OpenRequest[]>();
  /** Requests to open a session of this window's project, taken from the shared folder. */
  readonly onDidRequestOpen = this.requested.event;

  constructor(
    globalStorage: vscode.Uri | undefined,
    private readonly log?: vscode.LogOutputChannel,
  ) {
    // vscode-userdata on the desktop: a path on this machine all the same (fsPath)
    this.root = globalStorage && (globalStorage.scheme === 'file' || globalStorage.scheme === 'vscode-userdata') ? globalStorage.fsPath : undefined;
    this.own = currentProject();
  }

  get enabled(): boolean {
    return this.on;
  }

  /** Folders watched now (two while on, none while off) and whether the timer runs. */
  get activity(): { watchers: number; timer: boolean } {
    return { watchers: this.watchers.size, timer: !!this.ticker };
  }

  get projectsDir(): string | undefined {
    return this.root && path.join(this.root, core.PROJECTS_DIR);
  }

  get requestsDir(): string | undefined {
    return this.root && path.join(this.root, core.REQUESTS_DIR);
  }

  /** The workspace folders changed: this window may have another project now. */
  updateOwn(): void {
    const next = currentProject();
    if (this.written && this.written.payload.key !== next?.key) this.writeClosed();
    this.own = next;
  }

  /** Turned on: publish, watch, take requests. Off: no files, watchers or timers left; the published file says "closed". */
  setEnabled(on: boolean): void {
    if (on === this.on || this.disposed) return;
    this.on = on;
    if (!on) {
      this.stop();
      this.writeClosed();
      this.files.clear();
      return;
    }
    if (!this.root) return;
    this.ensureWatched();
    this.ticker = setInterval(() => this.tick(), TICK_MS);
    this.ticker.unref?.();
  }

  dispose(): void {
    if (this.disposed) return;
    this.stop();
    if (this.on) this.writeClosed();
    this.disposed = true;
    this.publishedChanged.dispose();
    this.requested.dispose();
  }

  private stop(): void {
    for (const w of this.watchers.values()) w.close();
    this.watchers.clear();
    if (this.ticker) clearInterval(this.ticker);
    if (this.claimTimer) clearTimeout(this.claimTimer);
    this.ticker = undefined;
    this.claimTimer = undefined;
  }

  private warn(what: string, err: unknown): void {
    if (this.failed) return; // once: a read-only folder fails every time
    this.failed = true;
    this.log?.warn(`All projects: ${what}: ${redact(err instanceof Error ? err.message : String(err))}`);
  }

  /** The two shared folders, watched (made again when they were removed; a watcher that failed is tried again on the tick). */
  private ensureWatched(): void {
    const projects = this.projectsDir;
    const requests = this.requestsDir;
    if (!projects || !requests) return;
    const ownFile = (): string | undefined => this.own && `${this.own.hash}.json`;
    // events are hints only (no name on some platforms, late on network drives): the tick backs them up
    this.watchDir(projects, (name) => {
      if (name && (!name.endsWith('.json') || name === ownFile())) return; // our own writes, temp files
      this.publishedChanged.fire();
    });
    this.watchDir(requests, (name) => {
      if (!name || name.endsWith('.json')) this.scheduleClaim(50);
    });
  }

  private watchDir(dir: string, onName: (name: string) => void): void {
    if (this.watchers.has(dir)) return;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const w = fs.watch(dir, { persistent: false }, (_event, name) => onName(name ? String(name) : ''));
      w.on('error', () => {
        w.close();
        if (this.watchers.get(dir) === w) this.watchers.delete(dir);
      });
      this.watchers.set(dir, w);
    } catch (err) {
      this.warn(`cannot watch ${dir}`, err);
    }
  }

  private scheduleClaim(delay: number): void {
    if (this.claimTimer || !this.on) return;
    this.claimTimer = setTimeout(() => {
      this.claimTimer = undefined;
      this.claimNow();
    }, delay);
    this.claimTimer.unref?.();
  }

  private tick(): void {
    if (!this.on) return;
    this.ensureWatched();
    this.claimNow();
    const now = Date.now();
    for (const dir of [this.requestsDir, this.projectsDir]) if (dir) core.cleanupRequests(dir, now);
    if (now - this.prunedAt > PRUNE_EVERY_MS) {
      this.prunedAt = now;
      this.pruneClosed(now);
    }
  }

  /** Takes the requests meant for this window's project (on start, on a change in the folder, on the tick). */
  claimNow(): void {
    const dir = this.requestsDir;
    if (!this.on || !dir || !this.own) return;
    const r = core.claimRequests(dir, this.own.key, Date.now());
    if (r.retry) this.scheduleClaim(1000);
    if (r.claimed.length) this.requested.fire(r.claimed);
  }

  /** Asks the window of a project to open one of its sessions; the request's id, or undefined when it could not be written. */
  request(projectKey: string, sessionId: string): string | undefined {
    const dir = this.requestsDir;
    if (!dir || !core.isSessionId(sessionId)) return undefined;
    try {
      return core.writeRequest(dir, projectKey, sessionId, Date.now());
    } catch (err) {
      this.warn('cannot write an open request', err);
      return undefined;
    }
  }

  /** Is the request still waiting (no window took it)? */
  pending(id: string): boolean {
    const dir = this.requestsDir;
    return !!dir && core.requestPending(dir, id);
  }

  /** Writes this window's project when it changed (the copy for other windows, see core/projects.ts). */
  publish(state: model.TreeState, dirs: readonly string[]): void {
    const dir = this.projectsDir;
    const own = this.own;
    if (!this.on || this.disposed || !dir || !own) return;
    const payload: Omit<core.PublishedProject, 'at'> = {
      v: 1,
      key: own.key,
      name: own.name,
      workspaceFile: own.workspaceFile,
      folders: own.folders,
      paths: own.paths,
      dirs: dirs.map((d) => path.basename(d)),
      state,
      pid: process.pid,
    };
    const body = core.publishedBody(payload);
    const file = path.join(dir, `${own.hash}.json`);
    if (this.written?.file === file && this.written.body === body && fs.existsSync(file)) return;
    try {
      core.writePrivate(file, JSON.stringify({ ...payload, at: Date.now() }));
      this.written = { file, body, payload: JSON.parse(body) };
    } catch (err) {
      this.warn('cannot publish this window', err);
    }
  }

  /**
   * The project is no longer answered here (the setting is off, the window closes, another folder
   * was opened): its file stays — its folders and labels are still shown elsewhere — without the pid.
   * Not when another window has meanwhile published the same project.
   */
  private writeClosed(): void {
    const w = this.written;
    this.written = undefined;
    if (!w) return;
    try {
      if (core.readPublished(w.file)?.pid !== process.pid) return;
      const { pid: _pid, ...closed } = w.payload;
      core.writePrivate(w.file, JSON.stringify({ ...closed, at: Date.now() }));
    } catch {
      /* the window is closing: nothing to do about it */
    }
  }

  /** What the other windows published (cheap: a file is parsed again only when it changed). */
  published(): PublishedView[] {
    const dir = this.projectsDir;
    if (!this.on || !dir) return [];
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const out: PublishedView[] = [];
    const present = new Set<string>();
    const ownKey = this.own?.key;
    for (const name of names) {
      if (!/^[0-9a-f]{16}\.json$/.test(name)) continue;
      const file = path.join(dir, name);
      let st: fs.Stats;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      present.add(file);
      const stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
      let entry = this.files.get(file);
      if (entry?.stamp !== stamp) this.files.set(file, (entry = { stamp, p: core.readPublished(file) }));
      const p = entry.p;
      if (!p || p.key === ownKey) continue;
      out.push({ ...p, open: p.pid !== process.pid && core.processAlive(p.pid) });
    }
    for (const file of [...this.files.keys()]) if (!present.has(file)) this.files.delete(file);
    return out;
  }

  /** Files of projects whose window is closed and that did not change for a long time go (no unbounded growth). */
  private pruneClosed(now: number): void {
    const dir = this.projectsDir;
    if (!dir) return;
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json') || (this.own && name === `${this.own.hash}.json`)) continue;
      const file = path.join(dir, name);
      try {
        if (now - fs.statSync(file).mtimeMs <= core.PUBLISHED_TTL_MS) continue;
        if (core.processAlive(core.readPublished(file)?.pid)) continue;
        fs.rmSync(file, { force: true });
      } catch {
        /* gone */
      }
    }
  }
}
