import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as carry from './core/carry';
import { redact } from './core/diagnostics';
import * as model from './core/model';
import { findProjectDir, pathKey, stateDir } from './core/paths';
import { ActivityKind, activityKind, AgentView, collectAgents, describeAction, EndCache, MetaIndex, newMetaIndex, ParentSignals, sessionActivity, visibleAgents } from './core/agents';
import { makePrivate } from './core/hooks';
import { effectiveStatus, foldAgents, HookEvent, isActivityEvent, isSessionEvent, parseHookPayload, Status } from './core/status';
import { listTranscripts, Resume, TranscriptCache } from './core/transcripts';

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
  title: string;
  lastActivity: number;
  /** Last conversation message (or file time) — without hook events. */
  messageAt: number;
  status: Status;
  event?: HookEvent;
  folderId?: string;
  label?: model.LabelDef;
  /** Last prompt, start of the last reply, git branch — for the tooltip. */
  resume?: Resume;
  /** Sub-agents shown under the session: working ones and the ones that finished a moment ago. */
  agents: AgentView[];
  /** The status comes from a sub-agent (waiting for you / working), not from the session itself. */
  viaAgents?: boolean;
  /** What the session itself is doing or asks you ("Bash: Run the tests", "Allow? Edit tree.ts") — while it works or waits. */
  action?: string;
  /** What kind of thing `action` is (a shell command, an edit, a question…) — for the icon of the second line. */
  actionKind?: ActivityKind;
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
  /** session id → a short line about its latest tool call or question (core/agents.ts sessionActivity) and its kind */
  private actions = new Map<string, { line: string; event: string; kind: ActivityKind }>();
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
  private projectDirs: string[] = [];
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

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly log?: vscode.LogOutputChannel,
  ) {
    this.state = model.normalize(ctx.workspaceState.get(STATE_KEY));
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

  /** Keeps a copy of the tree state for a later id of the extension (see core/carry). */
  writeCopy(): void {
    if (this.copyTimer) clearTimeout(this.copyTimer);
    this.copyTimer = undefined;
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
    const folders = vscode.workspace.workspaceFolders ?? [];
    this.projectDirs = folders.filter((f) => f.uri.scheme === 'file').map((f) => findProjectDir(f.uri.fsPath));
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
        if (ev && isSessionEvent(ev)) {
          this.events.set(ev.sessionId, ev);
          // the permission-prompt notification comes a few seconds after the request and names only
          // the tool: the request's line (with the file name) stays when it was seen
          const keep = ev.event === 'Notification' && ev.notificationType === 'permission_prompt' && this.actions.get(ev.sessionId)?.event === 'PermissionRequest';
          if (!keep) {
            const line = sessionActivity(text, ev);
            if (line) this.actions.set(ev.sessionId, { line, event: ev.event, kind: activityKind(ev) ?? 'tool' });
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
          if (ev) map.set(aid, { ...ev, action: describeAction(text, ev.toolName) });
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
    this.readEvents();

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
    const wantedDirs = new Set<string>();
    const noEvents = new Map<string, HookEvent>();
    /**
     * Sub-agents of a recently active session (or of one whose agents sent events, or whose agent
     * folders changed) — also when they are not shown: their status counts for the session.
     */
    const agentsOf = (id: string, projectDir: string | undefined, activityAt: number, event: HookEvent | undefined, interruptedAt?: number, parent?: ParentSignals): AgentView[] => {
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
      if (now - activityAt <= AGENT_WATCH_WINDOW_MS || index.live.size) this.watchAgentDirs(id, projectDir, index, wantedDirs);
      return visibleAgents(all, now);
    };

    /** activityAt = last conversation message (or file time when the transcript has none). */
    const build = (id: string, title: string, activityAt: number, interrupted: boolean, resume?: Resume, projectDir?: string, parent?: ParentSignals): SessionView => {
      const event = this.events.get(id);
      const own = effectiveStatus(event, {
        now,
        seenAt: this.state.seen[id],
        interruptedAt: interrupted ? activityAt : undefined,
        staleAfterMs,
      });
      const agents = agentsOf(id, projectDir, Math.max(activityAt, event?.at ?? 0), event, interrupted ? activityAt : undefined, parent);
      const status = foldAgents(own, agents);
      const labelId = this.state.labels[id];
      // only while the session itself works or waits: a finished, seen or interrupted one shows nothing
      const act = showActivity && (own === 'running' || own === 'waiting' || own === 'stale') ? this.actions.get(id) : undefined;
      return {
        id,
        title,
        lastActivity: Math.max(activityAt, event && isActivityEvent(event) ? event.at : 0),
        messageAt: activityAt,
        status,
        event,
        folderId: this.state.placement[id],
        label: labelId ? this.state.labelDefs.find((l) => l.id === labelId) : undefined,
        resume,
        agents: showAgents ? agents : [],
        viaAgents: status !== own || undefined,
        action: act?.line,
        actionKind: act?.kind,
      };
    };

    for (const dir of this.projectDirs) {
      for (const file of listTranscripts(dir)) {
        const info = this.transcripts.read(file);
        if (info) {
          const resume = { lastPrompt: info.lastPrompt, lastReply: info.lastReply, gitBranch: info.gitBranch };
          next.set(info.id, build(info.id, info.title, info.lastMessageAt ?? info.mtimeMs, info.interrupted, resume, dir, info.agentSignals));
        }
      }
    }
    // Sessions that already sent events but have no transcript yet (opened, nothing asked).
    for (const ev of this.events.values()) {
      if (next.has(ev.sessionId) || !ev.transcriptPath) continue;
      if (!dirSet.has(pathKey(path.dirname(ev.transcriptPath))) || now - ev.at > 24 * 3600 * 1000) continue;
      if (ev.event === 'SessionEnd') continue;
      next.set(ev.sessionId, build(ev.sessionId, ev.sessionTitle || 'New session', ev.at, false, undefined, path.dirname(ev.transcriptPath)));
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
    if (placed) this.persist();

    // agent folders of sessions no longer active, and sessions gone: stop watching, forget
    for (const dir of [...this.agentWatched]) if (!wantedDirs.has(dir)) this.unwatch(dir);
    this.agentWatched = wantedDirs;
    for (const id of [...this.agentIndex.keys()]) if (!next.has(id)) this.agentIndex.delete(id);

    this.sessions = next;
    const sig = this.computeSignature(now);
    if (sig !== this.signature) {
      this.signature = sig;
      this.changed.fire();
    }
    this.refreshed.fire();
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
    const rows = [...this.sessions.values()]
      .map((v) =>
        [
          v.id,
          v.title,
          v.status,
          v.action ?? '',
          v.actionKind ?? '',
          v.viaAgents ? 'a' : '',
          secondLine && v.status !== 'running' && v.status !== 'waiting' ? `${v.resume?.lastReply ?? ''}\u0003${v.resume?.lastPrompt ?? ''}\u0003${v.resume?.gitBranch ?? ''}` : '',
          v.folderId ?? '',
          v.label?.id ?? '',
          Math.floor(v.lastActivity / SORT_WINDOW_MS),
          v.lastActivity < cutoff ? 'o' : '',
          v.agents.map((a) => `${a.id}:${a.status}:${a.action ?? ''}:${a.description}`).join(','),
        ].join('\u0001'),
      )
      .sort();
    return `${JSON.stringify(this.state.folders)}\u0002${JSON.stringify(this.state.labelDefs)}\u0002${rows.join('\u0002')}`;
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
      if (s.status === 'done') changed = true;
    }
    if (changed) this.commit();
    else this.persist();
  }

  /** Marks finished sessions as seen when their Claude tab is the active one. */
  markSeenByTabLabel(label: string): void {
    const ids = this.all()
      .filter((s) => s.status === 'done' && model.tabShowsTitle(label, s.title))
      .map((s) => s.id);
    if (ids.length) this.markSeen(ids);
  }

  counts(): { running: number; waiting: number; done: number } {
    const c = { running: 0, waiting: 0, done: 0 };
    for (const s of this.sessions.values()) {
      if (s.status === 'running') c.running++;
      else if (s.status === 'waiting') c.waiting++;
      else if (s.status === 'done') c.done++;
    }
    return c;
  }
}
