import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { redact } from './core/diagnostics';
import * as model from './core/model';
import { findProjectDir, stateDir } from './core/paths';
import { AgentView, collectAgents, describeAction, EndCache, MetaIndex, newMetaIndex, visibleAgents } from './core/agents';
import { effectiveStatus, HookEvent, isActivityEvent, parseHookPayload, Status } from './core/status';
import { listTranscripts, Resume, TranscriptCache } from './core/transcripts';

const STATE_KEY = 'sessionTree.state.v1';
/** State files of sessions idle for this long are deleted (they are recreated on the next event). */
const STATE_FILE_TTL_MS = 30 * 24 * 3600 * 1000;
/** A new session appearing this soon after "New Claude Session" on a folder lands in that folder. */
const PENDING_PLACEMENT_MS = 3 * 60 * 1000;
/** Hook files of sub-agents are deleted after this long (state/<session>.agents/<agent>.json). */
const AGENT_FILE_TTL_MS = 24 * 3600 * 1000;
/** Sub-agents are looked for in sessions active this recently (or with sub-agent events). */
const AGENT_SESSION_WINDOW_MS = 3 * 3600 * 1000;
/** Sessions active within the same window keep a stable (alphabetical) order instead of swapping on every event. */
export const SORT_WINDOW_MS = 10 * 60 * 1000;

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
  private eventStamps = new Map<string, number>();
  /** session id → agent id → latest hook event of that sub-agent */
  private agentEvents = new Map<string, Map<string, HookEvent>>();
  private agentIndex = new Map<string, MetaIndex>();
  private agentFirstSeen = new Map<string, number>();
  private agentEnds: EndCache = new Map();
  private transcripts = new TranscriptCache();
  private projectDirs: string[] = [];
  private watchers = new Map<string, fs.FSWatcher>();
  private knownIds = new Set<string>();
  private initialized = false;
  private pending?: { folderId: string | null; at: number };
  private timer?: NodeJS.Timeout;
  /** When the refresh waiting in `timer` was first asked for. */
  private pendingSince = 0;
  private ticker?: NodeJS.Timeout;
  /** What the tree shows; change events fire only when this changes (no flicker on every hook event). */
  private signature = '';

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly log?: vscode.LogOutputChannel,
  ) {
    this.state = model.normalize(ctx.workspaceState.get(STATE_KEY));
  }

  start(): void {
    this.computeProjectDirs();
    this.refresh();
    this.ticker = setInterval(() => this.refresh(), 20_000);
  }

  dispose(): void {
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

  private watch(dir: string, delay: number): void {
    if (this.watchers.has(dir) || !fs.existsSync(dir)) return;
    try {
      const w = fs.watch(dir, { persistent: false }, () => this.scheduleRefresh(delay));
      w.on('error', (err) => {
        this.log?.warn(`Stopped watching ${redact(dir)}: ${err.message} (the 20 s refresh continues)`);
        w.close();
        this.watchers.delete(dir);
      });
      this.watchers.set(dir, w);
    } catch (err) {
      this.log?.warn(`Cannot watch ${redact(dir)}: ${err instanceof Error ? err.message : err} (the 20 s refresh continues)`);
    }
  }

  private readEvents(): void {
    const dir = stateDir();
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
    } catch {
      return;
    }
    const now = Date.now();
    const present = new Set<string>();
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
        const ev = parseHookPayload(fs.readFileSync(file, 'utf8'), st.mtimeMs);
        if (ev) this.events.set(ev.sessionId, ev);
        this.eventStamps.set(file, st.mtimeMs);
      } catch {
        /* being replaced right now — next refresh */
      }
    }
    this.readAgentEvents(dir, now, present);
    for (const file of [...this.eventStamps.keys()]) if (!present.has(file)) this.eventStamps.delete(file);
  }

  /** state/<session>.agents/<agent>.json — the latest event of every sub-agent. */
  private readAgentEvents(dir: string, now: number, present: Set<string>): void {
    let dirs: string[] = [];
    try {
      dirs = fs.readdirSync(dir).filter((n) => n.endsWith('.agents'));
    } catch {
      return;
    }
    for (const d of dirs) {
      const sid = d.slice(0, -'.agents'.length);
      const sub = path.join(dir, d);
      let names: string[] = [];
      try {
        names = fs.readdirSync(sub).filter((n) => n.endsWith('.json'));
      } catch {
        continue;
      }
      // one plain watcher per folder: recursive watching is unreliable on Linux with older Node
      this.watch(sub, 150);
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
          if (ev) map.set(aid, { ...ev, action: describeAction(text, ev.toolName) });
          this.eventStamps.set(file, st.mtimeMs);
        } catch {
          /* being replaced right now — next refresh */
        }
      }
      for (const aid of [...map.keys()]) if (!alive.has(aid)) map.delete(aid);
      if (!names.length) {
        try {
          fs.rmdirSync(sub);
          this.watchers.get(sub)?.close();
          this.watchers.delete(sub);
        } catch {
          /* not empty any more */
        }
      }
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
    const dirSet = new Set(this.projectDirs);

    const showAgents = cfg.get<boolean>('showSubagents', true);
    // bounded memory over a long day of workflows (the file system keeps the real start time)
    if (this.agentFirstSeen.size > 20_000) this.agentFirstSeen.clear();
    if (this.agentEnds.size > 20_000) this.agentEnds.clear();
    /** Sub-agents of a recently active session (or of one whose agents sent events). */
    const agentsOf = (id: string, projectDir: string | undefined, activityAt: number, event: HookEvent | undefined, interruptedAt?: number): AgentView[] => {
      const events = this.agentEvents.get(id) ?? new Map<string, HookEvent>();
      if (!showAgents || !projectDir || (!events.size && now - activityAt > AGENT_SESSION_WINDOW_MS)) return [];
      let index = this.agentIndex.get(id);
      if (!index) this.agentIndex.set(id, (index = newMetaIndex()));
      const all = collectAgents({
        dir: path.join(projectDir, id, 'subagents'),
        sessionId: id,
        events,
        now,
        staleAfterMs,
        parentEvent: event,
        parentInterruptedAt: interruptedAt,
        index,
        firstSeen: this.agentFirstSeen,
        ends: this.agentEnds,
      });
      return visibleAgents(all, now);
    };

    /** activityAt = last conversation message (or file time when the transcript has none). */
    const build = (id: string, title: string, activityAt: number, interrupted: boolean, resume?: Resume, projectDir?: string): SessionView => {
      const event = this.events.get(id);
      const status = effectiveStatus(event, {
        now,
        seenAt: this.state.seen[id],
        interruptedAt: interrupted ? activityAt : undefined,
        staleAfterMs,
      });
      const labelId = this.state.labels[id];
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
        agents: agentsOf(id, projectDir, Math.max(activityAt, event?.at ?? 0), event, interrupted ? activityAt : undefined),
      };
    };

    for (const dir of this.projectDirs) {
      for (const file of listTranscripts(dir)) {
        const info = this.transcripts.read(file);
        if (info) {
          const resume = { lastPrompt: info.lastPrompt, lastReply: info.lastReply, gitBranch: info.gitBranch };
          next.set(info.id, build(info.id, info.title, info.lastMessageAt ?? info.mtimeMs, info.interrupted, resume, dir));
        }
      }
    }
    // Sessions that already sent events but have no transcript yet (opened, nothing asked).
    for (const ev of this.events.values()) {
      if (next.has(ev.sessionId) || !ev.transcriptPath) continue;
      if (!dirSet.has(path.dirname(ev.transcriptPath)) || now - ev.at > 24 * 3600 * 1000) continue;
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
    const days = vscode.workspace.getConfiguration('sessionTree').get<number>('recentDays', 7);
    const cutoff = now - Math.max(0, days) * 24 * 3600 * 1000;
    const rows = [...this.sessions.values()]
      .map((v) =>
        [
          v.id,
          v.title,
          v.status,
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
