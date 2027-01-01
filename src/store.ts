import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as carry from './core/carry';
import { redact } from './core/diagnostics';
import * as model from './core/model';
import { findProjectDir, pathKey, projectsRoot, stateDir } from './core/paths';
import { compareProjects, DirCandidate, displayNames, groupDirs, hashKey, nameFromPath, projectListed, shownElsewhere, WindowTarget, windowTarget } from './core/projects';
import { ActivityKind, activityKind, AgentView, collectAgents, describeAction, EndCache, keepsRequestLine, MetaIndex, newMetaIndex, ParentSignals, sessionActivity, visibleAgents } from './core/agents';
import { makePrivate } from './core/hooks';
import { effectiveStatus, foldAgents, HookEvent, isActivityEvent, isSessionEvent, parseHookPayload, Status, statusFromEvent, unreadMarkHolds, wokeSinceHidden } from './core/status';
import { LiveProcess, ProcessRegistry } from './core/registry';
import { BackgroundTask, HookTask, hookTasks, reconcileTasks, taskLabel, TaskTracker } from './core/tasks';
import { listTranscripts, Resume, SessionInfo, TranscriptCache } from './core/transcripts';
import type { ProjectSource, PublishedView } from './projects';

const STATE_KEY = 'sessionTree.state.v1';
/** Set once this id has a tree of its own (made here or carried over): an earlier id's copy is never read again. */
const CARRIED_KEY = 'sessionTree.carried.v1';
/** State files of sessions idle for this long are deleted (they are recreated on the next event). */
const STATE_FILE_TTL_MS = 30 * 24 * 3600 * 1000;
/** The copy of the tree state (for a later id of the extension, see core/carry) is written this long after a change. */
const COPY_DELAY_MS = 1000;
/** A new session appearing this soon after "New Claude Session" on a folder lands in that folder. */
const PENDING_PLACEMENT_MS = 3 * 60 * 1000;
/** Hook files of sub-agents are deleted after this long (state/<session>.agents/<agent>.json). */
const AGENT_FILE_TTL_MS = 24 * 3600 * 1000;
/** A hook's temp file still there after this long was left by a hook that was killed: deleted. */
const TEMP_FILE_TTL_MS = 10 * 60 * 1000;
/** Sub-agents are looked for in sessions active this recently (or with sub-agent events, or a recent sub-agent folder). */
const AGENT_SESSION_WINDOW_MS = 3 * 3600 * 1000;
/** Folders of sub-agents are watched in sessions active this recently (or with agents in view). */
const AGENT_WATCH_WINDOW_MS = 30 * 60 * 1000;
/** A folder that could not be watched is tried again after this long (and the failure is logged once). */
const WATCH_RETRY_MS = 5 * 60 * 1000;
/** Sessions active within the same window keep a stable (alphabetical) order instead of swapping on every event. */
export const SORT_WINDOW_MS = 10 * 60 * 1000;
/**
 * Other projects (sessionTree.showAllProjects): their transcript folders are listed again this
 * often (the 20 s tick); in between, only the transcripts of sessions that sent a hook event are read.
 */
const OTHERS_LIST_MS = 19_000;
/** How recently a transcript folder of another project was written: its files are looked at again after this long. */
const HINT_RESCAN_MS = 5 * 60 * 1000;
/** A session of another project opened from here counts as seen at once; the mark is kept this long. */
const LOCAL_SEEN_MS = 24 * 3600 * 1000;
/** A background task whose start is this much before its process started was started by an earlier process of the session. */
const PROCESS_START_SLACK_MS = 5000;
/** Without Claude Code's registry of processes, background tasks are looked for in sessions active this recently. */
const TASK_FALLBACK_MS = 24 * 3600 * 1000;

/** Temp files of hooks that were killed between writing and renaming (<name>.<pid>.tmp). */
function removeOldTemps(dir: string, names: readonly string[], now: number): void {
  for (const name of names) {
    if (!name.endsWith('.tmp')) continue;
    const file = path.join(dir, name);
    try {
      if (now - fs.statSync(file).mtimeMs > TEMP_FILE_TTL_MS) fs.unlinkSync(file);
    } catch {
      /* gone already */
    }
  }
}

export interface SessionView {
  id: string;
  /** Finished because its turn stopped on an API error: Claude Code's word for it ('' when none). */
  apiError?: string;
  title: string;
  lastActivity: number;
  /** Last conversation message (or file time) — without hook events. */
  messageAt: number;
  status: Status;
  event?: HookEvent;
  folderId?: string;
  /** The transcript this view was read from (none for a session known only from its events). */
  file?: string;
  /** Placed by hand: it keeps its place at the top of its folder (TreeState.pins). */
  pinned?: boolean;
  label?: model.LabelDef;
  /** Its own colour (Colour…): the name shows in it rather than in its label's colour (TreeState.colors). */
  color?: model.ColorName;
  /** Last prompt, start of the last reply, git branch — for the tooltip. */
  resume?: Resume;
  /**
   * Sub-agents shown under the session: working ones and the ones that finished a moment ago — and
   * after them the tasks it started in the background that still run (AgentView.task).
   */
  agents: AgentView[];
  /**
   * How many tasks it started in the background still run (core/tasks.ts) — counted also when their
   * rows are not shown (sessionTree.showSubagents); none for a hidden session. Its status leaves them out.
   */
  backgroundTasks?: number;
  /** The status comes from a sub-agent (waiting for you / working), not from the session itself. */
  viaAgents?: boolean;
  /** What the session itself is doing or asks you ("Bash: Run the tests", "Allow? Edit tree.ts") — while it works or waits. */
  action?: string;
  /** What kind of thing `action` is (a shell command, an edit, a question…) — for the icon of the second line. */
  actionKind?: ActivityKind;
  /** "Mark as Unread": when it was marked — it shows as finished, not seen yet, because of that. */
  markedUnread?: number;
  /** "Hide Session": listed under "Hidden", counted nowhere (another project's hidden sessions are not shown at all). */
  hidden?: true;
  /**
   * When it last did something — its last message (not a compaction summary or a line Claude Code
   * adds on its own), a hook event of its own (not SessionStart / SessionEnd) or of a sub-agent, a
   * sub-agent's write: a hidden session comes back when this is later than the moment it was hidden.
   */
  workAt?: number;
}

/** Another project in the tree (sessionTree.showAllProjects): read-only here. */
export interface OtherProject {
  key: string;
  /** Short hash of the key: names its rows (their ids) and its remembered state. */
  hash: string;
  /** As shown: two projects of one name get the folder above theirs. */
  name: string;
  /** Its folders and labels as its window published them (empty when it published nothing). */
  state: model.TreeState;
  published: boolean;
  /** Its window is open and takes open requests. */
  open: boolean;
  /** Its folders on this machine (the cwd of its sessions when it published nothing). */
  paths: string[];
  /** What vscode.openFolder gets to show its window. */
  target?: WindowTarget;
  /** The sessions shown — as in its own window, without "Older". */
  sessions: Map<string, SessionView>;
}

/** Where the sessions being built belong: their folders, labels and "seen". */
interface Scope {
  tree: model.TreeState;
  /** When the user last looked at a session; Infinity: never "finished — not seen" (nothing is known about it). */
  seenAt(id: string): number | undefined;
  /** Watch the folders of its sub-agents: this window's sessions only (others refresh on hook events and the tick). */
  watch: boolean;
}

export class SessionStore implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  /** Something the tree shows changed (status, title, folder, label, order). */
  readonly onDidChange = this.changed.event;
  private readonly refreshed = new vscode.EventEmitter<void>();
  /** After every refresh, changed or not — used for time badges, which update row by row. */
  readonly onDidRefresh = this.refreshed.event;

  state: model.TreeState;
  private sessions = new Map<string, SessionView>();
  private events = new Map<string, HookEvent>();
  /** session id → a short line about its latest tool call or question (core/agents.ts sessionActivity), its kind, and the event's tool and time */
  private actions = new Map<string, { line: string; event: string; kind: ActivityKind; tool?: string; at: number }>();
  /**
   * What the latest Stop of a session listed as still running in the background (Claude Code 2.1.145),
   * with when each task was first listed (a task the transcript does not show has no start of its own).
   */
  private stopTasks = new Map<string, { at: number; tasks: HookTask[]; firstSeen: Map<string, number> }>();
  /** Latest SessionEnd per session, kept when the session resumes and writes newer events. */
  private sessionEnds = new Map<string, number>();
  private eventStamps = new Map<string, number>();
  /** session id → agent id → latest hook event of that sub-agent */
  private agentEvents = new Map<string, Map<string, HookEvent>>();
  private agentIndex = new Map<string, MetaIndex>();
  private agentEnds: EndCache = new Map();
  /** session id → whether its sub-agent folders changed lately (checked at most once a minute). */
  private agentDirCheck = new Map<string, { at: number; changed: boolean }>();
  /** Folders of sub-agents watched now (they come and go with the sessions' activity). */
  private agentWatched = new Set<string>();
  private watchFailedAt = new Map<string, number>();
  /** File → mtime at which it could not be parsed (read once more, then left until it changes). */
  private unreadable = new Map<string, number>();
  private transcripts = new TranscriptCache();
  /** The background tasks of sessions whose process runs, read from their transcripts as they grow. */
  private tasks = new TaskTracker();
  private registry = new ProcessRegistry();
  private projectDirs: string[] = [];
  /** The workspace folder of each of projectDirs (the same order). */
  private projectFolders: string[] = [];
  private watchers = new Map<string, fs.FSWatcher>();
  /** Watched sub-agent folder → its inode: removed by another window and made again, it needs a new watcher. */
  private watchedIno = new Map<string, number>();
  private knownIds = new Set<string>();
  private initialized = false;
  private pending?: { folderId: string | null; at: number };
  private timer?: NodeJS.Timeout;
  /** When the refresh waiting in `timer` was first asked for. */
  private pendingSince = 0;
  private ticker?: NodeJS.Timeout;
  /** What the tree shows; change events fire only when this changes (no flicker on every hook event). */
  private signature = '';
  private copyTimer?: NodeJS.Timeout;
  private copyFailed = false;
  private carryDone: boolean;
  /** The earlier id of the extension whose folders and labels this workspace started with. */
  readonly carriedFrom?: string;
  // sessionTree.showAllProjects
  private allOn = false;
  private othersList: OtherProject[] = [];
  /** session id → its project, for the sessions of other projects that are shown */
  private otherIndex = new Map<string, OtherProject>();
  private othersListedAt = 0;
  /** Set when the other projects must be listed again at the next refresh (turned on, folders changed). */
  private othersDirty = true;
  /** Transcript folders under ~/.claude/projects that are not this window's. */
  private rootDirs: string[] = [];
  /** Transcript folder → when its newest transcript was written (an upper bound of its activity). */
  private dirHints = new Map<string, { scannedAt: number; dirMtime: number; latest: number }>();
  /** Transcript folder of another project → its transcripts and their times (as of the last listing). */
  private otherFiles = new Map<string, { file: string; mtime: number }[]>();
  private otherInfos = new Map<string, SessionInfo>();
  /** Sessions whose hook files changed in the current refresh. */
  private touched = new Set<string>();
  /** Sessions of other projects opened from here: seen at once, before their window says so. */
  private localSeen = new Map<string, number>();
  private readonly emptyTree = model.emptyState();
  private started = false;
  /** All projects were turned off: the transcript cache forgets the other projects' files at the next refresh. */
  private pruneCache = false;

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly log?: vscode.LogOutputChannel,
    /** The other windows' projects (sessionTree.showAllProjects). */
    private readonly projects?: ProjectSource,
  ) {
    const stored = ctx.workspaceState.get(STATE_KEY);
    this.state = model.normalize(stored);
    // stored by a version before 0.16: its unused default labels were removed — written back at
    // once, so that happens only once (see model.normalize)
    if (model.prunesDefaultLabels(stored)) void ctx.workspaceState.update(STATE_KEY, this.state);
    this.carryDone = !!ctx.workspaceState.get(CARRIED_KEY) || model.hasContent(this.state);
    if (this.carryDone && !ctx.workspaceState.get(CARRIED_KEY)) void ctx.workspaceState.update(CARRIED_KEY, 'own');
    // No tree here yet under this id: the folders and labels an earlier id (a .vsix) left. Checked
    // on every start until this id has a tree: with both installed, the earlier one may write its
    // copy only after this one started.
    const dir = this.storageDir();
    if (!this.carryDone && dir && ctx.extension) {
      const earlier = carry.readEarlierCopy(dir, ctx.extension.id);
      const state = earlier && model.normalize(earlier.raw);
      if (earlier && state && model.hasContent(state)) {
        this.state = state;
        this.carriedFrom = earlier.id;
        this.carryDone = true;
        void ctx.workspaceState.update(STATE_KEY, this.state);
        void ctx.workspaceState.update(CARRIED_KEY, earlier.id);
      }
    }
  }

  start(): void {
    this.started = true;
    makePrivate(stateDir());
    this.computeProjectDirs();
    this.refresh();
    this.ticker = setInterval(() => this.refresh(), 20_000);
    this.writeCopy();
  }

  /** This extension's folder in the workspace's storage (none when no folder is open). */
  storageDir(): string | undefined {
    const uri = this.ctx.storageUri;
    return uri && uri.scheme === 'file' ? uri.fsPath : undefined;
  }

  /** Keeps a copy of the tree state for a later id of the extension (see core/carry), and for the other windows. */
  writeCopy(): void {
    if (this.copyTimer) clearTimeout(this.copyTimer);
    this.copyTimer = undefined;
    this.publish();
    const dir = this.storageDir();
    if (!dir) return;
    try {
      carry.writeCopy(dir, this.state);
    } catch (e) {
      if (!this.copyFailed) this.log?.warn(`Could not keep a copy of the folders and labels: ${redact(String(e))}`);
      this.copyFailed = true;
    }
  }

  dispose(): void {
    if (this.copyTimer) this.writeCopy();
    if (this.timer) clearTimeout(this.timer);
    if (this.ticker) clearInterval(this.ticker);
    for (const w of this.watchers.values()) w.close();
    this.watchers.clear();
    this.changed.dispose();
    this.refreshed.dispose();
  }

  computeProjectDirs(): void {
    const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');
    this.projectDirs = folders.map((f) => findProjectDir(f.uri.fsPath));
    this.projectFolders = folders.map((f) => f.uri.fsPath);
    this.othersDirty = true;
  }

  /** Publishes this window's project for the other windows (only while sessionTree.showAllProjects is on). */
  publish(): void {
    if (this.allOn) this.projects?.publish(this.state, this.projectDirs);
  }

  /** sessionTree.showAllProjects: list the other projects too (one refresh), or forget them. */
  setAllProjects(on: boolean): void {
    if (on === this.allOn) return;
    this.allOn = on;
    this.othersDirty = true;
    if (!on) {
      this.othersList = [];
      this.otherIndex.clear();
      this.otherFiles.clear();
      this.otherInfos.clear();
      this.dirHints.clear();
      this.localSeen.clear();
      this.pruneCache = true;
    }
    if (!this.started) return; // start() lists them
    this.refresh();
    this.publish();
  }

  get allProjects(): boolean {
    return this.allOn;
  }

  /** This window's project (its key, name and folders), when it has one. */
  get ownProject(): ProjectSource['own'] {
    return this.projects?.own;
  }

  /** The other projects listed, in their order (none while the setting is off). */
  others(): readonly OtherProject[] {
    return this.othersList;
  }

  other(key: string): OtherProject | undefined {
    return this.othersList.find((p) => p.key === key);
  }

  /** The project of a session of another project that is shown. */
  projectOf(sessionId: string): OtherProject | undefined {
    return this.otherIndex.get(sessionId);
  }

  /** A session shown anywhere in the tree: this window's or another project's. */
  lookup(id: string): SessionView | undefined {
    return this.sessions.get(id) ?? this.otherIndex.get(id)?.sessions.get(id);
  }

  /** Every session the tree shows the status of: this window's, and with all projects on the others' too. */
  shown(): SessionView[] {
    const own = [...this.sessions.values()];
    if (!this.othersList.length) return own;
    return [...own, ...this.othersList.flatMap((p) => [...p.sessions.values()])];
  }

  /** A session of another project was opened from here: it counts as seen at once (its window marks it too). */
  markSeenElsewhere(id: string): void {
    const v = this.otherIndex.get(id)?.sessions.get(id);
    if (!v) return;
    this.localSeen.set(id, Date.now());
    if (v.status === 'done') this.refresh();
  }

  /** Claude Code's transcript folders for the folders open in this window. */
  get transcriptDirs(): readonly string[] {
    return this.projectDirs;
  }

  get hasWorkspace(): boolean {
    return this.projectDirs.length > 0;
  }

  /**
   * Debounced, but never put off for more than a second: with many sub-agents events can come
   * without a pause, and each one moved the refresh further away.
   */
  scheduleRefresh(delay = 400): void {
    const now = Date.now();
    if (this.timer) {
      if (now - this.pendingSince >= 1000) return; // overdue: let the waiting refresh run
      clearTimeout(this.timer);
    } else {
      this.pendingSince = now;
    }
    this.timer = setTimeout(() => this.refresh(), delay);
  }

  /**
   * One plain watcher per folder (recursive watching is unreliable on Linux with older Node).
   * `ignore` skips changes that need no refresh (e.g. transcripts being written).
   */
  private watch(dir: string, delay: number, ignore?: (name: string) => boolean): void {
    if (this.watchers.has(dir)) return;
    const failedAt = this.watchFailedAt.get(dir);
    if (failedAt !== undefined && Date.now() - failedAt < WATCH_RETRY_MS) return;
    if (!fs.existsSync(dir)) return;
    const failed = (err: unknown, what: string): void => {
      // logged once per folder: on Linux the inotify limit makes every try fail
      if (!this.watchFailedAt.has(dir)) this.log?.warn(`${what} ${redact(dir)}: ${redact(err instanceof Error ? err.message : String(err))} (the 20 s refresh continues)`);
      if (this.watchFailedAt.size > 1000) this.watchFailedAt.clear();
      this.watchFailedAt.set(dir, Date.now());
    };
    const self = path.basename(dir);
    try {
      const w: fs.FSWatcher = fs.watch(dir, { persistent: false }, (event, name) => {
        // the folder itself was removed or moved (Linux reports it so): this watcher sees nothing
        // more, also when a folder of that name is made again (ext4 may give it the same inode)
        if (event === 'rename' && name && String(name) === self) {
          if (this.watchers.get(dir) === w) this.unwatch(dir);
        } else if (ignore && name && ignore(String(name))) return;
        this.scheduleRefresh(delay);
      });
      w.on('error', (err) => {
        failed(err, 'Stopped watching');
        w.close();
        if (this.watchers.get(dir) === w) this.watchers.delete(dir);
      });
      this.watchers.set(dir, w);
    } catch (err) {
      failed(err, 'Cannot watch');
    }
  }

  private unwatch(dir: string): void {
    this.watchers.get(dir)?.close();
    this.watchers.delete(dir);
    this.watchedIno.delete(dir);
  }

  private readEvents(): void {
    const dir = stateDir();
    let all: string[] = [];
    try {
      all = fs.readdirSync(dir);
    } catch {
      return;
    }
    const names = all.filter((n) => n.endsWith('.json'));
    const now = Date.now();
    removeOldTemps(dir, all, now);
    const present = new Set<string>();
    this.readAgentEvents(dir, now, present);
    for (const name of names) {
      const file = path.join(dir, name);
      present.add(file);
      let st: fs.Stats;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (now - st.mtimeMs > STATE_FILE_TTL_MS) {
        try {
          fs.unlinkSync(file);
        } catch {
          /* ignore */
        }
        continue;
      }
      if (this.eventStamps.get(file) === st.mtimeMs) continue;
      try {
        const text = fs.readFileSync(file, 'utf8');
        const ev = parseHookPayload(text, st.mtimeMs);
        if (!ev && this.retryLater(file, st.mtimeMs)) continue;
        if (ev) this.touched.add(ev.sessionId);
        if (ev && isSessionEvent(ev)) {
          this.events.set(ev.sessionId, ev);
          if (ev.event === 'Stop') this.noteStopTasks(ev, text);
          // the permission-prompt notification comes a few seconds after the request and names only
          // the tool: the request's line (with the file name) stays when it was seen — that request's
          if (!keepsRequestLine(this.actions.get(ev.sessionId), ev, text)) {
            const line = sessionActivity(text, ev);
            if (line) this.actions.set(ev.sessionId, { line, event: ev.event, kind: activityKind(ev, text) ?? 'tool', tool: ev.toolName, at: ev.at });
            else this.actions.delete(ev.sessionId);
          }
        }
        if (ev?.event === 'SessionEnd' && !ev.agentId) this.sessionEnds.set(ev.sessionId, Math.max(this.sessionEnds.get(ev.sessionId) ?? 0, ev.at));
        this.eventStamps.set(file, st.mtimeMs);
      } catch {
        /* being replaced right now — next refresh */
      }
    }
    for (const file of [...this.eventStamps.keys()]) if (!present.has(file)) this.eventStamps.delete(file);
  }

  /**
   * A state file that could not be read may be half-written (a writer that does not replace it
   * atomically): read it once more a moment later — the change already woke the watcher.
   */
  private retryLater(file: string, mtime: number): boolean {
    if (this.unreadable.get(file) === mtime) return false;
    if (this.unreadable.size > 1000) this.unreadable.clear();
    this.unreadable.set(file, mtime);
    this.scheduleRefresh(300);
    return true;
  }

  /** state/<session>.agents/<agent>.json — the latest event of every sub-agent. */
  private readAgentEvents(dir: string, now: number, present: Set<string>): void {
    let dirs: string[] = [];
    try {
      dirs = fs.readdirSync(dir).filter((n) => n.endsWith('.agents'));
    } catch {
      return;
    }
    const listed = new Set<string>();
    for (const d of dirs) {
      const sid = d.slice(0, -'.agents'.length);
      const sub = path.join(dir, d);
      let all: string[] = [];
      let subSt: fs.Stats;
      try {
        all = fs.readdirSync(sub);
        subSt = fs.statSync(sub);
      } catch {
        continue;
      }
      const ino = subSt.ino;
      removeOldTemps(sub, all, now);
      listed.add(sub);
      // the folder was removed (by another window) and made again: the old watcher sees nothing
      if (this.watchedIno.has(sub) && this.watchedIno.get(sub) !== ino) this.unwatch(sub);
      this.watch(sub, 150);
      if (this.watchers.has(sub)) this.watchedIno.set(sub, ino);
      // <agent>.ask: when the agent last asked for permission (written by the hook)
      for (const name of all.filter((n) => n.endsWith('.ask'))) {
        const file = path.join(sub, name);
        try {
          const at = fs.statSync(file).mtimeMs;
          if (now - at > AGENT_FILE_TTL_MS) fs.unlinkSync(file);
        } catch {
          /* gone */
        }
      }
      const names = all.filter((n) => n.endsWith('.json'));
      let map = this.agentEvents.get(sid);
      if (!map) this.agentEvents.set(sid, (map = new Map()));
      const alive = new Set<string>();
      for (const name of names) {
        const file = path.join(sub, name);
        let st: fs.Stats;
        try {
          st = fs.statSync(file);
        } catch {
          continue;
        }
        if (now - st.mtimeMs > AGENT_FILE_TTL_MS) {
          try {
            fs.unlinkSync(file);
          } catch {
            /* ignore */
          }
          continue;
        }
        present.add(file);
        const aid = name.slice(0, -'.json'.length);
        alive.add(aid);
        if (this.eventStamps.get(file) === st.mtimeMs) continue;
        try {
          const text = fs.readFileSync(file, 'utf8');
          const ev = parseHookPayload(text, st.mtimeMs);
          if (!ev && this.retryLater(file, st.mtimeMs)) continue;
          if (ev) {
            // the stop takes the place of the agent's last tool event in its file: its line keeps
            // what it did last (when this window saw it)
            const before = ev.event === 'SubagentStop' ? map.get(aid) : undefined;
            const line = before ? { line: before.line, lineKind: before.lineKind } : { line: sessionActivity(text, ev), lineKind: activityKind(ev, text) };
            map.set(aid, { ...ev, action: describeAction(text, ev.toolName), ...line });
          }
          this.touched.add(sid);
          this.eventStamps.set(file, st.mtimeMs);
        } catch {
          /* being replaced right now — next refresh */
        }
      }
      for (const aid of [...map.keys()]) if (!alive.has(aid)) map.delete(aid);
      // an empty folder unchanged for a day goes (the hook's mkdir -p does not touch an existing
      // folder, so a shorter wait could remove it under the hook's write — which the hook retries)
      if (!names.length && !all.some((n) => n.endsWith('.ask')) && now - subSt.mtimeMs > AGENT_FILE_TTL_MS) {
        // its watcher first: on Windows a folder removed while a watcher holds it stays "pending
        // delete" until the watcher closes, and the hook could not make it again meanwhile
        this.unwatch(sub);
        try {
          fs.rmdirSync(sub);
          listed.delete(sub);
        } catch {
          /* not empty any more */
        }
      }
    }
    // folders gone (removed here or by another window): their watchers are dead (Linux) and their events old
    const prefix = dir + path.sep;
    for (const w of [...this.watchers.keys()]) if (w.startsWith(prefix) && w.endsWith('.agents') && !listed.has(w)) this.unwatch(w);
    for (const sid of [...this.agentEvents.keys()]) if (!listed.has(path.join(dir, `${sid}.agents`))) this.agentEvents.delete(sid);
  }

  /** Did a sub-agent folder of the session change lately? (cheap check for sessions idle for hours) */
  private agentDirsChanged(id: string, projectDir: string, now: number): boolean {
    const c = this.agentDirCheck.get(id);
    if (c && now - c.at < 60_000) return c.changed;
    const sub = path.join(projectDir, id, 'subagents');
    const mtime = (p: string): number => {
      try {
        return fs.statSync(p).mtimeMs;
      } catch {
        return 0;
      }
    };
    // a new agent of an older workflow run changes only that run's folder
    const wf = path.join(sub, 'workflows');
    let runs: string[] = [];
    try {
      runs = fs.readdirSync(wf);
    } catch {
      /* no workflows */
    }
    const runDirs = runs.map((r) => path.join(wf, r));
    let changed = now - Math.max(mtime(sub), mtime(wf), ...runDirs.map(mtime)) < 10 * 60_000;
    // an agent that works for hours writes only its transcript (the folders change when one starts)
    if (!changed) {
      for (const d of [sub, ...runDirs.filter((r) => now - mtime(r) < AGENT_FILE_TTL_MS)]) {
        let names: string[] = [];
        try {
          names = fs.readdirSync(d);
        } catch {
          continue;
        }
        if (names.some((n) => n.endsWith('.jsonl') && now - mtime(path.join(d, n)) < 10 * 60_000)) {
          changed = true;
          break;
        }
      }
    }
    if (this.agentDirCheck.size > 20_000) this.agentDirCheck.clear();
    this.agentDirCheck.set(id, { at: now, changed });
    return changed;
  }

  /**
   * Watches where Claude Code writes a session's sub-agents, so a new agent shows at once (its
   * first hook event can come many seconds after it started). Transcripts being written are
   * ignored: hook events and the 20 s refresh cover them.
   */
  private watchAgentDirs(id: string, projectDir: string, index: MetaIndex | undefined, wanted: Set<string>): void {
    const transcript = (name: string) => name.endsWith('.jsonl');
    const sessionDir = path.join(projectDir, id);
    const sub = path.join(sessionDir, 'subagents');
    const add = (dir: string, ignore?: (name: string) => boolean) => {
      wanted.add(dir);
      this.watch(dir, 150, ignore);
    };
    // the session folder also gets tool results, which need no refresh
    const agentFolders = (name: string) => name !== 'subagents' && name !== 'workflows';
    if (!fs.existsSync(sub)) {
      add(sessionDir, agentFolders); // no agent yet: wait for the folder
      return;
    }
    add(sub, transcript);
    add(path.join(sub, 'workflows'));
    for (const run of index?.runs ?? []) add(run, transcript);
    // a workflow run ends with <session>/workflows/<run>.json (the folder comes with the first one)
    if (index?.runs.length) {
      const runFiles = path.join(sessionDir, 'workflows');
      if (fs.existsSync(runFiles)) add(runFiles);
      else add(sessionDir, agentFolders);
    }
  }

  refresh(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const dir of this.projectDirs) this.watch(dir, 800);
    this.watch(stateDir(), 150);
    this.touched.clear();
    this.readEvents();
    // Claude Code's processes (once a refresh), and the transcripts read for background tasks
    const live = this.registry.read();
    const tracked = new Set<string>();

    const cfg = vscode.workspace.getConfiguration('sessionTree');
    const staleAfterMs = Math.max(1, cfg.get<number>('staleMinutes', 15)) * 60_000;
    const now = Date.now();
    const next = new Map<string, SessionView>();
    const dirSet = new Set(this.projectDirs.map((d) => pathKey(d)));

    const showAgents = cfg.get<boolean>('showSubagents', true);
    const showActivity = cfg.get<boolean>('showSessionActivity', true);
    // bounded memory over a long day of workflows
    if (this.agentEnds.size > 20_000) this.agentEnds.clear();
    if (this.sessionEnds.size > 20_000) this.sessionEnds.clear();
    if (this.actions.size > 20_000) this.actions.clear();
    if (this.stopTasks.size > 20_000) this.stopTasks.clear();
    const wantedDirs = new Set<string>();
    const noEvents = new Map<string, HookEvent>();
    /**
     * Sub-agents of a recently active session (or of one whose agents sent events, or whose agent
     * folders changed) — also when they are not shown: their status counts for the session.
     */
    const agentsOf = (id: string, projectDir: string | undefined, activityAt: number, event: HookEvent | undefined, interruptedAt?: number, parent?: ParentSignals, watch = true): AgentView[] => {
      if (!projectDir) return [];
      const events = this.agentEvents.get(id) ?? noEvents;
      let index = this.agentIndex.get(id);
      const recent = now - activityAt <= AGENT_SESSION_WINDOW_MS;
      if (!events.size && !recent && !index?.live.size && !this.agentDirsChanged(id, projectDir, now)) return [];
      if (!index) this.agentIndex.set(id, (index = newMetaIndex()));
      const all = collectAgents({
        dir: path.join(projectDir, id, 'subagents'),
        sessionId: id,
        events,
        now,
        staleAfterMs,
        parentEvent: event,
        parentInterruptedAt: interruptedAt,
        parentEndedAt: this.sessionEnds.get(id),
        parent,
        index,
        ends: this.agentEnds,
      });
      if (watch && (now - activityAt <= AGENT_WATCH_WINDOW_MS || index.live.size)) this.watchAgentDirs(id, projectDir, index, wantedDirs);
      return visibleAgents(all, now);
    };

    /** A background task's row under its session, like a working agent's (by the privacy rules of the session's activity). */
    const taskRow = (sessionId: string, t: BackgroundTask): AgentView => ({
      id: t.id,
      sessionId,
      description: taskLabel(t, showActivity),
      type: t.tool,
      background: true,
      status: 'running',
      startedAt: t.startedAt,
      lastAt: t.startedAt,
      task: t.tool,
    });

    const ownScope: Scope = { tree: this.state, seenAt: (id) => this.state.seen[id], watch: true };
    /**
     * activityAt = last conversation message (or file time when the transcript has none); `resume`
     * and `workAt` (the transcript's last message of the conversation itself, SessionInfo.lastWorkAt)
     * come with a session that has a transcript (not with one known only from its events).
     */
    const build = (id: string, title: string, activityAt: number, end: { interrupted: boolean; apiError?: string; file?: string }, resume?: Resume, workAt?: number, projectDir?: string, parent?: ParentSignals, scope = ownScope): SessionView => {
      const event = this.events.get(id);
      const seenAt = scope.seenAt(id);
      let own = effectiveStatus(event, {
        now,
        seenAt,
        interruptedAt: end.interrupted ? activityAt : undefined,
        // the last message is Claude Code's error message: its time
        apiErrorAt: end.apiError !== undefined ? activityAt : undefined,
        staleAfterMs,
      });
      const apiError = end.apiError !== undefined && own === 'done' && event?.event !== 'Stop' ? end.apiError : undefined;
      const agents = agentsOf(id, projectDir, Math.max(activityAt, event?.at ?? 0), event, end.interrupted ? activityAt : undefined, parent, scope.watch);
      // When it last did something — a message of the conversation, a hook event, a sub-agent's write
      // (its status alone is no new work). A session known only from its events has no message time:
      // its time is its event's, maybe the SessionStart of a reload.
      const did = Math.max(this.eventSignal(id), workAt ?? 0, ...agents.map((a) => a.lastAt));
      // "Mark as Unread": a quiet session shows as finished, not seen yet, while the mark holds (also
      // without hooks): until seen or until it does something — also what it did while no window read
      // its events (a terminal session that then ended leaves only its SessionEnd). A published state
      // of another version may lack the maps.
      const unreadAt = scope.tree.unread?.[id];
      const markedUnread = own === 'idle' && unreadMarkHolds(unreadAt, seenAt, did) ? unreadAt : undefined;
      if (markedUnread !== undefined) own = 'done';
      const status = foldAgents(own, agents);
      // "Hide Session": hidden until it does something — and never while it waits for you. An event can
      // carry a time before the hide's stamp and still be read only after it (the hook renames into
      // place a file it wrote a moment before): the session would wait hidden, counted nowhere. Its
      // status alone brings back no other session: an old event never shows as waiting again
      // (staleMinutes turns only "no signal" into working), and hide() takes no session that waits.
      const hiddenAt = scope.tree.hidden?.[id];
      const hidden = hiddenAt !== undefined && status !== 'waiting' && !wokeSinceHidden(hiddenAt, did);
      // Tasks it started in the background that still run: rows after its agents', not its status (a
      // dev server left running is no work) — and none for a hidden session (read all the same: when it
      // comes back, a task started long before is still known).
      const running = this.runningTasks(id, projectDir, activityAt, agents, live, tracked, now);
      const tasks = hidden ? [] : running;
      const labelId = scope.tree.labels[id];
      // only while the session itself works or waits: a finished, seen or interrupted one shows nothing
      const act = showActivity && (own === 'running' || own === 'waiting' || own === 'stale') ? this.actions.get(id) : undefined;
      return {
        id,
        title,
        lastActivity: Math.max(activityAt, event && isActivityEvent(event) ? event.at : 0),
        messageAt: activityAt,
        status,
        event,
        folderId: scope.tree.placement[id],
        file: end.file,
        pinned: scope.tree.pins[id] !== undefined || undefined,
        label: labelId ? scope.tree.labelDefs.find((l) => l.id === labelId) : undefined,
        color: scope.tree.colors?.[id],
        resume,
        agents: showAgents ? [...agents, ...tasks.map((t) => taskRow(id, t))] : [],
        backgroundTasks: tasks.length || undefined,
        apiError,
        viaAgents: status !== own || undefined,
        action: act?.line,
        actionKind: act?.kind,
        markedUnread,
        hidden: hidden || undefined,
        workAt: did,
      };
    };

    const ownFiles = new Set<string>();
    for (const dir of this.projectDirs) {
      for (const file of listTranscripts(dir)) {
        ownFiles.add(file);
        const info = this.transcripts.read(file);
        if (info) {
          const resume = { lastPrompt: info.lastPrompt, lastReply: info.lastReply, gitBranch: info.gitBranch };
          next.set(info.id, build(info.id, info.title, info.lastMessageAt ?? info.mtimeMs, info, resume, info.lastWorkAt, dir, info.agentSignals));
        }
      }
    }
    // Sessions that already sent events but have no transcript yet (opened, nothing asked).
    for (const ev of this.events.values()) {
      if (next.has(ev.sessionId) || !ev.transcriptPath) continue;
      if (!dirSet.has(pathKey(path.dirname(ev.transcriptPath))) || now - ev.at > 24 * 3600 * 1000) continue;
      if (ev.event === 'SessionEnd') continue;
      next.set(ev.sessionId, build(ev.sessionId, ev.sessionTitle || 'New session', ev.at, { interrupted: false }, undefined, undefined, path.dirname(ev.transcriptPath)));
    }

    // A mark "unread" that no longer holds (seen since, or the session did something since) and a
    // hidden session that did something since (build) are forgotten — only for sessions read now (a
    // transcript folder that cannot be read for a moment loses nothing). Not a mark that holds while
    // the session shows otherwise for a moment (an old event read as working again): it shows again.
    let marks = false;
    for (const id of Object.keys(this.state.unread)) {
      const v = next.get(id);
      if (v && !unreadMarkHolds(this.state.unread[id], this.state.seen[id], v.workAt ?? 0)) {
        delete this.state.unread[id];
        marks = true;
      }
    }
    for (const id of Object.keys(this.state.hidden)) {
      const v = next.get(id);
      if (v && !v.hidden) {
        delete this.state.hidden[id];
        marks = true;
      }
    }

    // "New Claude Session" on a folder → the next new session goes there.
    let placed = false;
    for (const id of next.keys()) {
      if (this.knownIds.has(id)) continue;
      this.knownIds.add(id);
      if (this.initialized && this.pending && now - this.pending.at < PENDING_PLACEMENT_MS) {
        model.placeSession(this.state, id, this.pending.folderId);
        next.get(id)!.folderId = this.state.placement[id];
        this.pending = undefined;
        placed = true;
      }
    }
    this.initialized = true;
    if (placed || marks) this.persist();

    if (this.pruneCache) {
      this.pruneCache = false;
      this.transcripts.retain(ownFiles);
    }
    // the other projects (sessionTree.showAllProjects): the same rules, read-only
    let foreign = new Set<string>();
    if (this.allOn && this.projects) {
      foreign = this.refreshOthers(now, next, ownFiles, (id, info, dir, scope) =>
        info
          ? build(id, info.title, info.lastMessageAt ?? info.mtimeMs, info, { lastPrompt: info.lastPrompt, lastReply: info.lastReply, gitBranch: info.gitBranch }, info.lastWorkAt, dir, info.agentSignals, scope)
          : build(id, this.events.get(id)?.sessionTitle || 'New session', this.events.get(id)?.at ?? now, { interrupted: false }, undefined, undefined, dir, undefined, scope),
      );
    } else if (this.othersList.length) {
      this.othersList = [];
      this.otherIndex.clear();
    }

    // agent folders of sessions no longer active, and sessions gone: stop watching, forget
    for (const dir of [...this.agentWatched]) if (!wantedDirs.has(dir)) this.unwatch(dir);
    this.agentWatched = wantedDirs;
    for (const id of [...this.agentIndex.keys()]) if (!next.has(id) && !foreign.has(id)) this.agentIndex.delete(id);
    this.tasks.retain(tracked, now);

    this.sessions = next;
    const sig = this.computeSignature(now);
    if (sig !== this.signature) {
      this.signature = sig;
      this.changed.fire();
    }
    this.refreshed.fire();
  }

  /**
   * The sessions of the other projects (sessionTree.showAllProjects), by the same rules as this
   * window's. Cheap on purpose: transcript folders that were not written within recentDays and
   * have nothing going on are only looked at every few minutes (their newest file time); listed
   * folders are listed again on the 20 s tick; in between, only the transcript of a session that
   * sent a hook event is read again. Returns the ids of every session built (their sub-agent
   * caches are kept).
   */
  private refreshOthers(
    now: number,
    ownSessions: ReadonlyMap<string, SessionView>,
    ownFiles: ReadonlySet<string>,
    build: (id: string, info: SessionInfo | undefined, dir: string, scope: Scope) => SessionView,
  ): Set<string> {
    const src = this.projects!;
    const days = vscode.workspace.getConfiguration('sessionTree').get<number>('recentDays', 7);
    const cutoff = now - Math.max(0, days) * 24 * 3600 * 1000;
    const root = projectsRoot();
    const ownDirs = this.projectDirs.map((d) => path.basename(d));
    let full = this.othersDirty || now - this.othersListedAt >= OTHERS_LIST_MS;
    if (!full) {
      // a hook event from a transcript folder not seen yet: a project that just started — list again now
      const known = new Set([...this.rootDirs, ...ownDirs].map((d) => pathKey(d)));
      for (const id of this.touched) {
        const tp = this.events.get(id)?.transcriptPath;
        const d = tp ? path.basename(path.dirname(tp)) : '';
        if (d && !known.has(pathKey(d)) && fs.existsSync(path.join(root, d))) {
          full = true;
          break;
        }
      }
    }
    const ownPaths = src.own?.paths ?? (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
    const published = src.published();
    if (full) {
      this.othersListedAt = now;
      this.othersDirty = false;
      const own = new Set(ownDirs.map((d) => pathKey(d)));
      let names: string[] = [];
      try {
        names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
      } catch {
        /* no transcripts yet */
      }
      this.rootDirs = names.filter((n) => !own.has(pathKey(n)));
      this.updateHints(root, now);
    }

    // the latest hook event of every session, by transcript folder
    const eventsIn = new Map<string, HookEvent[]>();
    for (const ev of this.events.values()) {
      if (!ev.transcriptPath) continue;
      const d = pathKey(path.basename(path.dirname(ev.transcriptPath)));
      const list = eventsIn.get(d);
      if (list) list.push(ev);
      else eventsIn.set(d, [ev]);
    }
    // a folder's published project (for "seen": a session finished but not seen keeps its project listed)
    const pubOf = new Map<string, PublishedView>();
    for (const g of groupDirs({ dirs: ownDirs, paths: ownPaths }, published, [])) {
      for (const d of g.dirs) if (g.published) pubOf.set(pathKey(d), g.published as PublishedView);
    }
    const seenAt = (pub: PublishedView, id: string): number | undefined => {
      const at = Math.max(pub.state.seen[id] ?? 0, this.localSeen.get(id) ?? 0);
      return at || undefined;
    };
    /** Can a session's latest event make it show: work within recentDays, or something going on? */
    const eventShows = (ev: HookEvent, pub: PublishedView | undefined): boolean => {
      if (isActivityEvent(ev) && ev.at >= cutoff) return true;
      if (this.agentEvents.has(ev.sessionId)) return true;
      const raw = statusFromEvent(ev);
      if (raw === 'running' || raw === 'waiting') return true;
      return raw === 'done' && !!pub && (seenAt(pub, ev.sessionId) ?? 0) < ev.at;
    };
    /**
     * A session marked as unread in its window that is still marked — not seen since, no hook event
     * since — and still here (its transcript, or an event naming this folder): as a finished one not
     * seen yet, however old (eventShows). A mark of a session gone stops counting. Only whether the
     * folder is read: the session's build decides, by its messages too.
     */
    const markShows = (dir: string, pub: PublishedView | undefined): boolean => {
      if (!pub) return false;
      for (const [id, at] of Object.entries(pub.state.unread ?? {})) {
        if (!unreadMarkHolds(at, seenAt(pub, id), this.eventSignal(id))) continue;
        if (fs.existsSync(path.join(root, dir, `${id}.jsonl`)) || (eventsIn.get(pathKey(dir)) ?? []).some((ev) => ev.sessionId === id)) return true;
      }
      return false;
    };
    /** Anything going on in the folder, or written within recentDays? Only then are its transcripts read. */
    const candidate = (dir: string): boolean => {
      const k = pathKey(dir);
      if ((this.dirHints.get(k)?.latest ?? 0) >= cutoff) return true;
      if (markShows(dir, pubOf.get(k))) return true;
      return (eventsIn.get(k) ?? []).some((ev) => eventShows(ev, pubOf.get(k)));
    };
    const candidates = this.rootDirs.filter(candidate);
    const isCandidate = new Set(candidates.map((d) => pathKey(d)));
    // Sub-agents are looked for in sessions written this recently (agentsOf): such a session may work
    // through them with recentDays at 0.
    const writtenSince = Math.min(cutoff, now - AGENT_SESSION_WINDOW_MS);
    /**
     * Can the session show at all? Only then is its transcript read and the session built. A loose one
     * not written within recentDays with nothing going on would be under "Older" in its own window,
     * which is not shown here — most transcripts of a project are such. Its last activity is never
     * later than its file time and its latest event, its status comes from its events.
     */
    const mayShow = (id: string, mtime: number, tree: model.TreeState, pub: PublishedView | undefined): boolean => {
      if (mtime >= writtenSince || tree.placement[id] || tree.unread?.[id] !== undefined || tree.pins?.[id] !== undefined || this.agentEvents.has(id)) return true;
      const ev = this.events.get(id);
      return !!ev && eventShows(ev, pub);
    };

    // transcripts of a folder with their times: listed again on the tick (a session that started
    // since then: its first events name its transcript)
    const listed = new Set<string>();
    const keepFiles = new Set<string>();
    const mtimeOf = (file: string): number | undefined => {
      try {
        return fs.statSync(file).mtimeMs;
      } catch {
        return undefined; // gone
      }
    };
    const filesOf = (name: string): { file: string; mtime: number }[] => {
      const k = pathKey(name);
      const dir = path.join(root, name);
      let files = this.otherFiles.get(k);
      if ((full && !listed.has(k)) || !files) {
        files = [];
        for (const file of listTranscripts(dir)) {
          const mtime = mtimeOf(file);
          if (mtime !== undefined) files.push({ file, mtime });
        }
        this.otherFiles.set(k, files);
      } else if (!full && !listed.has(k)) {
        for (const ev of eventsIn.get(k) ?? []) {
          const f = path.join(dir, path.basename(ev.transcriptPath!));
          if (!this.touched.has(ev.sessionId) || files.some((x) => x.file === f)) continue;
          const mtime = mtimeOf(f);
          if (mtime !== undefined) files.push({ file: f, mtime });
        }
      }
      listed.add(k);
      return files;
    };
    /** A transcript, through the cache: read again on the tick and when its session sent an event (once a refresh). */
    const infoOf = (file: string): SessionInfo | undefined => {
      let info = this.otherInfos.get(file);
      if (keepFiles.has(file)) return info;
      keepFiles.add(file);
      if (full || !info || this.touched.has(path.basename(file, '.jsonl'))) {
        info = this.transcripts.read(file);
        if (info) this.otherInfos.set(file, info);
        else this.otherInfos.delete(file);
      }
      return info;
    };

    // folders nobody published are named after the cwd their sessions ran in: the newest transcripts tell it
    const found: DirCandidate[] = candidates
      .filter((d) => !pubOf.has(pathKey(d)))
      .map((d) => {
        let cwd: string | undefined;
        for (const f of [...filesOf(d)].sort((a, b) => b.mtime - a.mtime).slice(0, 5)) if ((cwd = infoOf(f.file)?.cwd)) break;
        const ev = (eventsIn.get(pathKey(d)) ?? []).find((e) => e.cwd);
        return { dir: d, cwd: cwd ?? ev?.cwd };
      });

    const built = new Set<string>();
    const projects: OtherProject[] = [];
    for (const g of groupDirs({ dirs: ownDirs, paths: ownPaths }, published, found)) {
      if (!g.dirs.some((d) => isCandidate.has(pathKey(d)))) continue; // nothing going on there
      const pub = g.published as PublishedView | undefined;
      const scope: Scope = {
        tree: pub ? pub.state : this.emptyTree,
        // nothing published, nothing known about what was seen: a finished session is not "new"
        seenAt: pub ? (id) => seenAt(pub, id) : () => Infinity,
        watch: false,
      };
      const sessions = new Map<string, SessionView>();
      for (const d of g.dirs) {
        const dir = path.join(root, d);
        for (const { file, mtime } of filesOf(d)) {
          const id = path.basename(file, '.jsonl');
          if (ownSessions.has(id) || built.has(id) || !mayShow(id, mtime, scope.tree, pub)) continue; // never twice; nothing that cannot show
          const info = infoOf(file);
          if (!info) continue;
          built.add(info.id);
          const v = build(info.id, info, dir, scope);
          if (!v.hidden) sessions.set(info.id, v); // hidden in its own window: not shown here either
        }
        // sessions that already sent events but have no transcript yet (opened, nothing asked)
        for (const ev of eventsIn.get(pathKey(d)) ?? []) {
          if (sessions.has(ev.sessionId) || ownSessions.has(ev.sessionId) || built.has(ev.sessionId)) continue;
          if (now - ev.at > 24 * 3600 * 1000 || ev.event === 'SessionEnd') continue;
          built.add(ev.sessionId);
          const v = build(ev.sessionId, undefined, dir, scope);
          if (!v.hidden) sessions.set(ev.sessionId, v);
        }
      }
      const all = [...sessions.values()];
      if (!projectListed(all, cutoff)) continue;
      projects.push({
        key: g.key,
        hash: hashKey(g.key),
        name: pub ? pub.name : nameFromPath(g.cwd ?? '') || g.dirs[0],
        state: scope.tree,
        published: !!pub,
        open: !!pub?.open,
        paths: pub ? pub.paths : g.cwd ? [g.cwd] : [],
        target: windowTarget(g),
        sessions: new Map(all.filter((v) => shownElsewhere(v, cutoff)).map((v) => [v.id, v])),
      });
    }
    // this window's project takes part: another "shop-app" is told apart from it too
    const ownName = src.own ? [{ key: src.own.key, name: src.own.name, path: src.own.paths[0] }] : [];
    const names = displayNames([...ownName, ...projects.map((p) => ({ key: p.key, name: p.name, path: p.paths[0] }))]);
    for (const p of projects) p.name = names.get(p.key) ?? p.name;
    projects.sort(compareProjects);
    this.othersList = projects;
    this.otherIndex = new Map(projects.flatMap((p) => [...p.sessions.keys()].map((id) => [id, p] as [string, OtherProject])));

    if (full) {
      // forget what is no longer listed (bounded memory however many projects there were)
      for (const k of [...this.otherFiles.keys()]) if (!listed.has(k)) this.otherFiles.delete(k);
      for (const f of [...this.otherInfos.keys()]) if (!keepFiles.has(f)) this.otherInfos.delete(f);
      this.transcripts.retain(new Set([...ownFiles, ...keepFiles]));
      for (const [id, at] of [...this.localSeen]) if (now - at > LOCAL_SEEN_MS) this.localSeen.delete(id);
    }
    return built;
  }

  /**
   * The tasks a session started in the background that still run (core/tasks.ts). They die with
   * Claude Code's process of the session, and nothing is written then: they count only while that
   * process runs (core/registry.ts), and only those it started — one started by an earlier process
   * of a resumed session is gone. Without the registry (Claude Code before it), until a SessionEnd of
   * the session, looked for only in sessions active within the last day (`activityAt`: its last
   * message, else its file time). A background agent shown as a sub-agent row is not listed twice.
   * Only these transcripts are read for tasks (`tracked`).
   */
  private runningTasks(
    id: string,
    projectDir: string | undefined,
    activityAt: number,
    agents: readonly AgentView[],
    live: ReadonlyMap<string, LiveProcess[]> | undefined,
    tracked: Set<string>,
    now: number,
  ): BackgroundTask[] {
    if (!projectDir) return [];
    const file = path.join(projectDir, `${id}.jsonl`);
    let since: number;
    if (live) {
      const procs = live.get(id);
      if (!procs?.length) return [];
      since = Math.min(...procs.map((p) => p.startedAt ?? 0)) - PROCESS_START_SLACK_MS;
    } else {
      if (now - activityAt > TASK_FALLBACK_MS) return [];
      since = this.sessionEnds.get(id) ?? 0;
    }
    tracked.add(file);
    let tasks = this.tasks.read(file, now) ?? [];
    // its turn ended with a Stop that listed what still runs: that list, as the transcript knows each
    // task (it ends a task listed then, too); without the list (an older Claude Code, a list cut off
    // with the event) or after the Stop, the transcript alone
    const event = this.events.get(id);
    const stop = this.stopTasks.get(id);
    if (stop && event?.event === 'Stop' && event.at === stop.at && stop.at > since) {
      tasks = reconcileTasks(stop.tasks, tasks, this.tasks.ended(file), (t) => stop.firstSeen.get(t) ?? stop.at, now);
    }
    return tasks.filter((t) => t.startedAt > since && !(t.tool === 'Agent' && agents.some((a) => a.id === t.taskId)));
  }

  /** A Stop of the session: what it lists as running in the background, when that can be read. */
  private noteStopTasks(ev: HookEvent, text: string): void {
    const tasks = hookTasks(text);
    const before = this.stopTasks.get(ev.sessionId)?.firstSeen;
    if (!tasks) {
      // no list to go by (the transcript alone), but when each task was first listed stays
      if (before) this.stopTasks.set(ev.sessionId, { at: -1, tasks: [], firstSeen: before });
      else this.stopTasks.delete(ev.sessionId);
      return;
    }
    const firstSeen = new Map<string, number>();
    for (const t of tasks) firstSeen.set(t.taskId, before?.get(t.taskId) ?? ev.at);
    this.stopTasks.set(ev.sessionId, { at: ev.at, tasks, firstSeen });
  }

  /** When each transcript folder was last written (its newest file): read again when the folder changed or every few minutes. */
  private updateHints(root: string, now: number): void {
    const present = new Set<string>();
    for (const name of this.rootDirs) {
      const k = pathKey(name);
      present.add(k);
      const dir = path.join(root, name);
      let dirMtime = 0;
      try {
        dirMtime = fs.statSync(dir).mtimeMs;
      } catch {
        continue;
      }
      const h = this.dirHints.get(k);
      if (h && h.dirMtime === dirMtime && now - h.scannedAt < HINT_RESCAN_MS) continue;
      let latest = 0;
      for (const f of listTranscripts(dir)) {
        try {
          latest = Math.max(latest, fs.statSync(f).mtimeMs);
        } catch {
          /* gone */
        }
      }
      this.dirHints.set(k, { scannedAt: now, dirMtime, latest });
    }
    for (const k of [...this.dirHints.keys()]) if (!present.has(k)) this.dirHints.delete(k);
  }

  /** Deliberately without the time badge — badges change every minute and are updated per row (SessionDecorations). */
  private computeSignature(now: number): string {
    const cfg = vscode.workspace.getConfiguration('sessionTree');
    const days = cfg.get<number>('recentDays', 7);
    const cutoff = now - Math.max(0, days) * 24 * 3600 * 1000;
    // The second line of a session that is not working or waiting shows where it stopped (Claude's
    // reply, your prompt or the branch): only then, and only with the line on — Claude writes its
    // reply into the transcript many times while it works, and nothing else shows it.
    const secondLine = cfg.get<boolean>('showSecondLine', false);
    const row = (v: SessionView): string =>
      [
        v.id,
        v.title,
        v.status,
        v.action ?? '',
        v.actionKind ?? '',
        v.viaAgents ? 'a' : '',
        secondLine && v.status !== 'running' && v.status !== 'waiting' ? `${v.resume?.lastReply ?? ''}\u0003${v.resume?.lastPrompt ?? ''}\u0003${v.resume?.gitBranch ?? ''}` : '',
        v.folderId ?? '',
        v.hidden ? 'h' : '',
        // a mark that ends while the session stays finished (a new Stop): its tab in front makes it seen now
        v.markedUnread !== undefined ? 'u' : '',
        v.label?.id ?? '',
        v.color ?? '',
        v.backgroundTasks ?? '',
        Math.floor(v.lastActivity / SORT_WINDOW_MS),
        v.lastActivity < cutoff ? 'o' : '',
        v.agents.map((a) => `${a.id}:${a.status}:${a.action ?? ''}:${a.line ?? ''}:${a.lineKind ?? ''}:${a.description}`).join(','),
      ].join('\u0001');
    const rows = [...this.sessions.values()].map(row).sort();
    // other projects: which ones, in which order, their folders, labels and sessions
    const others = this.othersList.map((p) =>
      [p.key, p.name, JSON.stringify(p.state.folders), JSON.stringify(p.state.labelDefs), JSON.stringify(p.state.pins), ...[...p.sessions.values()].map(row).sort()].join('\u0004'),
    );
    // the pins with their places: a move within the pinned ones changes nothing else
    return `${JSON.stringify(this.state.folders)}\u0002${JSON.stringify(this.state.labelDefs)}\u0002${JSON.stringify(this.state.pins)}\u0002${rows.join('\u0002')}\u0005${others.join('\u0005')}`;
  }

  persist(): void {
    void this.ctx.workspaceState.update(STATE_KEY, this.state);
    if (!this.carryDone && model.hasContent(this.state)) {
      this.carryDone = true;
      void this.ctx.workspaceState.update(CARRIED_KEY, 'own');
    }
    if (this.copyTimer) clearTimeout(this.copyTimer);
    this.copyTimer = setTimeout(() => this.writeCopy(), COPY_DELAY_MS);
    this.copyTimer.unref?.();
  }

  /** Persist + rebuild views (labels / placement changed). */
  commit(): void {
    this.persist();
    this.refresh();
  }

  all(): SessionView[] {
    return [...this.sessions.values()];
  }

  /** The transcript of one of this window's sessions and the workspace folder it ran in, or undefined (none, or not in this window's project). */
  transcriptOf(id: string): { file: string; folder: string } | undefined {
    // the file the tree shows the session from (with a transcript in two project dirs: that one)
    const file = this.sessions.get(id)?.file;
    if (!file || !fs.existsSync(file)) return undefined;
    const dir = pathKey(path.dirname(file));
    const i = this.projectDirs.findIndex((d) => pathKey(d) === dir);
    return i >= 0 ? { file, folder: this.projectFolders[i] } : undefined;
  }

  /**
   * Does a Claude Code process have this session open (in a tab, a terminal or another window)?
   * undefined: it cannot be told — Claude Code before its registry of processes (core/registry.ts).
   */
  processRuns(id: string): boolean | undefined {
    const live = this.registry.read();
    return live ? (live.get(id)?.length ?? 0) > 0 : undefined;
  }

  get(id: string): SessionView | undefined {
    return this.sessions.get(id);
  }

  expectNewSessionIn(folderId: string | null): void {
    this.pending = { folderId, at: Date.now() };
  }

  markSeen(ids: string[]): void {
    const now = Date.now();
    let changed = false;
    for (const id of ids) {
      const s = this.sessions.get(id);
      if (!s) continue;
      this.state.seen[id] = now;
      delete this.state.unread[id]; // seen: a mark "unread" is over
      if (s.status === 'done') changed = true;
    }
    if (changed) this.commit();
    else this.persist();
  }

  /**
   * Marks finished sessions as seen when their Claude tab is the active one. A session marked as
   * unread only when its tab has just become active (`tabChanged`), not while it stays in front: it
   * may have been marked while its tab was the active one.
   */
  markSeenByTabLabel(label: string, tabChanged = true): void {
    const ids = this.all()
      .filter((s) => s.status === 'done' && (tabChanged || s.markedUnread === undefined) && model.tabShowsTitle(label, s.title))
      .map((s) => s.id);
    if (ids.length) this.markSeen(ids);
  }

  /**
   * When something last happened in a session by its hook events (0: never): an event of its own
   * (not SessionStart / SessionEnd, which a reload fires too) or of one of its sub-agents.
   */
  private eventSignal(id: string): number {
    const ev = this.events.get(id);
    let at = ev && isActivityEvent(ev) ? ev.at : 0;
    for (const a of this.agentEvents.get(id)?.values() ?? []) at = Math.max(at, a.at);
    return at;
  }

  /**
   * "Mark as Unread": quiet sessions of this window show as finished, not seen yet (not hidden ones).
   * As they are now: what was written since the last refresh (a prompt just sent, a permission
   * request) is read first, or the mark would be stamped after it and outlast it. Stamped as of
   * before that refresh: an event written while it runs, after it read the state folder, is newer.
   */
  markUnread(ids: string[]): void {
    const now = Date.now();
    this.refresh();
    let changed = false;
    for (const id of ids) {
      const v = this.sessions.get(id);
      if (!v || v.hidden || v.status !== 'idle') continue;
      // as of its latest message, event and sub-agent write too: one stamped a moment ahead (a file
      // time) does not end the mark at once
      this.state.unread[id] = Math.max(now, v.workAt ?? 0, this.eventSignal(id));
      changed = true;
    }
    if (changed) this.commit();
  }

  /** "Mark as Read": finished sessions of this window not seen yet count as seen, as when opened (not hidden ones). */
  markRead(ids: string[]): void {
    const done = ids.filter((id) => {
      const v = this.sessions.get(id);
      return !!v && !v.hidden && v.status === 'done';
    });
    if (done.length) this.markSeen(done);
  }

  /**
   * "Hide Session": sessions of this window that neither work nor wait go under "Hidden", their
   * folder and label kept. Only this tree changes: nothing of Claude Code's is touched. As they are
   * now (markUnread): a session that started working or asks for permission since the last refresh
   * is not hidden — stamped after that event, it would stay hidden and counted nowhere while it waits.
   * Stamped as of before that refresh: an event written while it runs, after it read the state
   * folder, is newer and brings the session back (one that asks for something comes back anyway).
   */
  hide(ids: string[]): void {
    const now = Date.now();
    this.refresh();
    let changed = false;
    for (const id of ids) {
      const v = this.sessions.get(id);
      if (!v || v.hidden || v.status === 'running' || v.status === 'waiting') continue;
      // as of its latest message, event and sub-agent write too (see markUnread)
      this.state.hidden[id] = Math.max(now, v.lastActivity, v.workAt ?? 0, this.eventSignal(id));
      changed = true;
    }
    if (changed) this.commit();
  }

  /** "Unhide Session": back where it was (its folder, else the top level or "Older"). */
  unhide(ids: string[]): void {
    let changed = false;
    for (const id of ids) {
      if (this.state.hidden[id] === undefined) continue;
      delete this.state.hidden[id];
      changed = true;
    }
    if (changed) this.commit();
  }

  /**
   * The sessions that count — the badge, the status bar, ⌥⌘J: every session shown but this window's
   * hidden ones (another project's hidden sessions are not shown at all).
   */
  counted(): SessionView[] {
    return this.shown().filter((v) => !v.hidden);
  }

  /** What needs you, in the whole tree (with all projects on, the other projects too) — hidden sessions not counted. */
  counts(): { running: number; waiting: number; done: number } {
    const c = { running: 0, waiting: 0, done: 0 };
    for (const s of this.counted()) {
      if (s.status === 'running') c.running++;
      else if (s.status === 'waiting') c.waiting++;
      else if (s.status === 'done') c.done++;
    }
    return c;
  }
}
