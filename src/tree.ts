import * as vscode from 'vscode';
import { agentCounts, type AgentView } from './core/agents';
import { redact } from './core/diagnostics';
import * as model from './core/model';
import { hashKey } from './core/projects';
import { agentLine, apiErrorText, lineKey, SecondLine, secondLine, SecondLineOptions, tasksText } from './core/secondline';
import { Status } from './core/status';
import { ago, agoText, compactAgo } from './core/time';
import { otherSessionRowKey, projectRowKey, sessionRowKey, ViewStateStore } from './core/viewstate';
import { OtherProject, SessionStore, SessionView, SORT_WINDOW_MS } from './store';

export type Node =
  | { kind: 'folder'; id: string }
  | { kind: 'session'; id: string }
  | { kind: 'agent'; sessionId: string; id: string }
  /** The second line under a session (sessionTree.showSecondLine): always its first child. */
  | { kind: 'line'; sessionId: string }
  /** The second line under a sub-agent (sessionTree.showSubagentSecondLine): its only child. */
  | { kind: 'aline'; sessionId: string; id: string }
  | { kind: 'older' }
  /** "Hidden": the sessions you hid, at the very bottom (after "Older"). */
  | { kind: 'hidden' }
  | { kind: 'setup' }
  /** A project (sessionTree.showAllProjects): this window's own, or another one; key = the project's key. */
  | { kind: 'project'; key: string }
  // Rows of another project — read-only here; project = its key. Kinds of their own, so no command
  // that changes folders or labels ever takes one for a row of this window.
  | { kind: 'xfolder'; project: string; id: string }
  | { kind: 'xsession'; project: string; id: string }
  | { kind: 'xagent'; project: string; sessionId: string; id: string }
  | { kind: 'xline'; project: string; sessionId: string }
  | { kind: 'xaline'; project: string; sessionId: string; id: string };

const MIME = 'application/vnd.code.tree.sessiontree.view';
export const SESSION_SCHEME = 'claude-session';
export const FOLDER_SCHEME = 'claude-session-folder';
export const AGENT_SCHEME = 'claude-session-agent';
/** Second lines (of sessions and sub-agents): their text is always grey (SessionDecorations). */
export const LINE_SCHEME = 'claude-session-line';

/** What a collapsed folder shows instead of its icon — the most urgent thing inside first. */
const INSIDE_ORDER = ['waiting', 'done', 'running', 'stale'] as const;
type Inside = (typeof INSIDE_ORDER)[number];

const STATUS: Record<Status, { icon: string; color?: string; text: string }> = {
  running: { icon: 'comment-discussion', color: 'charts.blue', text: 'Working' },
  waiting: { icon: 'bell-dot', color: 'charts.orange', text: 'Waiting for you' },
  done: { icon: 'pass-filled', color: 'charts.green', text: 'Finished — not seen yet' },
  stale: { icon: 'debug-disconnect', color: 'charts.yellow', text: 'No signal for a while — Claude Code may have stopped' },
  idle: { icon: 'circle-outline', text: 'Idle' },
};

/** VS Code's "reduce motion" setting: when on, nothing blinks (static icon, plain title). */
export function reduceMotion(): boolean {
  return vscode.workspace.getConfiguration('workbench').get<string>('reduceMotion', 'auto') === 'on';
}

/**
 * Title colours of a working session — cool theme colours like the blinking icon. Never green,
 * orange or yellow: those mean finished / waiting / no signal.
 */
export const BLINK_COLORS = ['charts.blue', 'terminal.ansiCyan', 'charts.purple', 'terminal.ansiMagenta'];

/** Number of generated variants in media/working (keep in sync with scripts/icons.js). */
const WORKING_VARIANTS = 8;
const AGENT_VARIANTS = 4; // = working colours in scripts/icon-palette.json (media/agent/r<N>)

/** Shared element objects: VS Code finds tree elements by identity, which row-level refreshes rely on. */
const OLDER: Node = { kind: 'older' };
const HIDDEN: Node = { kind: 'hidden' };
const SETUP: Node = { kind: 'setup' };

const isLive = (s: SessionView): boolean => s.status === 'running' || s.status === 'waiting' || s.status === 'done' || s.status === 'stale';

/** Is the second line on? (sessionTree.showSecondLine) */
export function secondLineSetting(): boolean {
  return vscode.workspace.getConfiguration('sessionTree').get<boolean>('showSecondLine', false);
}

/** Do sub-agents get a second line too, while sessions have theirs? (sessionTree.showSubagentSecondLine) */
export function agentLineSetting(): boolean {
  return vscode.workspace.getConfiguration('sessionTree').get<boolean>('showSubagentSecondLine', true);
}

/** Are all projects shown? (sessionTree.showAllProjects) */
export function allProjectsSetting(): boolean {
  return vscode.workspace.getConfiguration('sessionTree').get<boolean>('showAllProjects', false);
}

/** Rows of another project: what the tree offers on them (package.json "viewItem == …"). */
export const OTHER_CONTEXT = { project: 'otherProject', folder: 'otherFolder', session: 'otherSession', agent: 'otherAgent' } as const;

/**
 * This window's session rows, by what their menu offers (package.json "viewItem …"): Mark as Unread
 * on a quiet one, Mark as Read on a finished one not seen yet, Hide on any of these and on one with
 * no signal; neither on a working or waiting one. A pinned one ends in "Pinned" (Unpin). Under
 * "Hidden": only Copy Session ID and Unhide.
 */
export function sessionContext(v: { status: Status; hidden?: boolean; pinned?: boolean } | undefined): string {
  if (v?.hidden) return 'hiddenSession';
  const pinned = v?.pinned ? 'Pinned' : '';
  switch (v?.status) {
    case 'idle':
      return `sessionIdle${pinned}`;
    case 'done':
      return `sessionDone${pinned}`;
    case 'stale':
      return `sessionStale${pinned}`;
    default:
      return `session${pinned}`;
  }
}


/**
 * Is the row this session's, or one of its rows (sub-agents, background tasks, second lines)? A
 * click on any of them opens the session: its tab coming to the front leaves such a selection as it is.
 */
export function rowOfSession(n: Node, sessionId: string): boolean {
  if (n.kind === 'session' || n.kind === 'xsession') return n.id === sessionId;
  return 'sessionId' in n && n.sessionId === sessionId;
}

/** Sessions by their last activity (in 10-minute windows, so they do not swap on every event), then by title. */
const bySortOrder = (a: SessionView, b: SessionView): number =>
  Math.floor(b.lastActivity / SORT_WINDOW_MS) - Math.floor(a.lastActivity / SORT_WINDOW_MS) ||
  a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' }) ||
  a.id.localeCompare(b.id);

/** A session row anywhere in the tree, and what its row needs. */
interface SessionEntry {
  node: Node;
  v: SessionView;
  /** Key of its row in agentRowIds (the session id; for another project, with the project). */
  key: string;
  /** It has the second line under it. */
  line: boolean;
  /** Another project's session. */
  project?: OtherProject;
}

export class SessionTreeProvider implements vscode.TreeDataProvider<Node>, vscode.TreeDragAndDropController<Node> {
  readonly dragMimeTypes = [MIME];
  readonly dropMimeTypes = [MIME];

  private readonly changed = new vscode.EventEmitter<Node | Node[] | undefined | void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly switched = new vscode.EventEmitter<string[]>();
  /**
   * Sessions whose row was just drawn again under another id (its first sub-agent came): VS Code
   * drops the selection of such a row, so the view selects it again.
   */
  readonly onDidRedrawSessions = this.switched.event;
  /** Sessions that had sub-agents: their row keeps the other id from then on (see getTreeItem). */
  private agentRowIds = new Set<string>();

  private setupRow = false;
  /** Labels of the Claude Code tabs open in this window (to tell open sessions from history). */
  private openTabLabels: string[] = [];
  private sessionNodes = new Map<string, Node>();
  private folderNodes = new Map<string, Node>();
  private agentNodes = new Map<string, Node>();
  private lineNodes = new Map<string, Node>();
  private alineNodes = new Map<string, Node>();
  private projectNodes = new Map<string, Node>();
  /** Rows of other projects, by kind, project and id. */
  private xNodes = new Map<string, Node>();
  private hashes = new Map<string, string>();
  /** Folders of other projects as drawn here, then collapsed or opened here (until a reload: their own window keeps that state). */
  private xCollapsed = new Map<string, boolean>();
  /** The second line under each session (outside "Older"): its own row, so it gets the whole width. */
  private lineOn = secondLineSetting();
  /** Sub-agents of a session with the second line get one too (sessionTree.showSubagentSecondLine). */
  private agentLineSet = agentLineSetting();
  /** Every project in the tree, one row each (sessionTree.showAllProjects). */
  private allOn = false;
  private last?: {
    /** What the top level is: a change redraws the whole tree. */
    root: string;
    /** Which sessions sit where, per project ('' = this window's): a change redraws that project. */
    containers: Map<string, string>;
    rows: Map<Node, string>;
    /** Folders and project rows: their counts and the state shown by a collapsed one. */
    folders: Map<Node, string>;
    agentSets: Map<Node, string>;
    agentRows: Map<Node, string>;
    lines: Map<Node, string>;
    /** The second lines of sub-agents. */
    alines: Map<Node, string>;
    /** Each session row's id as drawn (entryRowId), by its entry key: a session whose id changed is selected again. */
    rowIds: Map<string, string>;
  };

  constructor(
    private readonly store: SessionStore,
    private readonly extensionUri?: vscode.Uri,
    /** Rows the user collapsed (session rows while the second line is on, project rows) — not part of the tree state. */
    private readonly viewState: ViewStateStore = new ViewStateStore(),
  ) {
    store.onDidChange(() => this.onStoreChange());
  }

  /**
   * Waiting / done / no signal: the same two bubbles — front bubble lit orange with "?", lit green
   * with a check, or a dashed amber outline (media/status, scripts/icons.js), so every state looks like one set.
   */
  private statusIcon(status: 'waiting' | 'done' | 'stale', pinned = false): vscode.TreeItem['iconPath'] {
    const st = STATUS[status];
    if (!this.extensionUri) return new vscode.ThemeIcon(st.icon, st.color ? new vscode.ThemeColor(st.color) : undefined);
    return this.mediaIcon(pinned ? 'pinned' : 'status', status);
  }

  /** media/<dir>/<name>-light.svg and -dark.svg. */
  private mediaIcon(dir: string, name: string): vscode.TreeItem['iconPath'] {
    return {
      light: vscode.Uri.joinPath(this.extensionUri!, 'media', dir, `${name}-light.svg`),
      dark: vscode.Uri.joinPath(this.extensionUri!, 'media', dir, `${name}-dark.svg`),
    };
  }

  /**
   * Folders: own SVGs (media/folder, scripts/icons.js) — closed / opened, plain or filled with the
   * folder's colour. Every folder row needs an icon of the same kind: VS Code indents sessions
   * differently when only some folders have one.
   */
  private folderIcon(open: boolean, color?: model.ColorName): vscode.TreeItem['iconPath'] {
    const kind = open ? 'opened' : 'closed';
    if (!this.extensionUri) return new vscode.ThemeIcon(open ? 'folder-opened' : 'folder', color ? new vscode.ThemeColor(colorId(color)) : undefined);
    const file = (theme: string) => vscode.Uri.joinPath(this.extensionUri!, 'media', 'folder', `${color ? `${color}-` : ''}${kind}-${theme}.svg`);
    return { light: file('light'), dark: file('dark') };
  }

  /** Working: the conversation icon with both bubbles blinking in changing colours (media/working, scripts/icons.js). */
  private workingIcon(sessionId: string, pinned = false): vscode.TreeItem['iconPath'] {
    if (this.extensionUri && pinned && reduceMotion()) return this.mediaIcon('pinned', 'still');
    if (!this.extensionUri || reduceMotion()) return new vscode.ThemeIcon('comment-discussion', new vscode.ThemeColor('charts.blue'));
    let h = 0;
    for (let i = 0; i < sessionId.length; i++) h = (h * 31 + sessionId.charCodeAt(i)) >>> 0;
    const n = h % WORKING_VARIANTS; // each session its own rhythm and colours, always the same one
    return this.mediaIcon(pinned ? 'pinned' : 'working', `w${n}`);
  }

  /**
   * Sub-agents: ONE bubble (sessions have two) — working = three dots lighting up in turn, in a
   * colour picked by the agent's id; waiting / stale = the same bubble lit orange / dashed amber
   * (media/agent, scripts/icons.js).
   */
  private agentIcon(id: string, status: 'running' | 'waiting' | 'stale'): vscode.TreeItem['iconPath'] {
    if (status === 'running' && (!this.extensionUri || reduceMotion())) return new vscode.ThemeIcon('comment', new vscode.ThemeColor('charts.blue'));
    if (!this.extensionUri) return this.statusIcon(status as 'waiting' | 'stale');
    let name: string = status;
    if (status === 'running') {
      let h = 0;
      for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
      name = `r${h % AGENT_VARIANTS}`;
    }
    return {
      light: vscode.Uri.joinPath(this.extensionUri, 'media', 'agent', `${name}-light.svg`),
      dark: vscode.Uri.joinPath(this.extensionUri, 'media', 'agent', `${name}-dark.svg`),
    };
  }

  sessionNode(id: string): Node {
    let n = this.sessionNodes.get(id);
    if (!n) this.sessionNodes.set(id, (n = { kind: 'session', id }));
    return n;
  }

  agentNode(sessionId: string, id: string): Node {
    const key = `${sessionId}/${id}`;
    let n = this.agentNodes.get(key);
    if (!n) this.agentNodes.set(key, (n = { kind: 'agent', sessionId, id }));
    return n;
  }

  folderNode(id: string): Node {
    let n = this.folderNodes.get(id);
    if (!n) this.folderNodes.set(id, (n = { kind: 'folder', id }));
    return n;
  }

  lineNode(sessionId: string): Node {
    let n = this.lineNodes.get(sessionId);
    if (!n) this.lineNodes.set(sessionId, (n = { kind: 'line', sessionId }));
    return n;
  }

  /** The second line under a sub-agent of this window's project. */
  alineNode(sessionId: string, id: string): Node {
    const key = `${sessionId}/${id}`;
    let n = this.alineNodes.get(key);
    if (!n) this.alineNodes.set(key, (n = { kind: 'aline', sessionId, id }));
    return n;
  }

  /** The row of a project (this window's or another one), by its key. */
  projectNode(key: string): Node {
    let n = this.projectNodes.get(key);
    if (!n) this.projectNodes.set(key, (n = { kind: 'project', key }));
    return n;
  }

  private xNode<T extends Node>(cacheKey: string, make: () => T): T {
    let n = this.xNodes.get(cacheKey) as T | undefined;
    if (!n) this.xNodes.set(cacheKey, (n = make()));
    return n;
  }

  xfolderNode(project: string, id: string): Node {
    return this.xNode(`f\u0000${project}\u0000${id}`, () => ({ kind: 'xfolder', project, id }));
  }

  xsessionNode(project: string, id: string): Node {
    return this.xNode(`s\u0000${project}\u0000${id}`, () => ({ kind: 'xsession', project, id }));
  }

  xagentNode(project: string, sessionId: string, id: string): Node {
    return this.xNode(`a\u0000${project}\u0000${sessionId}\u0000${id}`, () => ({ kind: 'xagent', project, sessionId, id }));
  }

  xlineNode(project: string, sessionId: string): Node {
    return this.xNode(`l\u0000${project}\u0000${sessionId}`, () => ({ kind: 'xline', project, sessionId }));
  }

  xalineNode(project: string, sessionId: string, id: string): Node {
    return this.xNode(`al\u0000${project}\u0000${sessionId}\u0000${id}`, () => ({ kind: 'xaline', project, sessionId, id }));
  }

  /** The row of a session wherever it is shown: this window's project or another one. */
  nodeForSession(id: string): Node | undefined {
    if (this.store.get(id)) return this.sessionNode(id);
    const p = this.allOn ? this.store.projectOf(id) : undefined;
    return p ? this.xsessionNode(p.key, id) : undefined;
  }

  /** This window's project row (only with all projects shown, and when this window has a project). */
  ownProjectNode(): Node | undefined {
    const own = this.allOn ? this.store.ownProject : undefined;
    return own ? this.projectNode(own.key) : undefined;
  }

  isOwnProject(node: Node): boolean {
    return node.kind === 'project' && node.key === this.store.ownProject?.key;
  }

  /** Short hash of a project's key: names its rows (ids) and its remembered state. */
  private hashOf(key: string): string {
    let h = this.hashes.get(key);
    if (!h) this.hashes.set(key, (h = hashKey(key)));
    return h;
  }

  /** Row ids of another project start with its hash: its folder ids may be the same as this window's. */
  private prefixOf(project: string): string {
    return `p:${this.hashOf(project)}/`;
  }

  private otherOf(project: string): OtherProject | undefined {
    return this.allOn ? this.store.other(project) : undefined;
  }

  get secondLineOn(): boolean {
    return this.lineOn;
  }

  /** Do the sub-agents of sessions with the second line have one too? */
  get agentLinesOn(): boolean {
    return this.lineOn && this.agentLineSet;
  }

  /**
   * Does a session in this state get the second line? Not a quiet one (idle: finished and seen) —
   * there the line would say nothing, and a row on every quiet session buries the ones going on —
   * unless tasks it started in the background still run: the line says so.
   */
  private activeLine(v: SessionView): boolean {
    return this.lineOn && (v.status !== 'idle' || !!v.backgroundTasks);
  }

  /** A session of another project, by its project and id (all projects shown). */
  private otherSession(project: string, id: string): SessionView | undefined {
    return this.otherOf(project)?.sessions.get(id);
  }

  /** Does a sub-agent of another project's session have its own line? (its session has one) */
  private otherAgentHasLine(project: string, sessionId: string): boolean {
    const v = this.otherSession(project, sessionId);
    return !!v && this.activeLine(v) && this.agentLineSet;
  }

  get allProjectsOn(): boolean {
    return this.allOn;
  }

  /** Every session row of the tree: this window's, then (all projects on) the other projects' shown ones. */
  private sessionEntries(): SessionEntry[] {
    const cutoff = this.recentCutoff();
    const out: SessionEntry[] = this.store.all().map((v) => ({ node: this.sessionNode(v.id), v, key: v.id, line: this.activeLine(v) && !v.hidden && !this.isOlder(v, cutoff) }));
    if (!this.allOn) return out;
    for (const p of this.store.others()) {
      for (const v of p.sessions.values()) out.push({ node: this.xsessionNode(p.key, v.id), v, key: `${p.key}\u0000${v.id}`, line: this.activeLine(v), project: p });
    }
    return out;
  }

  private lineNodeOf(e: SessionEntry): Node {
    return e.project ? this.xlineNode(e.project.key, e.v.id) : this.lineNode(e.v.id);
  }

  private agentNodeOf(e: SessionEntry, id: string): Node {
    return e.project ? this.xagentNode(e.project.key, e.v.id, id) : this.agentNode(e.v.id, id);
  }

  private alineNodeOf(e: SessionEntry, id: string): Node {
    return e.project ? this.xalineNode(e.project.key, e.v.id, id) : this.alineNode(e.v.id, id);
  }

  /** Does a sub-agent of this session entry have the second line? (its session has one) */
  private agentHasLine(e: SessionEntry): boolean {
    return e.line && this.agentLineSet;
  }

  /** The session row a sub-agent or second-line row belongs to. */
  private sessionOfChild(n: Node): Node | undefined {
    if (n.kind === 'agent' || n.kind === 'line' || n.kind === 'aline') return this.sessionNode(n.sessionId);
    if (n.kind === 'xagent' || n.kind === 'xline' || n.kind === 'xaline') return this.xsessionNode(n.project, n.sessionId);
    return undefined;
  }

  /** The sub-agent row a sub-agent's line belongs to. */
  private agentOfLine(n: Node): Node | undefined {
    if (n.kind === 'aline') return this.agentNode(n.sessionId, n.id);
    if (n.kind === 'xaline') return this.xagentNode(n.project, n.sessionId, n.id);
    return undefined;
  }

  /**
   * Sub-agents get a second line too, or not (with the second line on): one full refresh. Their
   * rows are drawn under other ids then, so VS Code applies their "expanded" state.
   */
  setSubagentSecondLine(on: boolean): void {
    if (on === this.agentLineSet) return;
    this.agentLineSet = on;
    this.onStoreChange(); // the layout key has it while the second line is on
  }

  /**
   * Turns the second line on or off: one full refresh. Every session row outside "Older" is drawn
   * under another id then (see getTreeItem), so VS Code applies its expanded / collapsed state.
   */
  setSecondLine(on: boolean): void {
    if (on === this.lineOn) return;
    this.lineOn = on;
    // With the line off again, a row keeps the "agents" id only while it has agents: one drawn
    // anew without them must still switch ids with its first agent (see onStoreChange).
    this.agentRowIds = new Set(this.sessionEntries().filter((e) => e.v.agents.length).map((e) => e.key));
    // the layout key has the setting: a full refresh; a selected session row whose id changed is selected again
    this.onStoreChange();
  }

  /**
   * Shows every project (one row each, this window's first) or only this window's sessions: one
   * full refresh. This window's rows get another parent but keep their ids, and VS Code keeps their
   * selection (1.90 and current): nothing to select again (a pending re-select could pick a row
   * the user left later).
   */
  setAllProjects(on: boolean): void {
    if (on === this.allOn) return;
    this.allOn = on;
    if (!on) {
      // the other projects' rows are gone: forget them (they come back as new rows)
      this.xNodes.clear();
      this.xCollapsed.clear();
      for (const k of [...this.agentRowIds]) if (k.includes('\u0000')) this.agentRowIds.delete(k);
    }
    this.onStoreChange(); // the top level has the setting: a full refresh
  }

  /**
   * The id of a session's row. VS Code applies "expanded" only to a row it has not drawn yet: a
   * session that gets its first sub-agent is a new row for it (its own id), so the agents show at
   * once, without scrolling. The id is kept after that: each change of it drops the row's
   * selection and scrolls the list. With the second line the row always has a child: one id of
   * its own while the line is on, new when the line is turned on (so VS Code applies the
   * remembered state), kept when agents come and go. Another project's rows start with its hash.
   */
  private rowId(id: string, line = this.hasLine(id)): string {
    if (line) return `s:${id}:line`;
    return this.agentRowIds.has(id) || this.store.get(id)?.agents.length ? `s:${id}:agents` : `s:${id}`;
  }

  private entryRowId(e: SessionEntry): string {
    if (!e.project) return this.rowId(e.v.id, e.line);
    const prefix = this.prefixOf(e.project.key);
    if (e.line) return `${prefix}s:${e.v.id}:line`;
    return this.agentRowIds.has(e.key) || e.v.agents.length ? `${prefix}s:${e.v.id}:agents` : `${prefix}s:${e.v.id}`;
  }

  /** Does this session have the second line under it? (the line is on, the session is not quiet nor in "Older" or "Hidden") */
  hasLine(sessionId: string): boolean {
    if (!this.lineOn) return false;
    const v = this.store.get(sessionId);
    return !!v && this.activeLine(v) && !v.hidden && !this.isOlder(v);
  }

  /** What the second line of a session says now (undefined: it has none). */
  lineOf(sessionId: string, options = this.lineOptions()): SecondLine | undefined {
    const v = this.store.get(sessionId);
    return v && this.hasLine(sessionId) ? secondLine(v, options) : undefined;
  }

  /** The second line of another project's session (they are never in "Older"). */
  private otherLineOf(project: string, sessionId: string): SecondLine | undefined {
    const v = this.otherOf(project)?.sessions.get(sessionId);
    return v && this.activeLine(v) ? secondLine(v, this.lineOptions()) : undefined;
  }

  private lineOptions(): SecondLineOptions {
    const cfg = vscode.workspace.getConfiguration('sessionTree');
    return {
      showActivity: cfg.get<boolean>('showSessionActivity', true),
      showConversation: cfg.get<boolean>('showConversationInTooltip', true),
      reduceMotion: reduceMotion(),
    };
  }

  /** A session row the user collapsed stays collapsed (only rows with the second line: they always have children). */
  isSessionCollapsed(sessionId: string): boolean {
    return this.viewState.isCollapsed(sessionRowKey(sessionId), false);
  }

  /** The same for a session of another project (kept apart: this window prunes its own sessions). */
  isOtherSessionCollapsed(sessionId: string): boolean {
    return this.viewState.isCollapsed(otherSessionRowKey(sessionId), false);
  }

  /** A project row: this window's starts open, the others closed; the user's choice is remembered. */
  isProjectCollapsed(node: Node): boolean {
    if (node.kind !== 'project') return false;
    return this.viewState.isCollapsed(projectRowKey(this.hashOf(node.key)), !this.isOwnProject(node));
  }

  /** A folder of another project: as it was drawn here (see drawOtherFolder), else as its own window has it. */
  isOtherFolderCollapsed(project: string, id: string): boolean {
    const here = this.xCollapsed.get(`${project}\u0000${id}`);
    if (here !== undefined) return here;
    const p = this.otherOf(project);
    return p ? model.isCollapsed(p.state, id) : false;
  }

  /**
   * The state a folder of another project is drawn with — kept from then on. VS Code applies it
   * only to a row it has not drawn yet, then shows its own (the collapse / expand events keep it
   * here); its window may change the folder meanwhile, and the icon, the tooltip and the re-select
   * after a reveal must follow what this view shows.
   */
  private drawOtherFolder(project: string, id: string): boolean {
    const key = `${project}\u0000${id}`;
    let c = this.xCollapsed.get(key);
    if (c === undefined) this.xCollapsed.set(key, (c = this.isOtherFolderCollapsed(project, id)));
    return c;
  }

  /** Claude tab labels in this window; idle sessions that are open get a brighter icon. */
  setOpenTabLabels(labels: string[]): void {
    const next = labels.map((l) => l.replace(/\s+/g, ' ').trim()).sort();
    if (next.join('\u0001') === this.openTabLabels.join('\u0001')) return;
    this.openTabLabels = next;
    this.changed.fire(); // tabs open / close rarely — a full refresh is fine
  }

  /** Re-render everything (e.g. after the icon setting changed). */
  refreshAll(): void {
    if (this.last) {
      // the full refresh draws them as they are now
      this.last.lines = this.lineKeys();
      this.last.alines = this.agentLineKeys();
    }
    this.changed.fire();
  }

  /**
   * Re-renders the rows whose content changed though the sessions did not (a setting the rows
   * depend on, e.g. showConversationInTooltip for the second line and the session rows' tooltips).
   */
  refreshChanged(): void {
    this.onStoreChange();
  }

  isOpenInTab(title: string): boolean {
    return this.openTabLabels.some((l) => model.tabShowsTitle(l, title));
  }

  /** Claude tabs open in this window (normalized labels). */
  get openTabs(): readonly string[] {
    return this.openTabLabels;
  }

  /**
   * Idle sessions: a conversation icon (bright = open in a tab, dimmed = history), plain dots, or
   * nothing. A pinned one: the same drawn with the pin (media/pinned), as codicons cannot carry one.
   */
  private idleIcon(v: SessionView, pinned = false): vscode.TreeItem['iconPath'] {
    const style = vscode.workspace.getConfiguration('sessionTree').get<string>('idleIcon', 'conversation');
    const open = style !== 'conversation' || this.isOpenInTab(v.title);
    if (pinned && this.extensionUri) return this.mediaIcon('pinned', style === 'dot' ? 'dot' : style === 'none' ? 'none' : open ? 'idle' : 'idle-dim');
    if (style === 'dot') return new vscode.ThemeIcon('circle-outline');
    if (style === 'none') return new vscode.ThemeIcon('blank');
    return open ? new vscode.ThemeIcon('comment-discussion') : new vscode.ThemeIcon('comment-discussion', new vscode.ThemeColor('disabledForeground'));
  }

  /** Shows a clickable "Turn on live status" row at the top while the hooks are missing. */
  setSetupRow(show: boolean): void {
    if (show === this.setupRow) return;
    this.setupRow = show;
    this.onStoreChange();
  }

  /** What the top level is made of — a change here needs a full refresh. */
  private rootLayout(): string {
    const parts = [this.setupRow ? 'setup' : '', this.lineOn ? 'line' : '', this.agentLinesOn ? 'aline' : '', this.allOn ? 'all' : ''];
    if (this.allOn) {
      const own = this.store.ownProject;
      parts.push(own ? `${own.key}\u0001${own.name}` : '');
      for (const p of this.store.others()) parts.push(`${p.key}\u0001${p.name}`);
    }
    return parts.join('\u0002');
  }

  /** Which sessions sit where, in which order, per project ('' = this window's). */
  private containerLayouts(): Map<string, string> {
    const s = this.store.state;
    const own = [JSON.stringify(s.folders), JSON.stringify(s.labelDefs)];
    // a pin changes the row's menu and the folder's ("Unpin All"), also when the order stays
    for (const container of [null, ...Object.keys(s.folders)]) own.push(this.sessionsIn(container).map((v) => `${v.id}${v.pinned ? '*' : ''}`).join(','));
    own.push(this.olderSessions().map((v) => v.id).join(','));
    own.push(this.hiddenSessions().map((v) => v.id).join(','));
    const out = new Map<string, string>([['', own.join('\u0002')]]);
    if (!this.allOn) return out;
    for (const p of this.store.others()) {
      const parts = [JSON.stringify(p.state.folders), JSON.stringify(p.state.labelDefs)];
      for (const container of [null, ...Object.keys(p.state.folders)]) parts.push(this.otherSessionsIn(p, container).map((v) => `${v.id}${v.pinned ? '*' : ''}`).join(','));
      out.set(p.key, parts.join('\u0002'));
    }
    return out;
  }

  /** The second line of each session that has one, as compared between refreshes. */
  private lineKeys(entries = this.sessionEntries()): Map<Node, string> {
    const options = this.lineOptions();
    const out = new Map<Node, string>();
    for (const e of entries) if (e.line) out.set(this.lineNodeOf(e), lineKey(secondLine(e.v, options)));
    return out;
  }

  /** The second line of each sub-agent that has one, as compared between refreshes. */
  private agentLineKeys(entries = this.sessionEntries()): Map<Node, string> {
    const options = this.lineOptions();
    const out = new Map<Node, string>();
    for (const e of entries) if (this.agentHasLine(e)) for (const a of e.v.agents) if (!a.task) out.set(this.alineNodeOf(e, a.id), lineKey(agentLine(a, options)));
    return out;
  }

  /** Folders and project rows, as compared between refreshes: their counts and what a collapsed one shows. */
  private folderKeys(): Map<Node, string> {
    const out = new Map<Node, string>();
    const key = (c: Record<Status, number>) => `${describeCounts(c)}\u0001${insideOf(c) ?? ''}`;
    // with a pinned session (a hidden one too): "Unpin All" in its menu
    for (const id of Object.keys(this.store.state.folders)) out.set(this.folderNode(id), `${key(this.folderCounts(id))}\u0001${this.hasPinned(id) ? 'p' : ''}`);
    if (!this.allOn) return out;
    const own = this.ownProjectNode();
    if (own) out.set(own, key(countStatuses(this.placed())));
    for (const p of this.store.others()) {
      out.set(this.projectNode(p.key), key(countStatuses(p.sessions.values())));
      for (const id of Object.keys(p.state.folders)) out.set(this.xfolderNode(p.key, id), key(this.otherFolderCounts(p, id)));
    }
    return out;
  }

  /**
   * Refreshes as little as possible: a status / title / label change re-renders that one row
   * (plus the folder whose "2 working" changed), a change of a second line only that line; a
   * change of which sessions sit where redraws the project it happens in (with all projects shown)
   * or the whole tree; only a change of the top level always redraws the whole tree.
   */
  private onStoreChange(): void {
    const root = this.rootLayout();
    const containers = this.containerLayouts();
    const entries = this.sessionEntries();
    const options = this.lineOptions();
    // The tooltip of a session row is made once, on the first hover, and kept until the row is drawn
    // again: one that showed the conversation or the tool must go when the setting goes off.
    const privacy = `${options.showConversation ? 'c' : ''}${options.showActivity ? 'a' : ''}`;
    // with the second line, what the session does is shown there, not on the session's row
    const rows = new Map<Node, string>();
    const lines = new Map<Node, string>();
    const agentSets = new Map<Node, string>();
    const agentRows = new Map<Node, string>();
    const alines = new Map<Node, string>();
    for (const e of entries) {
      const v = e.v;
      // a mark "unread" that ends while the session stays finished: its tooltip says so no more
      // (the tooltip counts the tasks in the background; its title is in the session's own colour)
      rows.set(e.node, `${v.title}\u0001${v.status}\u0001${v.hidden ? 'h' : ''}\u0001${v.markedUnread !== undefined ? 'u' : ''}\u0001${v.label?.id ?? ''}\u0001${v.color ?? ''}\u0001${e.line ? '' : v.action ?? ''}\u0001${privacy}\u0001${v.backgroundTasks ?? 0}\u0001${v.pinned ? 'p' : ''}`);
      if (e.line) lines.set(this.lineNodeOf(e), lineKey(secondLine(v, options)));
      agentSets.set(e.node, v.agents.map((a) => a.id).join(','));
      // with its own line, what a sub-agent does is shown there, not on its row
      const aline = this.agentHasLine(e);
      for (const a of v.agents) {
        agentRows.set(this.agentNodeOf(e, a.id), `${a.status}\u0001${aline ? '' : a.action ?? ''}\u0001${a.description}\u0001${a.phase ?? ''}`);
        // a task in the background has no line of its own
        if (aline && !a.task) alines.set(this.alineNodeOf(e, a.id), lineKey(agentLine(a, options)));
      }
    }
    const folders = this.folderKeys();
    const prev = this.last;
    const rowIds = new Map<string, string>();
    this.last = { root, containers, rows, folders, agentSets, agentRows, lines, alines, rowIds };
    this.pruneViewState(entries);
    if (!prev) {
      for (const e of entries) if (e.v.agents.length) this.agentRowIds.add(e.key);
      for (const e of entries) rowIds.set(e.key, this.entryRowId(e));
      this.changed.fire();
      return;
    }
    const nodes: Node[] = [];
    const listed = new Set<Node>();
    const push = (n: Node): void => {
      if (listed.has(n)) return;
      listed.add(n);
      nodes.push(n);
    };
    for (const [n, k] of rows) if (prev.rows.get(n) !== k) push(n);
    for (const [n, d] of folders) if (prev.folders.get(n) !== d) push(n);
    let whole = prev.root !== root;
    for (const [c, layout] of containers) {
      if (whole || prev.containers.get(c) === layout) continue;
      // sessions moved: the project they are in is drawn again (with all projects shown), else everything
      const node = this.allOn ? (c ? this.projectNode(c) : this.ownProjectNode()) : undefined;
      if (node) push(node);
      else if (!this.allOn) whole = true;
    }
    const sessionsWithNewAgents = new Set<Node>();
    const redrawn = new Set<string>();
    for (const e of entries) {
      const set = agentSets.get(e.node) ?? '';
      const before = prev.agentSets.get(e.node) ?? '';
      if (before === set) continue;
      sessionsWithNewAgents.add(e.node); // agents came or went: the session row and its children
      // A row with the second line has children all the time: it keeps its id, and VS Code its state.
      if (set && !this.agentRowIds.has(e.key) && !e.line) {
        // its first agent: the row gets another id, so its parent draws it again
        this.agentRowIds.add(e.key);
        redrawn.add(e.v.id);
        const parent = this.getParent(e.node);
        if (!parent) whole = true;
        else push(parent);
      } else push(e.node);
    }
    // Session rows drawn again under another id: its first agent (above), the second line turned on
    // or off, or — with the line on — a session that went into "Older" or came out of it, or went
    // quiet or came back to life (its line goes or comes). VS Code takes a row of another id only
    // from its parent: that is drawn again (the whole tree at the top). It drops the selection of
    // such a row, which the view selects again.
    const idChanged = new Set<Node>();
    for (const e of entries) {
      const id = this.entryRowId(e);
      rowIds.set(e.key, id);
      const before = prev.rowIds.get(e.key);
      if (before === undefined || before === id) continue;
      redrawn.add(e.v.id);
      idChanged.add(e.node);
      const parent = this.getParent(e.node);
      if (!parent) whole = true;
      else push(parent);
    }
    if (whole) {
      if (this.allOn) this.pruneOtherNodes();
      this.changed.fire();
    } else {
      // the rows under a session drawn again under another id come with it (through its parent)
      for (const [n, k] of agentRows) {
        const session = this.sessionOfChild(n);
        if (session && !sessionsWithNewAgents.has(session) && !idChanged.has(session) && prev.agentRows.get(n) !== k) push(n);
      }
      // a refreshed session row draws its children again, its line among them
      for (const [n, k] of lines) {
        const session = this.sessionOfChild(n);
        if (prev.lines.get(n) !== k && session && !listed.has(session) && !idChanged.has(session)) push(n);
      }
      // the same for a sub-agent's line: unless its row or its session is drawn again anyway
      for (const [n, k] of alines) {
        const session = this.sessionOfChild(n);
        const agent = this.agentOfLine(n);
        if (prev.alines.get(n) === k || !session || !agent || listed.has(session) || listed.has(agent) || sessionsWithNewAgents.has(session) || idChanged.has(session)) continue;
        push(n);
      }
      // a row under another id is drawn by its parent, not by itself (VS Code would not find it)
      const fire = nodes.filter((n) => !idChanged.has(n));
      if (fire.length) this.changed.fire(fire);
    }
    if (redrawn.size) this.switched.fire([...redrawn]);
  }

  /** Rows of projects that are no longer listed are forgotten (they come back as new rows). */
  private pruneOtherNodes(): void {
    const listed = new Set(this.store.others().map((p) => p.key));
    for (const [k, n] of [...this.xNodes]) if ('project' in n && !listed.has(n.project)) this.xNodes.delete(k);
    for (const k of [...this.xCollapsed.keys()]) if (!listed.has(k.split('\u0000')[0])) this.xCollapsed.delete(k);
  }

  private folderDescription(folderId: string): string {
    return describeCounts(this.folderCounts(folderId));
  }

  /** The most urgent state among the sessions inside (sub-folders included) — shown by a collapsed folder. */
  folderInside(folderId: string): Inside | undefined {
    return insideOf(this.folderCounts(folderId));
  }

  /** Session rows remembered as collapsed whose sessions are gone are forgotten. */
  private pruneViewState(entries: SessionEntry[]): void {
    const all = this.store.all();
    // nothing read (yet), or a folder that is not there for a moment: keep what is known
    if (all.length) this.viewState.prune(sessionRowKey(''), new Set(all.map((v) => sessionRowKey(v.id))));
    const others = entries.filter((e) => e.project);
    if (this.allOn && others.length) this.viewState.prune(otherSessionRowKey(''), new Set(others.map((e) => otherSessionRowKey(e.v.id))));
  }

  /**
   * Collapsing / expanding a folder in the view: remembered (VS Code forgets it on reload) and the
   * icon follows. A session row with the second line, a project row: remembered in the view state
   * (not part of the tree, so not in its copy either). A folder of another project: until a reload.
   */
  setCollapsed(node: Node, collapsed: boolean): void {
    if (node.kind === 'session') {
      if (this.hasLine(node.id)) this.viewState.setCollapsed(sessionRowKey(node.id), collapsed, false);
      return;
    }
    if (node.kind === 'xsession') {
      if (this.lineOn) this.viewState.setCollapsed(otherSessionRowKey(node.id), collapsed, false);
      return;
    }
    if (node.kind === 'project') {
      this.viewState.setCollapsed(projectRowKey(this.hashOf(node.key)), collapsed, !this.isOwnProject(node));
    } else if (node.kind === 'xfolder') {
      this.xCollapsed.set(`${node.project}\u0000${node.id}`, collapsed);
    } else if (node.kind === 'folder' || node.kind === 'older' || node.kind === 'hidden') {
      const key = node.kind === 'folder' ? node.id : node.kind === 'older' ? model.OLDER_KEY : model.HIDDEN_KEY;
      if (node.kind === 'folder' && !this.store.state.folders[key]) return;
      if (model.isCollapsed(this.store.state, key) !== collapsed) {
        this.store.state.collapsed[key] = collapsed;
        this.store.persist();
      }
    } else return;
    // VS Code drops the rows inside a collapsed folder and makes them again, collapsed when they
    // have no agents at that moment: such a row takes the other id again with its next agents, so
    // it comes up open (the selection, lost with the dropped row anyway, comes back as for a first agent).
    for (const e of this.sessionEntries()) {
      if (!this.agentRowIds.has(e.key) || e.v.agents.length || !this.isInside(e.node, node)) continue;
      this.agentRowIds.delete(e.key);
    }
    this.changed.fire([node]);
  }

  /** Is the row somewhere below `container`? */
  private isInside(node: Node, container: Node): boolean {
    for (let p = this.getParent(node); p; p = this.getParent(p)) if (p === container) return true;
    return false;
  }

  private recentCutoff(): number {
    const days = vscode.workspace.getConfiguration('sessionTree').get<number>('recentDays', 7);
    return Date.now() - Math.max(0, days) * 24 * 3600 * 1000;
  }

  /** This window's sessions in their places — all but the hidden ones (those are under "Hidden" and count nowhere). */
  private placed(): SessionView[] {
    return this.store.all().filter((v) => !v.hidden);
  }

  /** The sessions of a folder (null: the top level, "Older" included): the pinned ones first, then by activity. */
  private sessionsIn(folderId: string | null): SessionView[] {
    return model.orderSessions(
      this.store.state.pins,
      this.placed().filter((s) => (s.folderId ?? null) === folderId),
      bySortOrder,
    );
  }

  private otherSessionsIn(p: OtherProject, folderId: string | null): SessionView[] {
    return model.orderSessions(
      p.state.pins,
      [...p.sessions.values()].filter((s) => (s.folderId ?? null) === folderId),
      bySortOrder,
    );
  }

  /**
   * The ids of the sessions a folder shows (null: the top level, without "Older"), in their order —
   * what placing by hand (model.placeAt, moveBy) works on.
   */
  sessionOrder(folderId: string | null): string[] {
    const cutoff = this.recentCutoff();
    return this.sessionsIn(folderId)
      .filter((v) => !this.isOlder(v, cutoff))
      .map((v) => v.id);
  }

  private olderSessions(): SessionView[] {
    const cutoff = this.recentCutoff();
    return this.sessionsIn(null).filter((s) => this.isOlder(s, cutoff));
  }

  /** Is the session under "Older"? (no folder, inactive for longer than recentDays, nothing going on, not pinned, not hidden) */
  private isOlder(v: SessionView, cutoff = this.recentCutoff()): boolean {
    return !v.hidden && !v.folderId && !v.pinned && v.lastActivity < cutoff && !isLive(v);
  }

  /** The sessions under "Hidden", in the order of "Older": by their last activity. */
  private hiddenSessions(): SessionView[] {
    return this.store
      .all()
      .filter((v) => v.hidden)
      .sort(bySortOrder);
  }

  /** Does the folder have a pinned session of its own (shown or hidden) — "Unpin All" on it? */
  private hasPinned(folderId: string): boolean {
    const s = this.store.state;
    return Object.keys(s.pins).some((id) => s.placement[id] === folderId && this.store.get(id));
  }

  /** Recursive status counts for a folder's description. */
  private folderCounts(folderId: string): Record<Status, number> {
    const s = this.store.state;
    return countStatuses(this.placed().filter((v) => v.folderId && model.isDescendant(s, v.folderId, folderId)));
  }

  private otherFolderCounts(p: OtherProject, folderId: string): Record<Status, number> {
    return countStatuses([...p.sessions.values()].filter((v) => v.folderId && model.isDescendant(p.state, v.folderId, folderId)));
  }

  /** This window's tree as it was before projects: its folders, loose sessions, "Older" and "Hidden". */
  private ownRoot(): Node[] {
    const s = this.store.state;
    const cutoff = this.recentCutoff();
    const folders: Node[] = model.childFolders(s, null).map((id) => this.folderNode(id));
    const loose: Node[] = this.sessionsIn(null)
      .filter((x) => !this.isOlder(x, cutoff))
      .map((x) => this.sessionNode(x.id));
    const older: Node[] = this.olderSessions().length ? [OLDER] : [];
    const hidden: Node[] = this.hiddenSessions().length ? [HIDDEN] : [];
    return [...folders, ...loose, ...older, ...hidden];
  }

  /** Another project's folders and sessions in a folder (null: its top), as its own window shows them, without "Older". */
  private otherChildren(p: OtherProject, folderId: string | null): Node[] {
    return [
      ...model.childFolders(p.state, folderId).map((id) => this.xfolderNode(p.key, id)),
      ...this.otherSessionsIn(p, folderId).map((v) => this.xsessionNode(p.key, v.id)),
    ];
  }

  getChildren(node?: Node): Node[] {
    const s = this.store.state;
    if (!node) {
      const setup: Node[] = this.setupRow ? [SETUP] : [];
      if (!this.allOn) return [...setup, ...this.ownRoot()];
      const own = this.ownProjectNode();
      return [...setup, ...(own ? [own] : []), ...this.store.others().map((p) => this.projectNode(p.key))];
    }
    if (node.kind === 'project') {
      if (this.isOwnProject(node)) return this.ownRoot();
      const p = this.otherOf(node.key);
      return p ? this.otherChildren(p, null) : [];
    }
    if (node.kind === 'xfolder') {
      const p = this.otherOf(node.project);
      return p && p.state.folders[node.id] ? this.otherChildren(p, node.id) : [];
    }
    if (node.kind === 'xsession') {
      const v = this.otherOf(node.project)?.sessions.get(node.id);
      const agents = (v?.agents ?? []).map((a) => this.xagentNode(node.project, node.id, a.id));
      return v && this.activeLine(v) ? [this.xlineNode(node.project, node.id), ...agents] : agents;
    }
    if (node.kind === 'agent') {
      const a = this.hasLine(node.sessionId) && this.agentLineSet ? this.agentView(node.sessionId, node.id) : undefined;
      return a && !a.task ? [this.alineNode(node.sessionId, node.id)] : [];
    }
    if (node.kind === 'xagent') {
      const has = this.otherAgentHasLine(node.project, node.sessionId) && this.otherSession(node.project, node.sessionId)?.agents.some((a) => a.id === node.id && !a.task);
      return has ? [this.xalineNode(node.project, node.sessionId, node.id)] : [];
    }
    if (node.kind === 'folder') {
      return [
        ...model.childFolders(s, node.id).map((id) => this.folderNode(id)),
        ...this.sessionsIn(node.id).map((x) => this.sessionNode(x.id)),
      ];
    }
    if (node.kind === 'older') return this.olderSessions().map((x) => this.sessionNode(x.id));
    if (node.kind === 'hidden') return this.hiddenSessions().map((x) => this.sessionNode(x.id));
    if (node.kind === 'session') {
      const agents = (this.store.get(node.id)?.agents ?? []).map((a) => this.agentNode(node.id, a.id));
      return this.hasLine(node.id) ? [this.lineNode(node.id), ...agents] : agents;
    }
    return [];
  }

  getParent(node: Node): Node | undefined {
    const s = this.store.state;
    switch (node.kind) {
      case 'folder': {
        const p = s.folders[node.id]?.parent;
        return p ? this.folderNode(p) : this.ownProjectNode();
      }
      case 'agent':
      case 'line':
        return this.sessionNode(node.sessionId);
      case 'session': {
        const v = this.store.get(node.id);
        if (v?.hidden) return HIDDEN; // its folder is kept for when it comes back
        if (v?.folderId) return this.folderNode(v.folderId);
        if (v && this.isOlder(v)) return OLDER;
        return this.ownProjectNode();
      }
      case 'older':
      case 'hidden':
        return this.ownProjectNode();
      case 'xfolder': {
        const parent = this.otherOf(node.project)?.state.folders[node.id]?.parent;
        return parent ? this.xfolderNode(node.project, parent) : this.projectNode(node.project);
      }
      case 'xsession': {
        const p = this.otherOf(node.project);
        const fid = p?.sessions.get(node.id)?.folderId;
        return fid && p?.state.folders[fid] ? this.xfolderNode(node.project, fid) : this.projectNode(node.project);
      }
      case 'xagent':
      case 'xline':
        return this.xsessionNode(node.project, node.sessionId);
      case 'aline':
        return this.agentNode(node.sessionId, node.id);
      case 'xaline':
        return this.xagentNode(node.project, node.sessionId, node.id);
      default:
        return undefined;
    }
  }

  /** Is the row on screen as far as folders and projects go (none of those around it collapsed)? */
  isUnfolded(node: Node): boolean {
    for (let p = this.getParent(node); p; p = this.getParent(p)) {
      if (p.kind === 'folder' && model.isCollapsed(this.store.state, p.id)) return false;
      if (p.kind === 'older' && model.isCollapsed(this.store.state, model.OLDER_KEY)) return false;
      if (p.kind === 'hidden' && model.isCollapsed(this.store.state, model.HIDDEN_KEY)) return false;
      if (p.kind === 'project' && this.isProjectCollapsed(p)) return false;
      if (p.kind === 'xfolder' && this.isOtherFolderCollapsed(p.project, p.id)) return false;
    }
    return true;
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'setup') {
      const item = new vscode.TreeItem('Turn on live status', vscode.TreeItemCollapsibleState.None);
      item.id = 'setup';
      item.description = 'working · waiting · done';
      item.iconPath = new vscode.ThemeIcon('zap', new vscode.ThemeColor('charts.yellow'));
      item.tooltip = 'Installs small Claude Code hooks so the tree shows which sessions are working, waiting for you or done. Click to review and install.';
      item.command = { command: 'sessionTree.installHooks', title: 'Install Claude Code Hooks' };
      item.contextValue = 'setup';
      return item;
    }
    if (node.kind === 'older') {
      const n = this.olderSessions().length;
      const item = new vscode.TreeItem('Older', vscode.TreeItemCollapsibleState.Collapsed);
      item.id = 'older';
      item.description = String(n);
      item.collapsibleState = model.isCollapsed(this.store.state, model.OLDER_KEY)
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.Expanded;
      // The same folder icon as real folders (see folderIcon): sessions in "Older" sit like sessions in a folder.
      item.iconPath = this.folderIcon(item.collapsibleState === vscode.TreeItemCollapsibleState.Expanded);
      item.resourceUri = vscode.Uri.from({ scheme: FOLDER_SCHEME, path: '/older' });
      item.tooltip = 'Sessions without a folder, inactive for a while. Drag one into a folder to keep it at hand.';
      item.contextValue = 'older';
      return item;
    }
    if (node.kind === 'hidden') {
      const n = this.hiddenSessions().length;
      const collapsed = model.isCollapsed(this.store.state, model.HIDDEN_KEY);
      const item = new vscode.TreeItem('Hidden', collapsed ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded);
      item.id = 'hidden';
      item.description = String(n);
      // a folder icon like "Older" (see folderIcon): the sessions inside sit as in a folder
      item.iconPath = this.folderIcon(!collapsed);
      item.resourceUri = vscode.Uri.from({ scheme: FOLDER_SCHEME, path: '/hidden' });
      item.tooltip =
        "Sessions you hid: they count nowhere. Hidden only in this tree — they stay in Claude Code's history (/resume). One that does something comes back by itself; right click → Unhide Session puts one back where it was.";
      item.contextValue = 'hidden';
      return item;
    }
    if (node.kind === 'project') return this.projectItem(node);
    if (node.kind === 'folder' || node.kind === 'xfolder') {
      const p = node.kind === 'xfolder' ? this.otherOf(node.project) : undefined;
      const state = node.kind === 'folder' ? this.store.state : p?.state;
      const f = state?.folders[node.id];
      const collapsed = node.kind === 'folder' ? model.isCollapsed(this.store.state, node.id) : this.drawOtherFolder(node.project, node.id);
      const item = new vscode.TreeItem(f?.name ?? '?', collapsed ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded);
      const counts = node.kind === 'folder' ? this.folderCounts(node.id) : p && f ? this.otherFolderCounts(p, node.id) : countStatuses([]);
      item.id = node.kind === 'folder' ? `f:${node.id}` : `${this.prefixOf(node.project)}f:${node.id}`;
      item.contextValue = node.kind === 'folder' ? (this.hasPinned(node.id) ? 'folderPinned' : 'folder') : OTHER_CONTEXT.folder;
      // Collapsed with something going on inside: the session icon of the most urgent state
      // (blinking while working) — a call to open it. Otherwise a closed / opened folder.
      const inside = collapsed ? insideOf(counts) : undefined;
      item.iconPath = inside === 'running' ? this.workingIcon(item.id) : inside ? this.statusIcon(inside) : this.folderIcon(!collapsed, f?.color);
      // name in the folder's colour (SessionDecorations)
      item.resourceUri = node.kind === 'folder' ? folderUri(node.id) : folderUri(node.id, this.hashOf(node.project));
      item.description = describeCounts(counts);
      return item;
    }
    if (node.kind === 'agent') {
      const line = this.hasLine(node.sessionId) && this.agentLineSet;
      return this.agentItem(node, this.store.get(node.sessionId), `a:${node.sessionId}:${node.id}`, 'agent', line);
    }
    if (node.kind === 'xagent') {
      const v = this.otherOf(node.project)?.sessions.get(node.sessionId);
      return this.agentItem(node, v, `${this.prefixOf(node.project)}a:${node.sessionId}:${node.id}`, OTHER_CONTEXT.agent, this.otherAgentHasLine(node.project, node.sessionId));
    }
    if (node.kind === 'aline' || node.kind === 'xaline') {
      const a = this.agentLineView(node);
      const session = node.kind === 'aline' ? this.sessionNode(node.sessionId) : this.xsessionNode(node.project, node.sessionId);
      const id = `${node.kind === 'xaline' ? this.prefixOf(node.project) : ''}al:${node.sessionId}:${node.id}`;
      return this.lineItem(a ? agentLine(a, this.lineOptions()) : undefined, id, session);
    }
    if (node.kind === 'line') return this.lineItem(this.lineOf(node.sessionId), `l:${node.sessionId}`, this.sessionNode(node.sessionId));
    if (node.kind === 'xline') {
      return this.lineItem(this.otherLineOf(node.project, node.sessionId), `${this.prefixOf(node.project)}l:${node.sessionId}`, this.xsessionNode(node.project, node.sessionId));
    }
    if (node.kind === 'xsession') {
      const p = this.otherOf(node.project);
      const v = p?.sessions.get(node.id);
      const line = !!v && this.activeLine(v);
      const e: SessionEntry | undefined = p && v ? { node, v, key: `${p.key}\u0000${v.id}`, line, project: p } : undefined;
      const item = this.sessionItem(node, node.id, v, line, this.isOtherSessionCollapsed(node.id));
      if (v?.agents.length && e) this.agentRowIds.add(e.key);
      item.id = e ? this.entryRowId(e) : `${this.prefixOf(node.project)}s:${node.id}`;
      if (e) this.last?.rowIds.set(e.key, item.id); // as drawn: a later change of it is a re-select
      item.contextValue = OTHER_CONTEXT.session;
      return item;
    }
    const v = this.store.get(node.id);
    const line = this.hasLine(node.id);
    const item = this.sessionItem(node, node.id, v, line, this.isSessionCollapsed(node.id));
    if (v?.agents.length) this.agentRowIds.add(node.id);
    item.id = this.rowId(node.id, line);
    if (v) this.last?.rowIds.set(node.id, item.id); // as drawn: a later change of it is a re-select
    item.contextValue = sessionContext(v);
    return item;
  }

  /** A session row: its title, its status icon, what it does or asks (or, with the second line, only its label). */
  private sessionItem(node: Node, id: string, v: SessionView | undefined, line: boolean, collapsed: boolean): vscode.TreeItem {
    // working sub-agents hang under the session (they fold away a few minutes after they finish)
    const item = new vscode.TreeItem(
      v?.title ?? id,
      line
        ? collapsed
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.Expanded
        : v?.agents.length
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.None,
    );
    if (!v) return item;
    // placed by hand: its icon with a pin in the corner (left of the title, where it is seen); under "Hidden" it has no place
    const pinned = !!v.pinned && !v.hidden;
    item.iconPath = v.status === 'idle' ? this.idleIcon(v, pinned) : v.status === 'running' ? this.workingIcon(v.id, pinned) : this.statusIcon(v.status, pinned);
    item.resourceUri = sessionUri(v.id);
    // The time is a decoration badge (see SessionDecorations) so it stays visible in a narrow view.
    // What it does or asks first: a narrow view cuts the end, and the label still shows as the colour
    // of the name. With the second line, that is where it goes: here only the label.
    item.description = line ? v.label?.name ?? '' : [v.action, v.label?.name].filter(Boolean).join(' · ');
    item.command = { command: 'sessionTree.open', title: 'Open Session', arguments: [node] };
    return item;
  }

  /**
   * A project row: like a folder — its name, its counts ("1 waiting · 2 working"), and when it is
   * collapsed the icon of the most urgent state inside. A root-folder icon tells it from folders.
   */
  private projectItem(node: { kind: 'project'; key: string }): vscode.TreeItem {
    const own = this.isOwnProject(node);
    const p = own ? undefined : this.otherOf(node.key);
    const name = own ? this.store.ownProject?.name : p?.name;
    const collapsed = this.isProjectCollapsed(node);
    const item = new vscode.TreeItem(name ?? '?', collapsed ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded);
    item.id = `p:${this.hashOf(node.key)}`;
    item.contextValue = own ? 'project' : OTHER_CONTEXT.project;
    const counts = countStatuses(own ? this.placed() : p ? p.sessions.values() : []);
    const inside = collapsed ? insideOf(counts) : undefined;
    item.iconPath =
      inside === 'running' ? this.workingIcon(item.id) : inside ? this.statusIcon(inside) : new vscode.ThemeIcon(collapsed ? 'root-folder' : 'root-folder-opened');
    item.description = describeCounts(counts);
    return item;
  }

  /**
   * The second line: its text as the label (VS Code cuts it at the edge of the view), an icon by
   * what it is. A click opens the session; no menu, nothing to drag.
   */
  private lineItem(l: SecondLine | undefined, id: string, session: Node): vscode.TreeItem {
    const item = new vscode.TreeItem(l?.text ?? '', vscode.TreeItemCollapsibleState.None);
    item.id = id;
    item.contextValue = 'line';
    if (!l) return item;
    item.iconPath = new vscode.ThemeIcon(l.icon, l.color ? new vscode.ThemeColor(l.color) : undefined);
    // the text in grey, under the title (a theme colour reaches a label only as a decoration)
    item.resourceUri = vscode.Uri.from({ scheme: LINE_SCHEME, path: `/${id}` });
    item.command = { command: 'sessionTree.open', title: 'Open Session', arguments: [session] };
    return item;
  }

  private agentView(sessionId: string, id: string): AgentView | undefined {
    return this.store.get(sessionId)?.agents.find((a) => a.id === id);
  }

  /** A sub-agent's line, of this window's project or another one. */
  private agentLineView(node: { kind: 'aline' | 'xaline'; sessionId: string; id: string; project?: string }): AgentView | undefined {
    const a =
      node.kind === 'aline'
        ? this.hasLine(node.sessionId) && this.agentLineSet
          ? this.agentView(node.sessionId, node.id)
          : undefined
        : node.project && this.otherAgentHasLine(node.project, node.sessionId)
          ? this.otherSession(node.project, node.sessionId)?.agents.find((x) => x.id === node.id)
          : undefined;
    return a && !a.task ? a : undefined;
  }

  /**
   * Sub-agent row: what it is for, its kind and what it is doing now — or, with its own second
   * line, only its kind here (always open: a new row for VS Code, its own id while the line is on).
   */
  private agentItem(
    node: { sessionId: string; id: string; project?: string },
    v: SessionView | undefined,
    rowId: string,
    contextValue: string,
    line = false,
  ): vscode.TreeItem {
    const a = v?.agents.find((x) => x.id === node.id);
    if (a?.task) line = false; // a task in the background: no line of its own
    const item = new vscode.TreeItem(a?.description ?? 'Sub-agent', line && a ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
    item.id = line ? `${rowId}:line` : rowId;
    item.contextValue = contextValue;
    if (!a) return item;
    const session = node.project ? this.xsessionNode(node.project, node.sessionId) : this.sessionNode(node.sessionId);
    if (a.task) {
      // what it is (its row says that by the privacy rules of the session's activity), that it runs in
      // the background; the icon of a working agent, how long it runs as the badge (SessionDecorations)
      item.description = 'in the background';
      item.iconPath = this.agentIcon(node.id, 'running');
      item.resourceUri = agentUri(node.sessionId, node.id);
      item.command = { command: 'sessionTree.open', title: 'Open Session', arguments: [session] };
      return item;
    }
    const kind = a.type === 'workflow-subagent' ? a.phase ?? 'workflow' : a.type;
    item.description = line ? kind : [kind, a.status === 'done' ? undefined : a.action].filter(Boolean).join(' · ');
    item.iconPath =
      a.status === 'done' ? new vscode.ThemeIcon('check', new vscode.ThemeColor('disabledForeground')) : this.agentIcon(node.id, a.status);
    item.resourceUri = agentUri(node.sessionId, node.id);
    item.command = { command: 'sessionTree.open', title: 'Open Session', arguments: [session] };
    return item;
  }

  /**
   * `line`: the agent has its own second line. What it does is shown there then, not here: its row
   * is not drawn again when that changes, and VS Code keeps a row's tooltip until it is.
   */
  private agentTooltip(item: vscode.TreeItem, a: AgentView | undefined, line: boolean, project?: OtherProject): vscode.TreeItem {
    if (!a) return item;
    if (a.task) return this.taskTooltip(item, a, project);
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${escapeMd(a.description)}**\n\n`);
    const state =
      a.status === 'done'
        ? `$(check) Finished${a.doneAt ? ` ${agoText(a.doneAt)}` : ''}`
        : `$(${STATUS[a.status === 'running' ? 'running' : a.status].icon}) ${a.status === 'running' ? 'Working' : STATUS[a.status].text} — ${ago(a.startedAt) === 'now' ? 'started just now' : `for ${ago(a.startedAt)}`}`;
    md.appendMarkdown(`${state}\n\n`);
    const facts = [`Sub-agent: ${escapeMd(a.type)}`];
    if (a.phase) facts.push(`phase ${escapeMd(a.phase)}`);
    if (a.model) facts.push(escapeMd(a.model));
    facts.push(a.background ? 'in the background' : 'the session waits for it');
    md.appendMarkdown(`${facts.join('  ·  ')}\n\n`);
    if (a.action && !line) md.appendMarkdown(`${a.status === 'done' ? 'Last' : 'Now'}: ${escapeMd(a.action)}\n\n`);
    md.appendMarkdown(project ? `Click to open the session in the window of ${escapeMd(project.name)}.` : `Click to open the session.`);
    item.tooltip = md;
    return item;
  }

  /**
   * A task the session started in the background: what it is (as on its row), for how long it runs,
   * its tool only with sessionTree.showSessionActivity (as the session's tooltip names a tool).
   */
  private taskTooltip(item: vscode.TreeItem, a: AgentView, project?: OtherProject): vscode.TreeItem {
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${escapeMd(a.description)}**\n\n`);
    md.appendMarkdown(`$(server-process) Running in the background — ${ago(a.startedAt) === 'now' ? 'started just now' : `for ${ago(a.startedAt)}`}\n\n`);
    const showActivity = vscode.workspace.getConfiguration('sessionTree').get<boolean>('showSessionActivity', true);
    const kind = a.task === 'Bash' ? 'Shell command' : a.task === 'Other' ? 'Task' : a.task;
    md.appendMarkdown(`${showActivity ? `${kind} · started` : 'Started'} by the session, which does not wait for it\n\n`);
    md.appendMarkdown(project ? `Click to open the session in the window of ${escapeMd(project.name)}.` : `Click to open the session.`);
    item.tooltip = md;
    return item;
  }

  /** Tooltip is built on hover, so it is always current and never forces a re-render. */
  resolveTreeItem(item: vscode.TreeItem, node: Node): vscode.TreeItem {
    if (node.kind === 'folder') return this.folderTooltip(item, this.store.state, node.id, this.folderCounts(node.id), model.isCollapsed(this.store.state, node.id));
    if (node.kind === 'xfolder') {
      const p = this.otherOf(node.project);
      if (!p || !p.state.folders[node.id]) return item;
      return this.folderTooltip(item, p.state, node.id, this.otherFolderCounts(p, node.id), this.isOtherFolderCollapsed(node.project, node.id), p);
    }
    if (node.kind === 'project') return this.projectTooltip(item, node);
    if (node.kind === 'agent') return this.agentTooltip(item, this.agentView(node.sessionId, node.id), this.hasLine(node.sessionId) && this.agentLineSet);
    if (node.kind === 'xagent') {
      const p = this.otherOf(node.project);
      return this.agentTooltip(item, p?.sessions.get(node.sessionId)?.agents.find((a) => a.id === node.id), this.otherAgentHasLine(node.project, node.sessionId), p);
    }
    if (node.kind === 'aline' || node.kind === 'xaline') {
      const p = node.kind === 'xaline' ? this.otherOf(node.project) : undefined;
      const a = this.agentLineView(node);
      if (a) item.tooltip = new vscode.MarkdownString(`${escapeMd(agentLine(a, this.lineOptions()).text)}\n\n${p ? `Click to open the session in the window of ${escapeMd(p.name)}.` : 'Click to open the session.'}`);
      return item;
    }
    if (node.kind === 'line' || node.kind === 'xline') {
      const p = node.kind === 'xline' ? this.otherOf(node.project) : undefined;
      const l = node.kind === 'line' ? this.lineOf(node.sessionId) : this.otherLineOf(node.project, node.sessionId);
      if (l) item.tooltip = new vscode.MarkdownString(`${escapeMd(l.text)}\n\n${p ? `Click to open the session in the window of ${escapeMd(p.name)}.` : 'Click to open the session.'}`);
      return item;
    }
    if (node.kind === 'xsession') {
      const p = this.otherOf(node.project);
      const v = p?.sessions.get(node.id);
      return v ? this.sessionTooltip(item, v, this.activeLine(v), p) : item;
    }
    if (node.kind !== 'session') return item;
    const v = this.store.get(node.id);
    return v ? this.sessionTooltip(item, v, this.hasLine(v.id)) : item;
  }

  /**
   * A session row's tooltip: the title in the session's colour and its id right below it (where it is
   * seen without scrolling down), the status in its colour, the rest in the usual text, the times grey.
   */
  private sessionTooltip(item: vscode.TreeItem, v: SessionView, line: boolean, project?: OtherProject): vscode.TreeItem {
    const st = STATUS[v.status];
    const md = new vscode.MarkdownString(undefined, true);
    md.supportHtml = true; // only for the colours (inColor); every text from a session is escaped
    const nameColor = v.color ?? v.label?.color;
    md.appendMarkdown(`${inColor(nameColor ? colorId(nameColor) : undefined, `**${escapeMd(v.title)}**`)}  \n`);
    md.appendMarkdown(`\`${v.id}\`\n\n`);
    const failed = v.status === 'done' && v.apiError !== undefined ? ` — ${apiErrorText(v.apiError)}` : '';
    md.appendMarkdown(
      inColor(st.color, `$(${st.icon.replace('~spin', '')}) ${st.text}${failed}${v.markedUnread !== undefined && v.status === 'done' ? ' (marked as unread)' : ''}${v.viaAgents ? ' — in a sub-agent' : ''}`),
    );
    // the tool only with showSessionActivity (the event alone says nothing about what is done)
    const showActivity = vscode.workspace.getConfiguration('sessionTree').get<boolean>('showSessionActivity', true);
    const tool = showActivity && v.event?.toolName ? `: ${escapeMd(v.event.toolName)}` : '';
    if (v.event) md.appendMarkdown(inColor(MUTED, `${v.viaAgents ? '; the session' : ' —'} last signal ${agoText(v.event.at)} (${escapeMd(v.event.event)}${tool})`));
    md.appendMarkdown('\n\n');
    // (with the second line it stands right below; this tooltip is not drawn again when it changes)
    if (v.action && !line) md.appendMarkdown(`Now: ${escapeMd(v.action)}\n\n`);
    const facts: string[] = [];
    if (project) facts.push(`$(root-folder) ${escapeMd(project.name)}`);
    if (v.resume?.gitBranch) facts.push(`$(git-branch) ${escapeMd(v.resume.gitBranch)}`);
    if (v.label) facts.push(inColor(v.label.color ? colorId(v.label.color) : undefined, `$(tag) ${escapeMd(v.label.name)}`));
    const agents = v.agents.filter((a) => !a.task);
    if (agents.length) facts.push(`$(type-hierarchy-sub) Sub-agent${agents.length > 1 ? 's' : ''}: ${agentCounts(agents)}`);
    if (v.backgroundTasks) facts.push(`$(server-process) ${tasksText(v.backgroundTasks)}`);
    if (!project) facts.push(this.isOpenInTab(v.title) ? '$(window) Open in a tab' : '$(history) Not open in a tab');
    if (v.pinned && !v.hidden) facts.push(project ? '$(pin) Pinned in its window' : '$(pin) Pinned — it keeps its place; Unpin puts it back in the order by activity');
    if (v.hidden) facts.push('$(eye-closed) Hidden — counted nowhere until you unhide it or it does something');
    md.appendMarkdown(`${facts.join('  ·  ')}\n\n`);
    const showConversation = vscode.workspace.getConfiguration('sessionTree').get<boolean>('showConversationInTooltip', true);
    if (showConversation && (v.resume?.lastPrompt || v.resume?.lastReply)) {
      md.appendMarkdown('---\n\n');
      if (v.resume.lastPrompt) md.appendMarkdown(`${inColor(YOU_COLOR, '**You:**')} ${escapeMd(v.resume.lastPrompt)}\n\n`);
      if (v.resume.lastReply) md.appendMarkdown(`${inColor(CLAUDE_COLOR, '**Claude:**')} ${escapeMd(v.resume.lastReply)}\n\n`);
      md.appendMarkdown('---\n\n');
    }
    const when = ago(v.lastActivity);
    md.appendMarkdown(inColor(MUTED, `Last activity: ${when === 'now' ? 'now' : `${when} ago`} (${escapeMd(new Date(v.lastActivity).toLocaleString())})`));
    if (project) md.appendMarkdown(`\n\n${inColor(MUTED, 'Another project: it opens in its own window.')}`);
    item.tooltip = md;
    return item;
  }

  private folderTooltip(item: vscode.TreeItem, state: model.TreeState, folderId: string, c: Record<Status, number>, collapsed: boolean, project?: OtherProject): vscode.TreeItem {
    if (!state.folders[folderId]) return item;
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${escapeMd(model.folderPath(state, folderId))}**\n\n`);
    const lines = INSIDE_ORDER.filter((st) => c[st]).map((st) => `$(${STATUS[st].icon}) ${STATUS[st].text}: ${c[st]}`);
    md.appendMarkdown(lines.length ? lines.join('  \n') : 'Nothing going on inside');
    if (lines.length && collapsed) md.appendMarkdown('\n\nExpand the folder to see the sessions.');
    if (project) md.appendMarkdown(`\n\nA folder of ${escapeMd(project.name)}: change it in its own window.`);
    item.tooltip = md;
    return item;
  }

  private projectTooltip(item: vscode.TreeItem, node: { kind: 'project'; key: string }): vscode.TreeItem {
    const own = this.isOwnProject(node);
    const p = own ? undefined : this.otherOf(node.key);
    const name = own ? this.store.ownProject?.name : p?.name;
    if (!name) return item;
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${escapeMd(name)}**\n\n`);
    const paths = own ? this.store.ownProject?.paths ?? [] : p?.paths ?? [];
    if (paths.length) md.appendMarkdown(`${paths.slice(0, 4).map((x) => `$(folder) ${escapeMd(redact(x))}`).join('  \n')}${paths.length > 4 ? `  \n… and ${paths.length - 4} more` : ''}\n\n`);
    const c = countStatuses(own ? this.placed() : p ? p.sessions.values() : []);
    const lines = INSIDE_ORDER.filter((st) => c[st]).map((st) => `$(${STATUS[st].icon}) ${STATUS[st].text}: ${c[st]}`);
    md.appendMarkdown(lines.length ? lines.join('  \n') : 'Nothing going on');
    if (own) md.appendMarkdown('\n\nThis window.');
    else if (p) {
      md.appendMarkdown(`\n\n${p.open ? '$(window) Open in another window.' : '$(history) Not open in a window.'} Read-only here: its folders and labels are changed in its own window; a session opens there.`);
      if (!p.published) md.appendMarkdown('\n\nNo folders or labels yet: they show once the project was open in a window with All Projects on.');
    }
    item.tooltip = md;
    return item;
  }

  handleDrag(source: readonly Node[], data: vscode.DataTransfer): void {
    // only this window's folders and sessions: another project is read-only here; a hidden session
    // keeps its folder until it is unhidden
    const nodes = source.filter((n) => n.kind === 'folder' || (n.kind === 'session' && !this.store.get(n.id)?.hidden));
    if (nodes.length) data.set(MIME, new vscode.DataTransferItem(nodes));
  }

  /** Is the row "Hidden", a hidden session or a row under one? Nothing is dropped there. */
  private underHidden(n: Node): boolean {
    if (n.kind === 'hidden') return true;
    const id = n.kind === 'session' ? n.id : n.kind === 'agent' || n.kind === 'line' || n.kind === 'aline' ? n.sessionId : undefined;
    return !!id && !!this.store.get(id)?.hidden;
  }

  handleDrop(target: Node | undefined, data: vscode.DataTransfer): void {
    const item = data.get(MIME);
    if (!item) return;
    if (target && (target.kind === 'xfolder' || target.kind === 'xsession' || target.kind === 'xagent' || target.kind === 'xline' || target.kind === 'xaline' || (target.kind === 'project' && !this.isOwnProject(target)))) {
      void vscode.window.setStatusBarMessage('Session Tree: another project is read-only here — move its sessions in its own window', 4000);
      return;
    }
    if (target && this.underHidden(target)) return;
    // VS Code puts its own JSON text under the same type on every drag of this tree: it stays there
    // when handleDrag set nothing (a hidden session, "Older", a sub-agent row, another project's row)
    if (!Array.isArray(item.value)) return;
    const nodes = (item.value as Node[]).filter((n) => n.kind === 'folder' || (n.kind === 'session' && !this.store.get(n.id)?.hidden));
    if (this.dropInPlace(target, nodes)) return;
    let dest: string | null = null;
    if (target?.kind === 'folder') dest = target.id;
    else if (target?.kind === 'session') dest = this.store.get(target.id)?.folderId ?? null;
    else if (target?.kind === 'agent' || target?.kind === 'line' || target?.kind === 'aline') dest = this.store.get(target.sessionId)?.folderId ?? null; // its session's folder
    let rejected = 0;
    for (const n of nodes) {
      if (n.kind === 'folder') {
        if (!model.moveFolder(this.store.state, n.id, dest)) rejected++;
      } else if (n.kind === 'session') {
        model.placeSession(this.store.state, n.id, dest);
      }
    }
    this.store.commit();
    if (rejected) void vscode.window.showWarningMessage('A folder cannot be moved into itself.');
  }

  /**
   * Sessions dropped onto a session of their own folder (or onto one of its rows): placed by hand
   * there — dragged down, right below it; dragged up, right above it — and pinned with every session
   * above the spot (model.placeAt). Anything else (a folder among them, a session of another folder,
   * a target under "Older") is a move to a folder as before: returns false.
   */
  private dropInPlace(target: Node | undefined, nodes: readonly Node[]): boolean {
    const targetId = target?.kind === 'session' ? target.id : target?.kind === 'agent' || target?.kind === 'line' || target?.kind === 'aline' ? target.sessionId : undefined;
    const t = targetId ? this.store.get(targetId) : undefined;
    if (!t || t.hidden || !nodes.length) return false;
    const folderId = t.folderId ?? null;
    const ids: string[] = [];
    for (const n of nodes) {
      const v = n.kind === 'session' ? this.store.get(n.id) : undefined;
      if (!v || (v.folderId ?? null) !== folderId) return false;
      ids.push(v.id);
    }
    const shown = this.sessionOrder(folderId);
    if (!shown.includes(t.id)) return false;
    // one dragged from "Older" comes after all the shown ones: dropped onto one, it lands above it
    const order = [...shown, ...ids.filter((id) => !shown.includes(id))];
    const from = Math.min(...ids.map((id) => order.indexOf(id)));
    if (!model.placeAt(this.store.state, order, ids, t.id, from < order.indexOf(t.id))) return ids.includes(t.id);
    this.store.commit();
    return true;
  }
}

/** How many sessions are in each state. */
function countStatuses(sessions: Iterable<SessionView>): Record<Status, number> {
  const c: Record<Status, number> = { running: 0, waiting: 0, done: 0, stale: 0, idle: 0 };
  for (const s of sessions) c[s.status]++;
  return c;
}

/** "1 waiting · 2 working": what a folder or project row says next to its name. */
function describeCounts(c: Record<Status, number>): string {
  const parts: string[] = [];
  if (c.waiting) parts.push(`${c.waiting} waiting`);
  if (c.running) parts.push(`${c.running} working`);
  if (c.done) parts.push(`${c.done} done`);
  if (c.stale) parts.push(`${c.stale} no signal`);
  return parts.join(' · ');
}

/** The most urgent state inside — shown by a collapsed folder or project. */
function insideOf(c: Record<Status, number>): Inside | undefined {
  return INSIDE_ORDER.find((st) => c[st] > 0);
}

/**
 * Right-edge badge with the time since the last activity (stays visible when the view is narrow)
 * and the title in the session's own colour (Colour…), else in its label's.
 */
export class SessionDecorations implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<vscode.Uri[]>();
  readonly onDidChangeFileDecorations = this.changed.event;
  private shown = new Map<string, string>();
  /** Folder id → colour shown on its name. */
  private shownFolders = new Map<string, string>();
  /** session/agent → badge + status shown */
  private shownAgents = new Map<string, string>();

  private agentKey(a: AgentView): string {
    return `${a.status}|${a.status === 'done' ? '' : compactAgo(a.startedAt)}`;
  }
  /** Working sessions: current title colour and when it changes next (random, per session). */
  private blink = new Map<string, { color: string; next: number }>();
  private timer?: NodeJS.Timeout;
  private readonly configListener: vscode.Disposable;

  constructor(private readonly store: SessionStore) {
    store.onDidRefresh(() => this.fireChanged());
    this.configListener = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('sessionTree.animateWorkingTitle') || e.affectsConfiguration('workbench.reduceMotion')) {
        this.shown.clear();
        this.fireChanged();
      }
    });
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.configListener.dispose();
    this.changed.dispose();
  }

  private animateTitles(): boolean {
    return vscode.workspace.getConfiguration('sessionTree').get<boolean>('animateWorkingTitle', false) && !reduceMotion();
  }

  /** The timer runs only while some session is working (and blinking is on). */
  private syncTimer(): void {
    const needed = this.animateTitles() && this.store.shown().some((v) => v.status === 'running');
    if (needed && !this.timer) this.timer = setInterval(() => this.tick(), 300);
    if (!needed && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** Each working session gets a new random colour after a random 0.9–2.2 s. */
  tick(now = Date.now()): void {
    const changed: vscode.Uri[] = [];
    const live = new Set<string>();
    if (this.animateTitles()) {
      for (const v of this.store.shown()) {
        if (v.status !== 'running') continue;
        live.add(v.id);
        const b = this.blink.get(v.id);
        if (b && b.next > now) continue;
        let color = BLINK_COLORS[Math.floor(Math.random() * BLINK_COLORS.length)];
        if (b && color === b.color) color = BLINK_COLORS[(BLINK_COLORS.indexOf(color) + 1) % BLINK_COLORS.length];
        this.blink.set(v.id, { color, next: now + 900 + Math.random() * 1300 });
        changed.push(sessionUri(v.id));
      }
    }
    for (const id of [...this.blink.keys()]) {
      if (!live.has(id)) {
        this.blink.delete(id); // stopped working → back to its own or its label's colour
        changed.push(sessionUri(id));
      }
    }
    if (changed.length) this.changed.fire(changed);
    if (!live.size) this.syncTimer();
  }

  private key(v: SessionView): string {
    return `${compactAgo(v.lastActivity)}|${v.label?.name ?? ''}|${v.label?.color ?? ''}|${v.color ?? ''}|${v.status === 'running' ? 'run' : ''}`;
  }

  /** Only rows whose badge or colour really changed are re-decorated — re-decorating everything made labelled rows blink. */
  private fireChanged(): void {
    const changed: vscode.Uri[] = [];
    const seen = new Set<string>();
    // every session row of the tree (with all projects shown, the other projects' too: session ids are unique)
    const shown = this.store.shown();
    for (const v of shown) {
      seen.add(v.id);
      const k = this.key(v);
      if (this.shown.get(v.id) !== k) {
        this.shown.set(v.id, k);
        changed.push(sessionUri(v.id));
      }
    }
    for (const id of [...this.shown.keys()]) {
      if (!seen.has(id)) {
        this.shown.delete(id);
        changed.push(sessionUri(id));
      }
    }
    // folders by their URI path: "<id>" here, "<project hash>/<id>" for another project's
    const folders = new Map<string, string>();
    for (const [id, f] of Object.entries(this.store.state.folders)) folders.set(id, f.color ?? '');
    for (const p of this.store.others()) for (const [id, f] of Object.entries(p.state.folders)) folders.set(`${p.hash}/${id}`, f.color ?? '');
    for (const [key, color] of folders) {
      if ((this.shownFolders.get(key) ?? '') !== color) {
        this.shownFolders.set(key, color);
        changed.push(vscode.Uri.from({ scheme: FOLDER_SCHEME, path: `/${key}` }));
      }
    }
    for (const key of [...this.shownFolders.keys()]) if (!folders.has(key)) this.shownFolders.delete(key);
    const agents = new Set<string>();
    for (const v of shown) {
      for (const a of v.agents) {
        const key = `${v.id}/${a.id}`;
        agents.add(key);
        if (this.shownAgents.get(key) !== this.agentKey(a)) {
          this.shownAgents.set(key, this.agentKey(a));
          changed.push(agentUri(v.id, a.id));
        }
      }
    }
    for (const key of [...this.shownAgents.keys()]) if (!agents.has(key)) this.shownAgents.delete(key);
    if (changed.length) this.changed.fire(changed);
    this.syncTimer();
    if (this.timer) this.tick(); // a session just started working: first colour right away
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme === LINE_SCHEME) return new vscode.FileDecoration(undefined, undefined, new vscode.ThemeColor(LINE_TEXT_COLOR));
    if (uri.scheme === AGENT_SCHEME) {
      const [, sid, aid] = uri.path.split('/');
      const a = this.store.lookup(sid)?.agents.find((x) => x.id === aid);
      if (!a) return undefined;
      this.shownAgents.set(`${sid}/${aid}`, this.agentKey(a));
      // working: how long it runs (right edge); finished: dimmed
      return a.status === 'done'
        ? new vscode.FileDecoration(undefined, undefined, new vscode.ThemeColor('disabledForeground'))
        : new vscode.FileDecoration(compactAgo(a.startedAt), undefined);
    }
    if (uri.scheme === FOLDER_SCHEME) {
      const key = uri.path.slice(1);
      const [a, b] = key.split('/');
      const color = b === undefined ? this.store.state.folders[a]?.color : this.store.others().find((p) => p.hash === a)?.state.folders[b]?.color;
      this.shownFolders.set(key, color ?? '');
      return color ? new vscode.FileDecoration(undefined, undefined, new vscode.ThemeColor(colorId(color))) : undefined;
    }
    if (uri.scheme !== SESSION_SCHEME) return undefined;
    const v = this.store.lookup(uri.path.slice(1));
    if (!v) return undefined;
    this.shown.set(v.id, this.key(v));
    const blink = v.status === 'running' && this.animateTitles() ? this.blink.get(v.id) : undefined;
    // its own colour first, else its label's
    const own = v.color ?? v.label?.color;
    const color = blink ? blink.color : own ? colorId(own) : undefined;
    return new vscode.FileDecoration(compactAgo(v.lastActivity), v.label?.name, color ? new vscode.ThemeColor(color) : undefined);
  }
}

export const sessionUri = (id: string): vscode.Uri => vscode.Uri.from({ scheme: SESSION_SCHEME, path: `/${id}` });
/** The colour of a second line's text: the grey of descriptions. */
export const LINE_TEXT_COLOR = 'descriptionForeground';
/** Tooltips: times and other secondary text in the grey of descriptions. */
const MUTED = 'descriptionForeground';
/** Tooltips: who said it in the conversation — theme colours no status uses (blue = working, orange = waiting). */
const YOU_COLOR = 'charts.purple';
const CLAUDE_COLOR = 'textLink.foreground';

/**
 * Tooltip markdown in a theme colour: a span VS Code keeps in a MarkdownString with supportHtml
 * (its sanitizer keeps a span's style only as "color:var(--vscode-…);", nothing else). The text
 * inside stays markdown; without a colour it is returned as it is.
 */
export function inColor(themeColor: string | undefined, md: string): string {
  if (!themeColor || !/^[a-zA-Z0-9]+(\.[a-zA-Z0-9]+)*$/.test(themeColor)) return md;
  return `<span style="color:var(--vscode-${themeColor.replace(/\./g, '-')});">${md}</span>`;
}
/** A folder's URI; one of another project carries the project's hash (its folder ids may be the same as this window's). */
export const folderUri = (id: string, projectHash?: string): vscode.Uri => vscode.Uri.from({ scheme: FOLDER_SCHEME, path: projectHash ? `/${projectHash}/${id}` : `/${id}` });
export const agentUri = (sessionId: string, id: string): vscode.Uri => vscode.Uri.from({ scheme: AGENT_SCHEME, path: `/${sessionId}/${id}` });
/** Theme colour contributed in package.json (contributes.colors) — the same hex as the icons in media/. */
export const colorId = (color: model.ColorName): string => `sessionTree.color.${color}`;

export function escapeMd(s: string): string {
  return s.replace(/[\\`*_{}\[\]()#+\-.!|<>$]/g, (c) => `\\${c}`);
}
