import * as vscode from 'vscode';
import { agentCounts, type AgentView } from './core/agents';
import * as model from './core/model';
import { lineKey, SecondLine, secondLine, SecondLineOptions } from './core/secondline';
import { Status } from './core/status';
import { ago, agoText, compactAgo } from './core/time';
import { sessionRowKey, ViewStateStore } from './core/viewstate';
import { SessionStore, SessionView, SORT_WINDOW_MS } from './store';

export type Node =
  | { kind: 'folder'; id: string }
  | { kind: 'session'; id: string }
  | { kind: 'agent'; sessionId: string; id: string }
  /** The second line under a session (sessionTree.showSecondLine): always its first child. */
  | { kind: 'line'; sessionId: string }
  | { kind: 'older' }
  | { kind: 'setup' };

const MIME = 'application/vnd.code.tree.sessiontree.view';
export const SESSION_SCHEME = 'claude-session';
export const FOLDER_SCHEME = 'claude-session-folder';
export const AGENT_SCHEME = 'claude-session-agent';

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
const SETUP: Node = { kind: 'setup' };

const isLive = (s: SessionView): boolean => s.status === 'running' || s.status === 'waiting' || s.status === 'done' || s.status === 'stale';

/** Is the second line on? (sessionTree.showSecondLine) */
export function secondLineSetting(): boolean {
  return vscode.workspace.getConfiguration('sessionTree').get<boolean>('showSecondLine', false);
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
  /** The second line under each session (outside "Older"): its own row, so it gets the whole width. */
  private lineOn = secondLineSetting();
  private last?: {
    layout: string;
    rows: Map<string, string>;
    folders: Map<string, string>;
    agentSets: Map<string, string>;
    agentRows: Map<string, string>;
    lines: Map<string, string>;
  };

  constructor(
    private readonly store: SessionStore,
    private readonly extensionUri?: vscode.Uri,
    /** Rows the user collapsed (session rows while the second line is on) — not part of the tree state. */
    private readonly viewState: ViewStateStore = new ViewStateStore(),
  ) {
    store.onDidChange(() => this.onStoreChange());
  }

  /**
   * Waiting / done / no signal: the same two bubbles — front bubble lit orange with "?", lit green
   * with a check, or a dashed amber outline (media/status, scripts/icons.js), so every state looks like one set.
   */
  private statusIcon(status: 'waiting' | 'done' | 'stale'): vscode.TreeItem['iconPath'] {
    const st = STATUS[status];
    if (!this.extensionUri) return new vscode.ThemeIcon(st.icon, st.color ? new vscode.ThemeColor(st.color) : undefined);
    return {
      light: vscode.Uri.joinPath(this.extensionUri, 'media', 'status', `${status}-light.svg`),
      dark: vscode.Uri.joinPath(this.extensionUri, 'media', 'status', `${status}-dark.svg`),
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
  private workingIcon(sessionId: string): vscode.TreeItem['iconPath'] {
    if (!this.extensionUri || reduceMotion()) return new vscode.ThemeIcon('comment-discussion', new vscode.ThemeColor('charts.blue'));
    let h = 0;
    for (let i = 0; i < sessionId.length; i++) h = (h * 31 + sessionId.charCodeAt(i)) >>> 0;
    const n = h % WORKING_VARIANTS; // each session its own rhythm and colours, always the same one
    return {
      light: vscode.Uri.joinPath(this.extensionUri, 'media', 'working', `w${n}-light.svg`),
      dark: vscode.Uri.joinPath(this.extensionUri, 'media', 'working', `w${n}-dark.svg`),
    };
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

  get secondLineOn(): boolean {
    return this.lineOn;
  }

  /**
   * Turns the second line on or off: one full refresh. Every session row outside "Older" is drawn
   * under another id then (see getTreeItem), so VS Code applies its expanded / collapsed state.
   */
  setSecondLine(on: boolean): void {
    if (on === this.lineOn) return;
    const before = new Map(this.store.all().map((v) => [v.id, this.rowId(v.id)]));
    this.lineOn = on;
    // With the line off again, a row keeps the "agents" id only while it has agents: one drawn
    // anew without them must still switch ids with its first agent (see onStoreChange).
    this.agentRowIds = new Set(this.store.all().filter((v) => v.agents.length).map((v) => v.id));
    const redrawn = [...before].filter(([id, rowId]) => this.rowId(id) !== rowId).map(([id]) => id);
    this.onStoreChange(); // the layout key has the setting: a full refresh
    this.switched.fire(redrawn); // a selected session row lost its selection with its id
  }

  /**
   * The id of a session's row. VS Code applies "expanded" only to a row it has not drawn yet: a
   * session that gets its first sub-agent is a new row for it (its own id), so the agents show at
   * once, without scrolling. The id is kept after that: each change of it drops the row's
   * selection and scrolls the list. With the second line the row always has a child: one id of
   * its own while the line is on, new when the line is turned on (so VS Code applies the
   * remembered state), kept when agents come and go.
   */
  private rowId(id: string, line = this.hasLine(id)): string {
    if (line) return `s:${id}:line`;
    return this.agentRowIds.has(id) || this.store.get(id)?.agents.length ? `s:${id}:agents` : `s:${id}`;
  }

  /** Does this session have the second line under it? (the line is on and the session is not in "Older") */
  hasLine(sessionId: string): boolean {
    if (!this.lineOn) return false;
    const v = this.store.get(sessionId);
    return !!v && !this.isOlder(v);
  }

  /** What the second line of a session says now (undefined: it has none). */
  lineOf(sessionId: string, options = this.lineOptions()): SecondLine | undefined {
    const v = this.store.get(sessionId);
    return v && this.hasLine(sessionId) ? secondLine(v, options) : undefined;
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

  /** Claude tab labels in this window; idle sessions that are open get a brighter icon. */
  setOpenTabLabels(labels: string[]): void {
    const next = labels.map((l) => l.replace(/\s+/g, ' ').trim()).sort();
    if (next.join('\u0001') === this.openTabLabels.join('\u0001')) return;
    this.openTabLabels = next;
    this.changed.fire(); // tabs open / close rarely — a full refresh is fine
  }

  /** Re-render everything (e.g. after the icon setting changed). */
  refreshAll(): void {
    if (this.last) this.last.lines = this.lineKeys(); // the full refresh draws them as they are now
    this.changed.fire();
  }

  /**
   * Re-renders the rows whose content changed though the sessions did not (a setting the rows
   * depend on, e.g. showConversationInTooltip for the second line).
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

  /** Idle sessions: a conversation icon (bright = open in a tab, dimmed = history), plain dots, or nothing. */
  private idleIcon(v: SessionView): vscode.ThemeIcon {
    const style = vscode.workspace.getConfiguration('sessionTree').get<string>('idleIcon', 'conversation');
    if (style === 'dot') return new vscode.ThemeIcon('circle-outline');
    if (style === 'none') return new vscode.ThemeIcon('blank');
    return this.isOpenInTab(v.title)
      ? new vscode.ThemeIcon('comment-discussion')
      : new vscode.ThemeIcon('comment-discussion', new vscode.ThemeColor('disabledForeground'));
  }

  /** Shows a clickable "Turn on live status" row at the top while the hooks are missing. */
  setSetupRow(show: boolean): void {
    if (show === this.setupRow) return;
    this.setupRow = show;
    this.onStoreChange();
  }

  /** Which sessions sit where, in which order — a change here needs a full refresh. */
  private layoutKey(): string {
    const s = this.store.state;
    const parts = [this.setupRow ? 'setup' : '', this.lineOn ? 'line' : '', JSON.stringify(s.folders), JSON.stringify(s.labelDefs)];
    for (const container of [null, ...Object.keys(s.folders)]) parts.push(this.sessionsIn(container).map((v) => v.id).join(','));
    parts.push(this.olderSessions().map((v) => v.id).join(','));
    return parts.join('\u0002');
  }

  /** Sessions with the second line (none while it is off). */
  private lineSessions(): SessionView[] {
    if (!this.lineOn) return [];
    const cutoff = this.recentCutoff();
    return this.store.all().filter((v) => !this.isOlder(v, cutoff));
  }

  /** The second line of each session that has one, as compared between refreshes. */
  private lineKeys(sessions = this.lineSessions()): Map<string, string> {
    const options = this.lineOptions();
    return new Map(sessions.map((v) => [v.id, lineKey(secondLine(v, options))]));
  }

  /**
   * Refreshes as little as possible: a status / title / label change re-renders that one row
   * (plus the folder whose "2 working" changed), a change of a second line only that line; only
   * layout changes refresh the whole tree.
   */
  private onStoreChange(): void {
    const layout = this.layoutKey();
    const withLine = this.lineSessions();
    const lineIds = new Set(withLine.map((v) => v.id));
    // with the second line, what the session does is shown there, not on the session's row
    const rows = new Map(
      this.store.all().map((v) => [v.id, `${v.title}\u0001${v.status}\u0001${v.label?.id ?? ''}\u0001${lineIds.has(v.id) ? '' : v.action ?? ''}`]),
    );
    const lines = this.lineKeys(withLine);
    const folders = new Map(Object.keys(this.store.state.folders).map((id) => [id, `${this.folderDescription(id)}\u0001${this.folderInside(id) ?? ''}`]));
    const agentSets = new Map<string, string>();
    const agentRows = new Map<string, string>();
    for (const v of this.store.all()) {
      agentSets.set(v.id, v.agents.map((a) => a.id).join(','));
      for (const a of v.agents) agentRows.set(`${v.id}/${a.id}`, `${a.status}\u0001${a.action ?? ''}\u0001${a.description}\u0001${a.phase ?? ''}`);
    }
    const prev = this.last;
    this.last = { layout, rows, folders, agentSets, agentRows, lines };
    this.pruneViewState();
    if (!prev) {
      for (const [id, set] of agentSets) if (set) this.agentRowIds.add(id);
      this.changed.fire();
      return;
    }
    const nodes: Node[] = [];
    for (const [id, k] of rows) if (prev.rows.get(id) !== k) nodes.push(this.sessionNode(id));
    for (const [id, d] of folders) if (prev.folders.get(id) !== d) nodes.push(this.folderNode(id));
    const sessionsWithNewAgents = new Set<string>();
    const redrawn: string[] = [];
    let whole = prev.layout !== layout;
    for (const id of new Set([...agentSets.keys(), ...prev.agentSets.keys()])) {
      const set = agentSets.get(id) ?? '';
      const before = prev.agentSets.get(id) ?? '';
      if (before === set || !rows.has(id)) continue;
      sessionsWithNewAgents.add(id); // agents came or went: the session row and its children
      // A row with the second line has children all the time: it keeps its id, and VS Code its state.
      if (set && !this.agentRowIds.has(id) && !lineIds.has(id)) {
        // its first agent: the row gets another id, so its parent draws it again
        this.agentRowIds.add(id);
        redrawn.push(id);
        const parent = this.getParent(this.sessionNode(id));
        if (!parent) whole = true;
        else if (!nodes.includes(parent)) nodes.push(parent);
      } else if (!nodes.includes(this.sessionNode(id))) nodes.push(this.sessionNode(id));
    }
    if (whole) this.changed.fire();
    else {
      for (const [key, k] of agentRows) {
        const [sid, aid] = key.split('/');
        if (!sessionsWithNewAgents.has(sid) && prev.agentRows.get(key) !== k) nodes.push(this.agentNode(sid, aid));
      }
      // a refreshed session row draws its children again, its line among them
      for (const [id, k] of lines) if (prev.lines.get(id) !== k && !nodes.includes(this.sessionNode(id))) nodes.push(this.lineNode(id));
      if (nodes.length) this.changed.fire(nodes);
    }
    if (redrawn.length) this.switched.fire(redrawn);
  }

  private folderDescription(folderId: string): string {
    const c = this.folderCounts(folderId);
    const parts: string[] = [];
    if (c.waiting) parts.push(`${c.waiting} waiting`);
    if (c.running) parts.push(`${c.running} working`);
    if (c.done) parts.push(`${c.done} done`);
    if (c.stale) parts.push(`${c.stale} no signal`);
    return parts.join(' · ');
  }

  /** The most urgent state among the sessions inside (sub-folders included) — shown by a collapsed folder. */
  folderInside(folderId: string): Inside | undefined {
    const c = this.folderCounts(folderId);
    return INSIDE_ORDER.find((st) => c[st] > 0);
  }

  /** Session rows remembered as collapsed whose sessions are gone are forgotten. */
  private pruneViewState(): void {
    const all = this.store.all();
    if (!all.length) return; // nothing read (yet), or a folder that is not there for a moment: keep what is known
    this.viewState.prune(sessionRowKey(''), new Set(all.map((v) => sessionRowKey(v.id))));
  }

  /**
   * Collapsing / expanding a folder in the view: remembered (VS Code forgets it on reload) and the
   * icon follows. A session row with the second line: remembered in the view state (it is not part
   * of the tree, so it is not in its copy either).
   */
  setCollapsed(node: Node, collapsed: boolean): void {
    if (node.kind === 'session') {
      if (this.hasLine(node.id)) this.viewState.setCollapsed(sessionRowKey(node.id), collapsed, false);
      return;
    }
    if (node.kind !== 'folder' && node.kind !== 'older') return;
    const key = node.kind === 'folder' ? node.id : model.OLDER_KEY;
    if (node.kind === 'folder' && !this.store.state.folders[key]) return;
    if (model.isCollapsed(this.store.state, key) !== collapsed) {
      this.store.state.collapsed[key] = collapsed;
      this.store.persist();
    }
    // VS Code drops the rows inside a collapsed folder and makes them again, collapsed when they
    // have no agents at that moment: such a row takes the other id again with its next agents, so
    // it comes up open (the selection, lost with the dropped row anyway, comes back as for a first agent).
    const older = node.kind === 'older' ? new Set(this.olderSessions().map((v) => v.id)) : undefined;
    for (const id of [...this.agentRowIds]) {
      if (this.store.get(id)?.agents.length) continue;
      const fid = this.store.state.placement[id];
      const inside = older ? older.has(id) : fid !== undefined && model.isDescendant(this.store.state, fid, key);
      if (inside) this.agentRowIds.delete(id);
    }
    this.changed.fire([node]);
  }

  private recentCutoff(): number {
    const days = vscode.workspace.getConfiguration('sessionTree').get<number>('recentDays', 7);
    return Date.now() - Math.max(0, days) * 24 * 3600 * 1000;
  }

  private sessionsIn(folderId: string | null): SessionView[] {
    return this.store
      .all()
      .filter((s) => (s.folderId ?? null) === folderId)
      .sort(
        (a, b) =>
          Math.floor(b.lastActivity / SORT_WINDOW_MS) - Math.floor(a.lastActivity / SORT_WINDOW_MS) ||
          a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' }) ||
          a.id.localeCompare(b.id),
      );
  }

  private olderSessions(): SessionView[] {
    const cutoff = this.recentCutoff();
    return this.sessionsIn(null).filter((s) => s.lastActivity < cutoff && !isLive(s));
  }

  /** Is the session under "Older"? (no folder, inactive for longer than recentDays, nothing going on) */
  private isOlder(v: SessionView, cutoff = this.recentCutoff()): boolean {
    return !v.folderId && v.lastActivity < cutoff && !isLive(v);
  }

  /** Recursive status counts for a folder's description. */
  private folderCounts(folderId: string): Record<Status, number> {
    const c: Record<Status, number> = { running: 0, waiting: 0, done: 0, stale: 0, idle: 0 };
    for (const s of this.store.all()) {
      if (s.folderId && model.isDescendant(this.store.state, s.folderId, folderId)) c[s.status]++;
    }
    return c;
  }

  getChildren(node?: Node): Node[] {
    const s = this.store.state;
    if (!node) {
      const cutoff = this.recentCutoff();
      const folders: Node[] = model.childFolders(s, null).map((id) => this.folderNode(id));
      const loose: Node[] = this.sessionsIn(null)
        .filter((x) => x.lastActivity >= cutoff || isLive(x))
        .map((x) => this.sessionNode(x.id));
      const older: Node[] = this.olderSessions().length ? [OLDER] : [];
      const setup: Node[] = this.setupRow ? [SETUP] : [];
      return [...setup, ...folders, ...loose, ...older];
    }
    if (node.kind === 'folder') {
      return [
        ...model.childFolders(s, node.id).map((id) => this.folderNode(id)),
        ...this.sessionsIn(node.id).map((x) => this.sessionNode(x.id)),
      ];
    }
    if (node.kind === 'older') return this.olderSessions().map((x) => this.sessionNode(x.id));
    if (node.kind === 'session') {
      const agents = (this.store.get(node.id)?.agents ?? []).map((a) => this.agentNode(node.id, a.id));
      return this.hasLine(node.id) ? [this.lineNode(node.id), ...agents] : agents;
    }
    return [];
  }

  getParent(node: Node): Node | undefined {
    const s = this.store.state;
    if (node.kind === 'folder') {
      const p = s.folders[node.id]?.parent;
      return p ? this.folderNode(p) : undefined;
    }
    if (node.kind === 'agent' || node.kind === 'line') return this.sessionNode(node.sessionId);
    if (node.kind === 'session') {
      const v = this.store.get(node.id);
      if (v?.folderId) return this.folderNode(v.folderId);
      if (v && this.isOlder(v)) return OLDER;
    }
    return undefined;
  }

  /** Is the row on screen as far as folders go (none of the folders around it collapsed)? */
  isUnfolded(node: Node): boolean {
    for (let p = this.getParent(node); p; p = this.getParent(p)) {
      if (p.kind === 'folder' && model.isCollapsed(this.store.state, p.id)) return false;
      if (p.kind === 'older' && model.isCollapsed(this.store.state, model.OLDER_KEY)) return false;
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
    if (node.kind === 'folder') {
      const f = this.store.state.folders[node.id];
      const collapsed = model.isCollapsed(this.store.state, node.id);
      const item = new vscode.TreeItem(f?.name ?? '?', collapsed ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded);
      item.id = `f:${node.id}`;
      item.contextValue = 'folder';
      // Collapsed with something going on inside: the session icon of the most urgent state
      // (blinking while working) — a call to open it. Otherwise a closed / opened folder.
      const inside = collapsed ? this.folderInside(node.id) : undefined;
      item.iconPath =
        inside === 'running' ? this.workingIcon(`f:${node.id}`) : inside ? this.statusIcon(inside) : this.folderIcon(!collapsed, f?.color);
      item.resourceUri = folderUri(node.id); // name in the folder's colour (SessionDecorations)
      item.description = this.folderDescription(node.id);
      return item;
    }
    if (node.kind === 'agent') return this.agentItem(node.sessionId, node.id);
    if (node.kind === 'line') return this.lineItem(node.sessionId);
    const v = this.store.get(node.id);
    const line = this.hasLine(node.id);
    // working sub-agents hang under the session (they fold away a few minutes after they finish)
    const item = new vscode.TreeItem(
      v?.title ?? node.id,
      line
        ? this.isSessionCollapsed(node.id)
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.Expanded
        : v?.agents.length
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.None,
    );
    if (v?.agents.length) this.agentRowIds.add(node.id);
    item.id = this.rowId(node.id, line);
    item.contextValue = 'session';
    if (!v) return item;
    item.iconPath = v.status === 'idle' ? this.idleIcon(v) : v.status === 'running' ? this.workingIcon(v.id) : this.statusIcon(v.status);
    item.resourceUri = sessionUri(v.id);
    // The time is a decoration badge (see SessionDecorations) so it stays visible in a narrow view.
    // What it does or asks first: a narrow view cuts the end, and the label still shows as the colour
    // of the name. With the second line, that is where it goes: here only the label.
    item.description = line ? v.label?.name ?? '' : [v.action, v.label?.name].filter(Boolean).join(' · ');
    item.command = { command: 'sessionTree.open', title: 'Open Session', arguments: [node] };
    return item;
  }

  /**
   * The second line: its text as the label (VS Code cuts it at the edge of the view), an icon by
   * what it is. A click opens the session; no menu, nothing to drag.
   */
  private lineItem(sessionId: string): vscode.TreeItem {
    const l = this.lineOf(sessionId);
    const item = new vscode.TreeItem(l?.text ?? '', vscode.TreeItemCollapsibleState.None);
    item.id = `l:${sessionId}`;
    item.contextValue = 'line';
    if (!l) return item;
    item.iconPath = new vscode.ThemeIcon(l.icon, l.color ? new vscode.ThemeColor(l.color) : undefined);
    item.command = { command: 'sessionTree.open', title: 'Open Session', arguments: [this.sessionNode(sessionId)] };
    return item;
  }

  private agentView(sessionId: string, id: string): AgentView | undefined {
    return this.store.get(sessionId)?.agents.find((a) => a.id === id);
  }

  /** Sub-agent row: what it is for, its kind and what it is doing now. */
  private agentItem(sessionId: string, id: string): vscode.TreeItem {
    const a = this.agentView(sessionId, id);
    const item = new vscode.TreeItem(a?.description ?? 'Sub-agent', vscode.TreeItemCollapsibleState.None);
    item.id = `a:${sessionId}:${id}`;
    item.contextValue = 'agent';
    if (!a) return item;
    const kind = a.type === 'workflow-subagent' ? a.phase ?? 'workflow' : a.type;
    item.description = [kind, a.status === 'done' ? undefined : a.action].filter(Boolean).join(' · ');
    item.iconPath =
      a.status === 'done' ? new vscode.ThemeIcon('check', new vscode.ThemeColor('disabledForeground')) : this.agentIcon(id, a.status);
    item.resourceUri = agentUri(sessionId, id);
    item.command = { command: 'sessionTree.open', title: 'Open Session', arguments: [this.sessionNode(sessionId)] };
    return item;
  }

  private agentTooltip(item: vscode.TreeItem, sessionId: string, id: string): vscode.TreeItem {
    const a = this.agentView(sessionId, id);
    if (!a) return item;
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
    if (a.action) md.appendMarkdown(`${a.status === 'done' ? 'Last' : 'Now'}: ${escapeMd(a.action)}\n\n`);
    md.appendMarkdown(`Click to open the session.`);
    item.tooltip = md;
    return item;
  }

  /** Tooltip is built on hover, so it is always current and never forces a re-render. */
  resolveTreeItem(item: vscode.TreeItem, node: Node): vscode.TreeItem {
    if (node.kind === 'folder') return this.folderTooltip(item, node.id);
    if (node.kind === 'agent') return this.agentTooltip(item, node.sessionId, node.id);
    if (node.kind === 'line') {
      const l = this.lineOf(node.sessionId);
      if (l) item.tooltip = new vscode.MarkdownString(`${escapeMd(l.text)}\n\nClick to open the session.`);
      return item;
    }
    if (node.kind !== 'session') return item;
    const v = this.store.get(node.id);
    if (!v) return item;
    const st = STATUS[v.status];
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${escapeMd(v.title)}**\n\n`);
    md.appendMarkdown(`$(${st.icon.replace('~spin', '')}) ${st.text}${v.viaAgents ? ' — in a sub-agent' : ''}`);
    if (v.event) md.appendMarkdown(`${v.viaAgents ? '; the session' : ' —'} last signal ${agoText(v.event.at)} (${v.event.event}${v.event.toolName ? `: ${escapeMd(v.event.toolName)}` : ''})`);
    md.appendMarkdown('\n\n');
    // (with the second line it stands right below; this tooltip is not drawn again when it changes)
    if (v.action && !this.hasLine(v.id)) md.appendMarkdown(`Now: ${escapeMd(v.action)}\n\n`);
    const facts: string[] = [];
    if (v.resume?.gitBranch) facts.push(`$(git-branch) ${escapeMd(v.resume.gitBranch)}`);
    if (v.label) facts.push(`$(tag) ${escapeMd(v.label.name)}`);
    if (v.agents.length) facts.push(`$(type-hierarchy-sub) Sub-agent${v.agents.length > 1 ? 's' : ''}: ${agentCounts(v.agents)}`);
    facts.push(this.isOpenInTab(v.title) ? '$(window) Open in a tab' : '$(history) Not open in a tab');
    md.appendMarkdown(`${facts.join('  ·  ')}\n\n`);
    const showConversation = vscode.workspace.getConfiguration('sessionTree').get<boolean>('showConversationInTooltip', true);
    if (showConversation && (v.resume?.lastPrompt || v.resume?.lastReply)) {
      md.appendMarkdown('---\n\n');
      if (v.resume.lastPrompt) md.appendMarkdown(`**You:** ${escapeMd(v.resume.lastPrompt)}\n\n`);
      if (v.resume.lastReply) md.appendMarkdown(`**Claude:** ${escapeMd(v.resume.lastReply)}\n\n`);
      md.appendMarkdown('---\n\n');
    }
    const when = ago(v.lastActivity);
    md.appendMarkdown(`Last activity: ${when === 'now' ? 'now' : `${when} ago`} (${new Date(v.lastActivity).toLocaleString()})\n\n`);
    md.appendMarkdown(`\`${v.id}\``);
    item.tooltip = md;
    return item;
  }

  private folderTooltip(item: vscode.TreeItem, folderId: string): vscode.TreeItem {
    if (!this.store.state.folders[folderId]) return item;
    const c = this.folderCounts(folderId);
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${escapeMd(model.folderPath(this.store.state, folderId))}**\n\n`);
    const lines = INSIDE_ORDER.filter((st) => c[st]).map((st) => `$(${STATUS[st].icon}) ${STATUS[st].text}: ${c[st]}`);
    md.appendMarkdown(lines.length ? lines.join('  \n') : 'Nothing going on inside');
    if (lines.length && model.isCollapsed(this.store.state, folderId)) md.appendMarkdown('\n\nExpand the folder to see the sessions.');
    item.tooltip = md;
    return item;
  }

  handleDrag(source: readonly Node[], data: vscode.DataTransfer): void {
    const nodes = source.filter((n) => n.kind === 'folder' || n.kind === 'session');
    if (nodes.length) data.set(MIME, new vscode.DataTransferItem(nodes));
  }

  handleDrop(target: Node | undefined, data: vscode.DataTransfer): void {
    const item = data.get(MIME);
    if (!item) return;
    const nodes = item.value as Node[];
    let dest: string | null = null;
    if (target?.kind === 'folder') dest = target.id;
    else if (target?.kind === 'session') dest = this.store.get(target.id)?.folderId ?? null;
    else if (target?.kind === 'agent' || target?.kind === 'line') dest = this.store.get(target.sessionId)?.folderId ?? null; // its session's folder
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
}

/**
 * Right-edge badge with the time since the last activity (stays visible when the view is narrow)
 * and, for labelled sessions, the title in the label's colour.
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
    const needed = this.animateTitles() && this.store.all().some((v) => v.status === 'running');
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
      for (const v of this.store.all()) {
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
        this.blink.delete(id); // stopped working → back to the label colour
        changed.push(sessionUri(id));
      }
    }
    if (changed.length) this.changed.fire(changed);
    if (!live.size) this.syncTimer();
  }

  private key(v: SessionView): string {
    return `${compactAgo(v.lastActivity)}|${v.label?.name ?? ''}|${v.label?.color ?? ''}|${v.status === 'running' ? 'run' : ''}`;
  }

  /** Only rows whose badge or colour really changed are re-decorated — re-decorating everything made labelled rows blink. */
  private fireChanged(): void {
    const changed: vscode.Uri[] = [];
    const seen = new Set<string>();
    for (const v of this.store.all()) {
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
    const folders = this.store.state.folders;
    for (const [id, f] of Object.entries(folders)) {
      if ((this.shownFolders.get(id) ?? '') !== (f.color ?? '')) {
        this.shownFolders.set(id, f.color ?? '');
        changed.push(folderUri(id));
      }
    }
    for (const id of [...this.shownFolders.keys()]) if (!folders[id]) this.shownFolders.delete(id);
    const agents = new Set<string>();
    for (const v of this.store.all()) {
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
    if (uri.scheme === AGENT_SCHEME) {
      const [, sid, aid] = uri.path.split('/');
      const a = this.store.get(sid)?.agents.find((x) => x.id === aid);
      if (!a) return undefined;
      this.shownAgents.set(`${sid}/${aid}`, this.agentKey(a));
      // working: how long it runs (right edge); finished: dimmed
      return a.status === 'done'
        ? new vscode.FileDecoration(undefined, undefined, new vscode.ThemeColor('disabledForeground'))
        : new vscode.FileDecoration(compactAgo(a.startedAt), undefined);
    }
    if (uri.scheme === FOLDER_SCHEME) {
      const color = this.store.state.folders[uri.path.slice(1)]?.color;
      this.shownFolders.set(uri.path.slice(1), color ?? '');
      return color ? new vscode.FileDecoration(undefined, undefined, new vscode.ThemeColor(colorId(color))) : undefined;
    }
    if (uri.scheme !== SESSION_SCHEME) return undefined;
    const v = this.store.get(uri.path.slice(1));
    if (!v) return undefined;
    this.shown.set(v.id, this.key(v));
    const blink = v.status === 'running' && this.animateTitles() ? this.blink.get(v.id) : undefined;
    const color = blink ? blink.color : v.label?.color ? colorId(v.label.color) : undefined;
    return new vscode.FileDecoration(compactAgo(v.lastActivity), v.label?.name, color ? new vscode.ThemeColor(color) : undefined);
  }
}

export const sessionUri = (id: string): vscode.Uri => vscode.Uri.from({ scheme: SESSION_SCHEME, path: `/${id}` });
export const folderUri = (id: string): vscode.Uri => vscode.Uri.from({ scheme: FOLDER_SCHEME, path: `/${id}` });
export const agentUri = (sessionId: string, id: string): vscode.Uri => vscode.Uri.from({ scheme: AGENT_SCHEME, path: `/${sessionId}/${id}` });
/** Theme colour contributed in package.json (contributes.colors) — the same hex as the icons in media/. */
export const colorId = (color: model.ColorName): string => `sessionTree.color.${color}`;

export function escapeMd(s: string): string {
  return s.replace(/[\\`*_{}\[\]()#+\-.!|<>$]/g, (c) => `\\${c}`);
}
