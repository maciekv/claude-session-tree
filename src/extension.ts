import * as fs from 'fs';
import * as vscode from 'vscode';
import { attentionOrder, nextInCycle } from './core/attention';
import { PREVIOUS_IDS } from './core/carry';
import { redact } from './core/diagnostics';
import { GIT_FOR_WINDOWS_URL } from './core/gitbash';
import * as hooks from './core/hooks';
import * as model from './core/model';
import { settingsFile } from './core/paths';
import { untitledWorkspaceFile, WindowTarget } from './core/projects';
import { Reselect } from './core/reselect';
import { appendCustomTitle, cleanSessionName } from './core/rename';
import { fullTitle } from './core/transcripts';
import { ViewStateStore } from './core/viewstate';
import { checkSetup, SetupReport } from './diagnostics';
import { ProjectHub } from './projects';
import { SessionStore, SessionView } from './store';
import { agentLineSetting, allProjectsSetting, escapeMd, Node, rowOfSession, secondLineSetting, SessionDecorations, SessionTreeProvider } from './tree';
import { gitBashHere } from './windows';

const CLAUDE_OPEN_SESSION = 'claude-vscode.primaryEditor.open';
const CLAUDE_NEW_SESSION = 'claude-vscode.editor.open';
/** Claude Code's rename of the session in the active tab (through its running process: the tab, its list, /resume). */
const CLAUDE_RENAME_TAB = 'claude-vscode.renameSessionTab';
/** Claude Code's "Open in Terminal": runs claude with the arguments given, through its own launcher. */
const CLAUDE_TERMINAL = 'claude-vscode.terminal.open';
const CLAUDE_EXTENSION = 'anthropic.claude-code';
const PROMPT_DISMISSED_KEY = 'sessionTree.hooksPromptDismissed';
/** How long a window waits for Claude Code to start before it says it cannot open a session another window asked for. */
const CLAUDE_START_MS = 30_000;
/** The same when Claude Code is not installed or not enabled here: its command is not coming, the message comes sooner. */
const CLAUDE_MISSING_MS = 10_000;
/** A session asked for while the folder is not trusted opens when it is trusted within this time. */
const TRUST_WAIT_MS = 5 * 60_000;

/**
 * Opens a session tab; tests swap it so nothing leaves the test instance. `requested`: another
 * window asked this one to open it (sessionTree.showAllProjects).
 */
let openSession: (id: string, requested?: boolean) => Promise<void> = openClaudeSession;
/** Opens Claude Code's public link to a session (vscode.env.openExternal); tests swap it to see that nothing is opened that way. */
let openLink: (uri: vscode.Uri) => Thenable<boolean> = (uri) => vscode.env.openExternal(uri);
/** A session another window asked for while this folder was not trusted (Claude Code does not run then). */
let untrustedRequest: { id: string; at: number } | undefined;
/**
 * Brings the window of another project to the front, or opens one (sessionTree.showAllProjects).
 * vscode.openFolder looks for a window that has this folder or workspace file open before it looks
 * at forceNewWindow: that window is focused (restored when minimized). Without the flag, a folder
 * open nowhere would replace this window's folder. Tests swap it: it would open real windows.
 */
let openWindow: (uri: vscode.Uri) => Promise<void> = async (uri) => {
  await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: true });
};

/** A request for a window that is open and takes requests: not taken this soon = that window cannot (an older version, not reloaded). */
const UNCLAIMED_OPEN_MS = 5000;
/** The same for a window that has to be opened first (it takes requests once its extensions have started). */
const UNCLAIMED_NEW_MS = 20_000;
/** A row the extension selects (⌥⌘J): how many reveals at most, how long between them, and the
 * second look at an empty selection (VS Code empties it for a moment while it draws a refresh). */
const SELECT_TRIES = 5;
const SELECT_RETRY_MS = 300;
const SELECT_RECHECK_MS = 150;

export interface Api {
  store: SessionStore;
  provider: SessionTreeProvider;
  decorations: SessionDecorations;
  view: vscode.TreeView<Node>;
  /** What the view remembers about its rows (collapsed session rows), apart from the tree state. */
  viewState: ViewStateStore;
  /** The other windows' projects (sessionTree.showAllProjects). */
  hub: ProjectHub;
  /** For tests only (none: the real one again). */
  setOpener(fn?: (id: string) => Promise<void>): void;
  /** For tests only: what shows another project's window. */
  setWindowOpener(fn: (uri: vscode.Uri) => Promise<void>): void;
  /** For tests only: what opens Claude Code's public link (none: the real one again). */
  setLinkOpener(fn?: (uri: vscode.Uri) => Thenable<boolean>): void;
}

export function activate(ctx: vscode.ExtensionContext): Api {
  const log = vscode.window.createOutputChannel('Session Tree for Claude Code', { log: true });
  ctx.subscriptions.push(log);
  const hub = new ProjectHub(ctx.globalStorageUri, log);
  const store = new SessionStore(ctx, log, hub);
  const viewState = new ViewStateStore(ctx.workspaceState);
  const provider = new SessionTreeProvider(store, ctx.extensionUri, viewState);
  // all projects: on from the start when set (the store lists them with its first refresh)
  if (allProjectsSetting() && hub.root) {
    hub.setEnabled(true);
    store.setAllProjects(true);
    provider.setAllProjects(true);
  }
  const view = vscode.window.createTreeView<Node>('sessionTree.view', {
    treeDataProvider: provider,
    dragAndDropController: provider,
    canSelectMany: true,
    showCollapseAll: true,
  });
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.name = 'Session Tree for Claude Code';

  const decorations = new SessionDecorations(store);
  const reselect = new Reselect();
  let lastSelection: readonly Node[] = view.selection;
  // folders, projects and Older collapsed, counted. Not a session row: VS Code also reports a
  // collapse when a folded session row gains or loses its sub-agent rows — not the user's doing.
  let folds = 0;
  // selectSession: the latest call wins, an earlier one stops trying; the row it is bringing in
  let selectGen = 0;
  let selectingId: string | undefined;
  const isSessionRow = (n: Node, id: string): boolean => (n.kind === 'session' || n.kind === 'xsession') && n.id === id;
  const stopSelecting = (): void => {
    selectGen++;
    selectingId = undefined;
  };
  ctx.subscriptions.push(
    { dispose: stopSelecting }, // no reveal left trying after the extension stops
    store,
    hub,
    view,
    status,
    decorations,
    vscode.window.registerFileDecorationProvider(decorations),
    // remembered per folder (a collapsed folder shows what is going on inside) and per session row
    view.onDidCollapseElement((e) => {
      if (e.element.kind !== 'session' && e.element.kind !== 'xsession') folds++;
      provider.setCollapsed(e.element, true);
    }),
    view.onDidExpandElement((e) => provider.setCollapsed(e.element, false)),
    // A session row drawn again under its other id (its first sub-agent came) loses the selection.
    // It is selected again once the selection really went empty — at once when the view is
    // visible; a hidden view redraws when it is shown again and reports the empty selection then
    // (VS Code 1.90 and current) — never over a row picked in the meantime.
    // The selection: view.selection, or — when it is empty — the selection as last reported:
    // VS Code's view.selection loses rows it dropped on a refresh of a hidden view, which fires no
    // selection event (a cleared selection is reported, and kept). And VS Code 1.90 fires no event
    // for a row selected by view.reveal (⌥⌘J, a restored selection) — view.selection has it.
    provider.onDidRedrawSessions((ids) => reselect.redrawn(ids, view.selection.length ? view.selection : lastSelection, view.visible, Date.now())),
    view.onDidChangeVisibility((e) => {
      if (e.visible) reselect.shown(Date.now());
    }),
    view.onDidChangeSelection((e) => {
      lastSelection = e.selection;
      // another row picked while selectSession tries: the user's (its own reveal reports the row,
      // or — VS Code 1.90 — nothing or an empty selection)
      const target = selectingId;
      if (target && e.selection.length && !e.selection.some((n) => isSessionRow(n, target))) stopSelecting();
      const id = reselect.selectionChanged(e.selection, view.visible, Date.now());
      const node = id ? provider.nodeForSession(id) : undefined;
      if (id && node && provider.isUnfolded(node)) selectSession(id);
    }),
  );

  /**
   * Selects a session row the extension picked (⌥⌘J, a selection brought back). VS Code 1.90 loses
   * a reveal that meets a refresh it is still drawing (a redraw fired just before, e.g. the second
   * line switched): the reveal resolves and nothing is selected. So it looks, and reveals again a
   * few times — never over a row picked meanwhile, behind a folder or project folded meanwhile, nor
   * in a hidden view.
   */
  function selectSession(id: string): void {
    const gen = ++selectGen;
    selectingId = id;
    const before = view.selection;
    const unchanged = (sel: readonly Node[]): boolean => sel.length === before.length && sel.every((n, i) => n === before[i]);
    const foldsBefore = folds;
    let tries = 0;
    const end = (): void => {
      if (gen === selectGen) selectingId = undefined;
    };
    const reveal = (node: Node): void => {
      tries++;
      const next = (): void => {
        setTimeout(() => check(false), SELECT_RETRY_MS);
      };
      view.reveal(node, { select: true, focus: false }).then(next, next);
    };
    // after a reveal: done, given up, or once more
    const check = (again: boolean): void => {
      if (gen !== selectGen) return;
      const node = provider.nodeForSession(id);
      const sel = view.selection;
      if (!view.visible || !node || sel.some((n) => isSessionRow(n, id))) return end();
      if (sel.length && !unchanged(sel)) return end(); // another row picked meanwhile
      // VS Code empties view.selection while it draws a refresh: a look a moment later, first
      if (!sel.length && !again) {
        setTimeout(() => check(true), SELECT_RECHECK_MS);
        return;
      }
      if (folds !== foldsBefore && !provider.isUnfolded(node)) return end(); // folded away meanwhile
      if (tries >= SELECT_TRIES) return end();
      reveal(node);
    };
    const node = provider.nodeForSession(id);
    if (view.visible && node) reveal(node);
    else end();
  }

  let hooksOn = checkHooks();

  /**
   * The "Label" menu of a session row: VS Code takes menu items from package.json only (no names
   * made at run time, no check marks for extensions), so it lists in one click the default labels
   * of earlier versions a tree still has under their names (a tree starts without labels now); any
   * other label is under "Other Label…" — or "Choose Label…" when there is none of those.
   */
  let labelMenuKey = '';
  const updateLabelMenu = (): void => {
    const m = model.labelMenu(store.state.labelDefs);
    const key = JSON.stringify(m);
    if (key === labelMenuKey) return;
    labelMenuKey = key;
    for (const [id, on] of Object.entries(m.shown)) void vscode.commands.executeCommand('setContext', `sessionTree.label.${id}`, on);
    void vscode.commands.executeCommand('setContext', 'sessionTree.label.other', m.other);
    void vscode.commands.executeCommand('setContext', 'sessionTree.label.choose', m.choose);
  };

  const updateChrome = (): void => {
    const c = store.counts();
    const attention = c.waiting + c.done;
    view.badge = attention ? { value: attention, tooltip: `${c.waiting} waiting for you, ${c.done} finished` } : undefined;
    provider.setSetupRow(!hooksOn);
    const parts: string[] = [];
    if (c.running) parts.push(`$(comment-discussion) ${c.running}`);
    if (c.waiting) parts.push(`$(bell-dot) ${c.waiting}`);
    if (c.done) parts.push(`$(pass-filled) ${c.done}`);
    void vscode.commands.executeCommand('setContext', 'sessionTree.attention', attention > 0);
    updateLabelMenu();
    const show = vscode.workspace.getConfiguration('sessionTree').get<boolean>('showStatusBar', true);
    if (show && parts.length) {
      status.text = parts.join('  ');
      status.tooltip = statusTooltip(store, c);
      status.command = attention ? 'sessionTree.nextAttention' : 'sessionTree.view.focus';
      status.backgroundColor = c.waiting ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
      status.show();
    } else {
      status.hide();
    }
  };

  /** Which Claude sessions are open as tabs in this window. */
  const syncOpenTabs = (): void => {
    const labels = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .filter((t) => t.input instanceof vscode.TabInputWebview && t.input.viewType.includes('claudeVSCodePanel'))
      .map((t) => t.label);
    provider.setOpenTabLabels(labels);
  };
  syncOpenTabs();

  /** The active tab when it is a Claude tab. */
  const activeClaude = (): vscode.Tab | undefined => {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    return tab && tab.input instanceof vscode.TabInputWebview && tab.input.viewType.includes('claudeVSCodePanel') ? tab : undefined;
  };
  /**
   * The active Claude tab as last looked at: a session marked as unread counts as seen only when its
   * tab becomes the active one, not while it stays so (on a change of the tree, or when the window
   * comes to the front again) — it may have been marked while its tab was in front. Taken at start,
   * so a tab VS Code restores in front does not count either.
   */
  let activeClaudeTab = activeClaude()?.label;
  /** The same tab as an object: VS Code keeps a tab's object while it is open, so a tab that only got a new title is not another tab. */
  let activeClaudeTabRef = activeClaude();

  /**
   * The tree follows the Claude tab you switch to (sessionTree.revealActiveSession), as the Explorer
   * follows the editor: its session's row is selected — its folder, "Older" or its project opened
   * when needed — and the focus stays in the tab. Only a session of this window's project, the only
   * one with that title and not a hidden one; nothing while the view is not visible, nor when the
   * row is selected already (also among other rows) or one of its rows is — a click on a sub-agent,
   * a task or a second line opens the session, and its tab comes to the front.
   */
  const revealTabSession = (label: string): void => {
    if (!view.visible || !vscode.workspace.getConfiguration('sessionTree').get<boolean>('revealActiveSession', true)) return;
    const id = model.sessionShownInTab(label, store.all());
    if (!id || view.selection.some((n) => rowOfSession(n, id))) return;
    // as for ⌥⌘J: a redraw on its way brings this row back, not the one selected before
    reselect.selected(id, Date.now());
    selectSession(id);
  };

  /**
   * The Claude tab you are looking at counts as "seen"; when another Claude tab came to the front,
   * the tree selects its session. Not on a change of the tree, nor when the window comes to the front
   * again with the same tab, nor when the tab in front only got a new title.
   */
  const markActiveTabSeen = (): void => {
    const tab = activeClaude();
    const label = tab?.label;
    const changed = label !== activeClaudeTab;
    const switched = changed && tab !== activeClaudeTabRef;
    activeClaudeTab = label;
    activeClaudeTabRef = tab;
    if (label !== undefined && vscode.window.state.focused) store.markSeenByTabLabel(label, changed);
    if (label !== undefined && switched) revealTabSession(label);
  };

  ctx.subscriptions.push(
    store.onDidChange(() => {
      updateChrome();
      markActiveTabSeen();
    }),
    vscode.window.tabGroups.onDidChangeTabs(() => {
      syncOpenTabs();
      markActiveTabSeen();
    }),
    vscode.window.tabGroups.onDidChangeTabGroups(() => {
      syncOpenTabs();
      markActiveTabSeen();
    }),
    vscode.window.onDidChangeWindowState(markActiveTabSeen),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      hub.updateOwn();
      store.computeProjectDirs();
      store.refresh();
      store.publish();
    }),
    // another window published a change of its project; another window asks this one to open a session
    hub.onDidChangePublished(() => store.scheduleRefresh(300)),
    hub.onDidRequestOpen((requests) => {
      for (const r of requests) {
        log.info('Opening a session another window asked for');
        // seen once the store has it: a window that starts takes the request before its first listing
        void Promise.resolve().then(() => {
          if (store.get(r.session)) store.markSeen([r.session]);
        });
        void openSession(r.session, true);
      }
    }),
    // a session asked for in Restricted Mode: Claude Code starts once the folder is trusted
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      const r = untrustedRequest;
      untrustedRequest = undefined;
      if (r && Date.now() - r.at < TRUST_WAIT_MS) void openSession(r.id, true);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      // first: the store's refresh below then compares against the tree with or without the line
      if (e.affectsConfiguration('sessionTree.showSecondLine')) provider.setSecondLine(secondLineSetting());
      if (e.affectsConfiguration('sessionTree.showSubagentSecondLine')) provider.setSubagentSecondLine(agentLineSetting());
      if (e.affectsConfiguration('sessionTree.showAllProjects')) setAllProjects(allProjectsSetting());
      if (e.affectsConfiguration('sessionTree')) {
        store.refresh();
        provider.refreshChanged(); // e.g. showConversationInTooltip changes second lines, not the sessions
      }
      if (e.affectsConfiguration('sessionTree.idleIcon') || e.affectsConfiguration('workbench.reduceMotion')) provider.refreshAll();
    }),
  );

  const selection = (node?: Node, nodes?: Node[]): Node[] => {
    if (nodes && nodes.length) return nodes;
    if (node) return [node];
    return [...view.selection];
  };
  /**
   * This window's sessions among the rows (the ones folders and labels can be changed for) — not the
   * hidden ones: VS Code shows the menu of the row clicked, and passes every selected row.
   */
  const sessionIds = (node?: Node, nodes?: Node[]): string[] =>
    selection(node, nodes).flatMap((n) => (n.kind === 'session' && !store.get(n.id)?.hidden ? [n.id] : []));
  /** This window's hidden sessions among the rows (Unhide). */
  const hiddenIds = (node?: Node, nodes?: Node[]): string[] =>
    selection(node, nodes).flatMap((n) => (n.kind === 'session' && store.get(n.id)?.hidden ? [n.id] : []));

  /**
   * Turns all projects on (the store lists them before the tree draws them: one full refresh) or
   * off (the tree first, so it does not draw the projects going away).
   */
  function setAllProjects(on: boolean): void {
    if (on && !hub.root) return;
    if (on) {
      hub.setEnabled(true);
      store.setAllProjects(true);
      provider.setAllProjects(true);
      hub.claimNow();
    } else {
      provider.setAllProjects(false);
      store.setAllProjects(false);
      hub.setEnabled(false);
    }
    updateChrome();
  }

  /** Brings a project's window to the front or opens it; false when there is nothing that can be opened. */
  const showProjectWindow = async (t: WindowTarget | undefined): Promise<boolean> => {
    if (!t) return false;
    let uri: vscode.Uri;
    try {
      uri = t.uri ? vscode.Uri.parse(t.uri, true) : vscode.Uri.file(t.path!);
    } catch {
      return false;
    }
    // a path that is gone makes VS Code show "Path does not exist" and drop it from Open Recent
    if (uri.scheme === 'file') {
      if (!fs.existsSync(uri.fsPath)) return false;
    } else if (uri.scheme === 'untitled') {
      // an untitled workspace is deleted when its window closes without saving
      const file = hub.root && untitledWorkspaceFile(hub.root, uri.path);
      if (!file || !fs.existsSync(file)) return false;
    } else return false;
    try {
      await openWindow(uri);
      return true;
    } catch (err) {
      log.warn(`Could not open the window of another project: ${errorText(err)}`);
      return false;
    }
  };

  /**
   * Opens a session of another project in that project's window — never in this one (Claude would
   * work in the wrong folder): a request for its window (which opens the session and marks it
   * seen), then that window brought to the front, or opened.
   */
  const openInItsWindow = async (projectKey: string, sessionId: string): Promise<void> => {
    const p = store.other(projectKey);
    if (!p) return;
    store.markSeenElsewhere(sessionId);
    const request = hub.request(p.key, sessionId);
    const shown = await showProjectWindow(p.target);
    if (!request) {
      void vscode.window.showWarningMessage(`Session Tree: could not ask the window of “${p.name}” to open the session. Open it there.`);
      return;
    }
    if (!shown && !p.open) {
      void vscode.window.showInformationMessage(`Session Tree: “${p.name}” is not open in a window, and its folder could not be opened from here. Open it within two minutes and the session opens there.`);
      return;
    }
    const timer = setTimeout(
      () => {
        if (hub.pending(request)) {
          void vscode.window.showInformationMessage(
            `Session Tree: the window of “${p.name}” has not opened the session — open it there. (That window opens sessions asked for from here only with Session Tree 0.12 or later and "All Projects" on; reload it after an update.)`,
          );
        }
      },
      p.open ? UNCLAIMED_OPEN_MS : UNCLAIMED_NEW_MS,
    );
    timer.unref?.();
  };

  const pickFolder = async (placeHolder: string, exclude?: string): Promise<string | null | undefined> => {
    const s = store.state;
    const items: (vscode.QuickPickItem & { id: string | null })[] = [
      { label: '$(root-folder) Top level', id: null },
      ...Object.keys(s.folders)
        .filter((id) => !exclude || !model.isDescendant(s, id, exclude))
        .map((id) => ({ label: `$(folder) ${model.folderPath(s, id)}`, id }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder });
    return pick ? pick.id : undefined;
  };

  const reg = (id: string, fn: (...args: any[]) => unknown): void => {
    ctx.subscriptions.push(vscode.commands.registerCommand(id, fn));
  };

  reg('sessionTree.open', async (node?: Node) => {
    const target = node?.kind === 'session' || node?.kind === 'xsession' ? node : selection().find((n) => n.kind === 'session' || n.kind === 'xsession');
    if (target?.kind === 'xsession') return openInItsWindow(target.project, target.id);
    if (target?.kind !== 'session') return;
    store.markSeen([target.id]);
    await openSession(target.id);
  });

  /** The session a command on one session row works on: the row clicked, else the first selected one of this window (not a hidden one). */
  const oneSession = (node?: Node): SessionView | undefined => {
    const id = sessionIds(node)[0];
    return id ? store.get(id) : undefined;
  };
  const hasCommand = async (id: string): Promise<boolean> => (await vscode.commands.getCommands(true)).includes(id);
  /** Claude tabs of this window. */
  const claudeTabs = (): vscode.Tab[] =>
    vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputWebview && t.input.viewType.includes('claudeVSCodePanel'));
  /**
   * The Claude tab that shows this session for sure: the only open Claude tab whose label fits its
   * title (Claude Code cuts a tab's label after 24 characters), a label no other session fits.
   */
  const tabOf = (v: SessionView): vscode.Tab | undefined => {
    const fitting = claudeTabs().filter((t) => model.tabShowsTitle(t.label, v.title));
    return fitting.length === 1 && model.sessionShownInTab(fitting[0].label, store.all()) === v.id ? fitting[0] : undefined;
  };
  /**
   * Is the session open in Claude Code — in a tab, a terminal or another window? By Claude Code's
   * registry of processes; without it (Claude Code before it), by a tab that may show it and by what
   * the session does.
   */
  const openInClaude = (v: SessionView): boolean => {
    const runs = store.processRuns(v.id);
    if (runs !== undefined) return runs;
    return provider.isOpenInTab(v.title) || v.status === 'running' || v.status === 'waiting';
  };
  const renameThere = (v: SessionView): void =>
    void vscode.window.showInformationMessage(
      provider.isOpenInTab(v.title)
        ? `“${v.title}” is open in Claude Code — rename it in its tab or terminal with /rename.`
        : `“${v.title}” is open in Claude Code in a terminal or another window — rename it there with /rename.`,
    );

  /**
   * Rename… (also F2): as Claude Code's /rename. A session whose Claude tab here can be told for sure:
   * that tab comes to the front and Claude Code renames it through its running process (its own box).
   * One no Claude Code process has open: the custom-title line Claude Code writes, appended to the
   * transcript the tree shows it from (core/rename). Anything else (a terminal, another window, a tab
   * that cannot be told from another one): renamed there with /rename — its process keeps the old
   * name and could write it again.
   */
  reg('sessionTree.renameSession', async (node?: Node) => {
    const v = oneSession(node);
    if (!v) return;
    const tab = tabOf(v);
    if (tab && (await hasCommand(CLAUDE_RENAME_TAB))) {
      await openSession(v.id);
      // that very tab in front, or Claude Code would rename the tab that is
      const deadline = Date.now() + 3000;
      while (activeClaude() !== tab) {
        if (Date.now() >= deadline) {
          void vscode.window.showInformationMessage(`Session Tree: could not bring the tab of “${v.title}” to the front — rename it in its tab with /rename.`);
          return;
        }
        await sleep(100);
      }
      try {
        await vscode.commands.executeCommand(CLAUDE_RENAME_TAB);
      } catch (e) {
        log.warn(`rename in its tab: ${redact(String(e))}`);
        void vscode.window.showWarningMessage(`Session Tree: Claude Code could not rename “${v.title}” — rename it in its tab with /rename.`);
      }
      return;
    }
    if (openInClaude(v)) {
      renameThere(v);
      return;
    }
    const at = store.transcriptOf(v.id);
    if (!at) {
      void vscode.window.showWarningMessage(`Session Tree: the conversation of “${v.title}” was not found, so it cannot be renamed.`);
      return;
    }
    // the whole name (the tree cuts it shorter), as Claude Code keeps it
    const current = fullTitle(at.file) ?? v.title;
    const name = await vscode.window.showInputBox({
      prompt: 'Rename session',
      value: current,
      validateInput: (x) => (cleanSessionName(x) ? undefined : 'Enter a session name'),
    });
    if (name === undefined) return;
    const title = cleanSessionName(name);
    if (!title || title === current) return;
    // it may have been opened while the box was open
    const now = store.get(v.id) ?? v;
    if (openInClaude(now) || tabOf(now)) {
      renameThere(now);
      return;
    }
    let result: ReturnType<typeof appendCustomTitle>;
    try {
      result = appendCustomTitle(at.file, v.id, title);
    } catch (e) {
      log.warn(`rename: could not write to the transcript: ${redact(String(e))}`);
      result = 'missing';
    }
    if (result === 'missing') void vscode.window.showWarningMessage(`Session Tree: could not rename “${v.title}” — its conversation could not be written to.`);
    if (result === 'unfinished' || result === 'stub') {
      void vscode.window.showWarningMessage(`Session Tree: could not rename “${v.title}” here — open it and rename it with /rename.`);
    }
    store.refresh();
  });

  /** F2: a folder or a session — the first selected row decides. */
  reg('sessionTree.rename', async (node?: Node) => {
    const n = selection(node)[0];
    if (n?.kind === 'folder') await vscode.commands.executeCommand('sessionTree.renameFolder', n);
    else if (n?.kind === 'session') await vscode.commands.executeCommand('sessionTree.renameSession', n);
  });

  /** Open to the Side: the session in an editor tab next to the one in front (one open already comes to the front where it is). */
  reg('sessionTree.openToSide', async (node?: Node) => {
    const v = oneSession(node);
    if (!v) return;
    if (!(await hasCommand(CLAUDE_NEW_SESSION))) {
      void vscode.window.showErrorMessage('Claude Code for VS Code is not installed or not active.');
      return;
    }
    store.markSeen([v.id]);
    // programmatic: Claude Code opens it in a tab without changing where it opens sessions from now on
    try {
      await vscode.commands.executeCommand(CLAUDE_NEW_SESSION, v.id, undefined, vscode.ViewColumn.Beside, undefined, undefined, { programmatic: 'session-tree' });
    } catch (e) {
      log.warn(`open to the side: ${redact(String(e))}`);
      void vscode.window.showWarningMessage(`Session Tree: Claude Code could not open “${v.title}” to the side.`);
    }
  });

  /**
   * Open in Terminal: claude --resume <id> in a terminal next to the editor. Through Claude Code's own
   * "Open in Terminal" (its launcher, its settings) when its terminal starts where the session ran — a
   * single folder, no terminal.integrated.cwd; else in a terminal of the session's folder. Not for a
   * session a Claude Code process has open: a second one would write the same conversation.
   */
  reg('sessionTree.openInTerminal', async (node?: Node) => {
    const v = oneSession(node);
    if (!v) return;
    // open in Claude Code already — also a tab that may show it (a restored tab starts its process later)
    const inTab = provider.isOpenInTab(v.title);
    if (inTab || openInClaude(v)) {
      const pick = await vscode.window.showInformationMessage(
        `“${v.title}” is already open in Claude Code${inTab ? ' in a tab' : ' in a terminal or another window'} — a second one would write the same conversation.`,
        ...(inTab ? ['Show It'] : []),
      );
      if (pick) await openSession(v.id);
      return;
    }
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showInformationMessage('Session Tree: trust this folder to open a Claude session in a terminal — nothing runs in Restricted Mode.');
      return;
    }
    const at = store.transcriptOf(v.id);
    if (!at) {
      void vscode.window.showWarningMessage(`Session Tree: the conversation of “${v.title}” was not found in this window's folders.`);
      return;
    }
    store.markSeen([v.id]);
    const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');
    const ownCwd = vscode.workspace.getConfiguration('terminal.integrated').get<string>('cwd');
    if (folders.length === 1 && !ownCwd?.trim() && (await hasCommand(CLAUDE_TERMINAL))) {
      try {
        await vscode.commands.executeCommand(CLAUDE_TERMINAL, undefined, ['--resume', v.id]);
      } catch (e) {
        log.warn(`open in terminal: ${redact(String(e))}`);
        void vscode.window.showWarningMessage(`Session Tree: Claude Code could not open “${v.title}” in a terminal.`);
      }
      return;
    }
    // as Claude Code's launcher: a "claude" in the folder itself is not run (cmd.exe looks there first)
    const term = vscode.window.createTerminal({
      name: 'Claude Code',
      cwd: at.folder,
      location: { viewColumn: vscode.ViewColumn.Beside },
      isTransient: true,
      env: { NoDefaultCurrentDirectoryInExePath: '1' },
    });
    term.show();
    term.sendText(`claude --resume ${v.id}`);
  });

  /** Waiting for you first, then finished; pressing again moves on to the next one. */
  let lastJump: string | undefined;
  reg('sessionTree.nextAttention', async () => {
    // the whole tree: with all projects shown, also the sessions of other projects (not hidden ones)
    const id = nextInCycle(attentionOrder(store.counted()), lastJump);
    if (!id) {
      void vscode.window.setStatusBarMessage('$(check) No Claude session is waiting for you', 3000);
      return;
    }
    lastJump = id;
    const node = provider.nodeForSession(id);
    if (node?.kind === 'xsession') {
      if (view.visible) {
        reselect.selected(id, Date.now());
        selectSession(id);
      }
      await openInItsWindow(node.project, id);
      return;
    }
    store.markSeen([id]);
    if (view.visible && node) {
      reselect.selected(id, Date.now());
      selectSession(id);
    }
    await openSession(id);
  });

  reg('sessionTree.newSession', async (node?: Node) => {
    const all = await vscode.commands.getCommands(true);
    if (!all.includes(CLAUDE_NEW_SESSION)) {
      void vscode.window.showErrorMessage('Claude Code for VS Code is not installed or not active.');
      return;
    }
    store.expectNewSessionIn(node?.kind === 'folder' ? node.id : null);
    await vscode.commands.executeCommand(CLAUDE_NEW_SESSION);
  });

  reg('sessionTree.newFolder', async (node?: Node) => {
    const parent = node?.kind === 'folder' ? node.id : null;
    const name = await vscode.window.showInputBox({
      prompt: parent ? `New folder in “${model.folderPath(store.state, parent)}”` : 'New folder',
      placeHolder: 'Folder name',
      validateInput: (v) => (v.trim() ? undefined : 'Enter a name'),
    });
    if (!name) return;
    const id = model.addFolder(store.state, name, parent);
    store.commit();
    try {
      reselect.cancel();
      stopSelecting();
      await view.reveal(provider.folderNode(id), { select: true, expand: true });
    } catch {
      /* not visible yet — fine */
    }
  });

  reg('sessionTree.renameFolder', async (node?: Node) => {
    const n = selection(node)[0];
    if (n?.kind !== 'folder') return;
    const f = store.state.folders[n.id];
    if (!f) return;
    const name = await vscode.window.showInputBox({ prompt: 'Rename folder', value: f.name, validateInput: (v) => (v.trim() ? undefined : 'Enter a name') });
    if (!name) return;
    model.renameFolder(store.state, n.id, name);
    store.commit();
  });

  /** Icon of a palette colour: a filled folder (folder colours) or a dot (labels). */
  const colorIcon = (kind: 'folder' | 'label', c: model.ColorName) => {
    const file = (theme: string) =>
      vscode.Uri.joinPath(ctx.extensionUri, 'media', kind, kind === 'folder' ? `${c}-closed-${theme}.svg` : `${c}-${theme}.svg`);
    return { light: file('light'), dark: file('dark') };
  };

  /**
   * The colour picker of folders, labels and sessions (their icons: filled folders, else dots). Opens
   * on the current colour (or the suggested one). undefined = cancelled, null = no colour.
   */
  const pickColor = (kind: 'folder' | 'label' | 'session', title: string, current?: model.ColorName | null, suggested?: model.ColorName | null) =>
    new Promise<model.ColorName | null | undefined>((resolve) => {
      type Item = vscode.QuickPickItem & { color: model.ColorName | null };
      const items: Item[] = [
        ...model.COLORS.map((c): Item => ({
          label: model.COLOR_NAMES[c],
          description: c === current ? 'current' : c === suggested && current === undefined ? 'suggested' : undefined,
          iconPath: colorIcon(kind === 'folder' ? 'folder' : 'label', c),
          color: c,
        })),
        { label: '', kind: vscode.QuickPickItemKind.Separator, color: null },
        {
          label: kind === 'label' ? 'No colour (normal text)' : 'No colour',
          // a session without a colour of its own shows its label's
          description: current === null ? 'current' : kind === 'session' ? 'the label’s colour, if it has one' : undefined,
          iconPath: new vscode.ThemeIcon(kind === 'folder' ? 'folder' : 'circle-outline'),
          color: null,
        },
      ];
      const qp = vscode.window.createQuickPick<Item>();
      qp.items = items;
      qp.placeholder = title;
      const active = items.find((it) => it.kind !== vscode.QuickPickItemKind.Separator && it.color === (current !== undefined ? current : suggested));
      if (active) qp.activeItems = [active];
      let picked: model.ColorName | null | undefined;
      qp.onDidAccept(() => {
        picked = qp.selectedItems[0]?.color;
        qp.hide();
      });
      qp.onDidHide(() => {
        qp.dispose();
        resolve(picked);
      });
      qp.show();
    });

  reg('sessionTree.setFolderColor', async (node?: Node, nodes?: Node[]) => {
    const folders = selection(node, nodes).flatMap((n) => (n.kind === 'folder' && store.state.folders[n.id] ? [n.id] : []));
    if (!folders.length) return;
    const current = folders.length === 1 ? store.state.folders[folders[0]].color ?? null : undefined;
    const title = folders.length > 1 ? `Colour for ${folders.length} folders` : `Colour for “${store.state.folders[folders[0]].name}”`;
    const color = await pickColor('folder', title, current);
    if (color === undefined) return;
    for (const id of folders) model.setFolderColor(store.state, id, color);
    store.commit();
  });

  /**
   * Colour… of folders and sessions (one menu item on both): a session's name shows in it, over its
   * label's colour; "No colour" gives it back its label's.
   */
  reg('sessionTree.setColor', async (node?: Node, nodes?: Node[]) => {
    const folders = selection(node, nodes).flatMap((n) => (n.kind === 'folder' && store.state.folders[n.id] ? [n.id] : []));
    const sessions = sessionIds(node, nodes);
    const count = folders.length + sessions.length;
    if (!count) return;
    const current = count > 1 ? undefined : folders.length ? store.state.folders[folders[0]].color ?? null : store.state.colors[sessions[0]] ?? null;
    const title =
      count > 1
        ? `Colour for ${!sessions.length ? `${count} folders` : !folders.length ? `${count} sessions` : `${count} folders and sessions`}`
        : `Colour for “${folders.length ? store.state.folders[folders[0]].name : store.get(sessions[0])?.title ?? sessions[0]}”`;
    const color = await pickColor(sessions.length ? 'session' : 'folder', title, current);
    if (color === undefined) return;
    for (const id of folders) model.setFolderColor(store.state, id, color);
    for (const id of sessions) model.setSessionColor(store.state, id, color);
    store.commit();
  });

  reg('sessionTree.deleteFolder', async (node?: Node, nodes?: Node[]) => {
    const folders = selection(node, nodes).flatMap((n) => (n.kind === 'folder' ? [n.id] : []));
    if (!folders.length) return;
    const names = folders.map((id) => `“${store.state.folders[id]?.name}”`).join(', ');
    const ok = await vscode.window.showWarningMessage(
      `Delete ${names}?`,
      { modal: true, detail: 'Sessions and sub-folders inside move one level up. Claude sessions themselves are not deleted.' },
      'Delete',
    );
    if (ok !== 'Delete') return;
    for (const id of folders) model.deleteFolder(store.state, id);
    store.commit();
  });

  reg('sessionTree.moveTo', async (node?: Node, nodes?: Node[]) => {
    // a hidden session keeps its folder until it is unhidden
    const picked = selection(node, nodes).filter((n) => n.kind !== 'older' && n.kind !== 'hidden' && !(n.kind === 'session' && store.get(n.id)?.hidden));
    if (!picked.length) return;
    const singleFolder = picked.length === 1 && picked[0].kind === 'folder' ? picked[0].id : undefined;
    const dest = await pickFolder('Move to…', singleFolder);
    if (dest === undefined) return;
    let rejected = 0;
    for (const n of picked) {
      if (n.kind === 'folder') {
        if (!model.moveFolder(store.state, n.id, dest)) rejected++;
      } else if (n.kind === 'session') {
        model.placeSession(store.state, n.id, dest);
      }
    }
    store.commit();
    if (rejected) void vscode.window.showWarningMessage('A folder cannot be moved into itself.');
  });

  const labelIcon = (l: model.LabelDef) => (l.color ? colorIcon('label', l.color) : new vscode.ThemeIcon('circle-outline'));
  const labelUse = (id: string) => Object.values(store.state.labels).filter((l) => l === id).length;

  /** Name, then colour (the first free one suggested). undefined = cancelled. */
  const createLabel = async (): Promise<model.LabelDef | undefined> => {
    const s = store.state;
    const name = await vscode.window.showInputBox({
      prompt: 'New label',
      placeHolder: 'e.g. Blocked, Waiting for testing',
      validateInput: (v) => (!v.trim() ? 'Enter a name' : model.findLabelByName(s, v) ? 'A label with this name already exists' : undefined),
    });
    if (!name) return undefined;
    const color = await pickColor('label', `Colour for “${name.trim()}”`, undefined, model.suggestLabelColor(s));
    if (color === undefined) return undefined;
    return model.addLabel(s, name, color);
  };

  /** Sets a label (null: none) on the sessions among the rows; a label that is gone sets nothing. */
  const applyLabel = (ids: string[], labelId: string | null): void => {
    const s = store.state;
    if (!ids.length || (labelId !== null && !s.labelDefs.some((l) => l.id === labelId))) return;
    for (const id of ids) model.setLabel(s, id, labelId);
    store.commit();
  };

  /** The label list (the tag icon on a row, and "Other Label…" of its menu with only the labels the menu does not list). */
  const pickLabel = async (ids: string[], onlyOthers: boolean): Promise<void> => {
    if (!ids.length) return;
    const s = store.state;
    const current = ids.length === 1 ? s.labels[ids[0]] : undefined;
    const inMenu = (l: model.LabelDef) => model.labelMenu([l]).shown[l.id] === true;
    type Item = vscode.QuickPickItem & { action: 'set' | 'clear' | 'new' | 'manage'; id?: string };
    const labels = s.labelDefs
      .filter((l) => !onlyOthers || !inMenu(l))
      .map((l): Item => ({ label: l.name, description: l.id === current ? 'current' : undefined, iconPath: labelIcon(l), action: 'set', id: l.id }));
    const items: Item[] = [
      ...labels,
      // (no line above the rest when there is no label to pick: a tree starts without labels)
      ...(labels.length ? [{ label: '', kind: vscode.QuickPickItemKind.Separator, action: 'set' } as Item] : []),
      { label: 'No label', iconPath: new vscode.ThemeIcon('close'), action: 'clear' },
      { label: 'New label…', iconPath: new vscode.ThemeIcon('add'), action: 'new' },
      { label: 'Manage labels…', iconPath: new vscode.ThemeIcon('edit'), action: 'manage' },
    ];
    const placeHolder = !labels.length ? 'No labels yet — New label… makes one' : ids.length > 1 ? `Label for ${ids.length} sessions` : 'Label';
    const pick = await vscode.window.showQuickPick(items, { placeHolder });
    if (!pick) return;
    if (pick.action === 'manage') return void vscode.commands.executeCommand('sessionTree.manageLabels');
    if (pick.action === 'new') return newLabelFor(ids);
    applyLabel(ids, pick.action === 'set' ? pick.id ?? null : null);
  };

  const newLabelFor = async (ids: string[]): Promise<void> => {
    if (!ids.length) return;
    const def = await createLabel();
    if (def) applyLabel(ids, def.id);
  };

  reg('sessionTree.setLabel', (node?: Node, nodes?: Node[]) => pickLabel(sessionIds(node, nodes), false));
  // the row menu's "Label" submenu (package.json): the default labels, then the rest
  for (const d of model.DEFAULT_LABELS) reg(`sessionTree.label.${d.id}`, (node?: Node, nodes?: Node[]) => applyLabel(sessionIds(node, nodes), d.id));
  reg('sessionTree.label.other', (node?: Node, nodes?: Node[]) => pickLabel(sessionIds(node, nodes), true));
  // the menu without any of those one-click items: the whole list under a name that fits it
  reg('sessionTree.label.choose', (node?: Node, nodes?: Node[]) => pickLabel(sessionIds(node, nodes), false));
  reg('sessionTree.label.clear', (node?: Node, nodes?: Node[]) => applyLabel(sessionIds(node, nodes), null));
  reg('sessionTree.label.new', (node?: Node, nodes?: Node[]) => newLabelFor(sessionIds(node, nodes)));

  /** Rename, recolour or delete labels; the list comes back after each change until Esc. */
  reg('sessionTree.manageLabels', async () => {
    for (;;) {
      const s = store.state;
      type Item = vscode.QuickPickItem & { id?: string };
      const items: Item[] = [
        ...s.labelDefs.map((l): Item => {
          const n = labelUse(l.id);
          return { label: l.name, description: n ? `${n} session${n > 1 ? 's' : ''}` : undefined, iconPath: labelIcon(l), id: l.id };
        }),
        ...(s.labelDefs.length ? [{ label: '', kind: vscode.QuickPickItemKind.Separator } as Item] : []),
        { label: 'New label…', iconPath: new vscode.ThemeIcon('add') },
      ];
      const pick = await vscode.window.showQuickPick(items, {
        placeHolder: s.labelDefs.length ? 'Labels — pick one to rename, recolour or delete' : 'No labels yet — New label… makes one',
      });
      if (!pick) return;
      if (!pick.id) {
        if (await createLabel()) store.commit();
        continue;
      }
      const def = s.labelDefs.find((l) => l.id === pick.id);
      if (!def) continue;
      const action = await vscode.window.showQuickPick(
        [
          { label: 'Rename…', iconPath: new vscode.ThemeIcon('edit'), a: 'rename' as const },
          { label: 'Change colour…', iconPath: new vscode.ThemeIcon('symbol-color'), a: 'color' as const },
          { label: 'Delete', iconPath: new vscode.ThemeIcon('trash'), a: 'delete' as const },
        ],
        { placeHolder: `Label “${def.name}”` },
      );
      if (!action) continue;
      if (action.a === 'rename') {
        const name = await vscode.window.showInputBox({
          prompt: `Rename label “${def.name}”`,
          value: def.name,
          validateInput: (v) => {
            const other = model.findLabelByName(s, v);
            return !v.trim() ? 'Enter a name' : other && other.id !== def.id ? 'A label with this name already exists' : undefined;
          },
        });
        if (name && model.renameLabel(s, def.id, name)) store.commit();
      } else if (action.a === 'color') {
        const color = await pickColor('label', `Colour for “${def.name}”`, def.color);
        if (color !== undefined) {
          model.setLabelColor(s, def.id, color);
          store.commit();
        }
      } else {
        const n = labelUse(def.id);
        if (n) {
          const ok = await vscode.window.showWarningMessage(
            `Delete label “${def.name}”?`,
            { modal: true, detail: `It is removed from ${n} session${n > 1 ? 's' : ''}. The sessions stay.` },
            'Delete',
          );
          if (ok !== 'Delete') continue;
        }
        model.deleteLabel(s, def.id);
        store.commit();
      }
    }
  });

  // Each one on every selected session it fits (the store checks again): VS Code shows the menu of the
  // row clicked by its state, and passes every selected row along.
  reg('sessionTree.markUnread', (node?: Node, nodes?: Node[]) => store.markUnread(sessionIds(node, nodes)));
  reg('sessionTree.markRead', (node?: Node, nodes?: Node[]) => store.markRead(sessionIds(node, nodes)));
  reg('sessionTree.hideSession', (node?: Node, nodes?: Node[]) => store.hide(sessionIds(node, nodes)));
  reg('sessionTree.unhideSession', (node?: Node, nodes?: Node[]) => store.unhide(hiddenIds(node, nodes)));

  // Sessions placed by hand keep their place at the top of their folder (TreeState.pins).
  reg('sessionTree.unpin', (node?: Node, nodes?: Node[]) => {
    if (model.unpin(store.state, sessionIds(node, nodes))) store.commit();
  });
  reg('sessionTree.unpinAll', (node?: Node, nodes?: Node[]) => {
    let n = 0;
    for (const f of selection(node, nodes)) if (f.kind === 'folder') n += model.unpinFolder(store.state, f.id);
    if (n) store.commit();
  });
  /**
   * Alt+↑ / Alt+↓: the selected sessions one place up or down in their folder — placed by hand, as
   * by dragging (the sessions of another folder in the selection stay where they are).
   */
  const moveBy = (step: -1 | 1) => (node?: Node, nodes?: Node[]) => {
    const ids = sessionIds(node, nodes);
    const first = ids.length ? store.get(ids[0]) : undefined;
    if (!first) return;
    const folderId = first.folderId ?? null;
    const order = provider.sessionOrder(folderId);
    const moving = ids.filter((id) => order.includes(id) && (store.get(id)?.folderId ?? null) === folderId);
    if (model.moveBy(store.state, order, moving, step)) store.commit();
  };
  reg('sessionTree.moveUp', moveBy(-1));
  reg('sessionTree.moveDown', moveBy(1));

  reg('sessionTree.copyId', async (node?: Node, nodes?: Node[]) => {
    // also of another project's sessions (reading them changes nothing)
    const ids = selection(node, nodes).flatMap((n) => (n.kind === 'session' || n.kind === 'xsession' ? [n.id] : []));
    if (!ids.length) return;
    await vscode.env.clipboard.writeText(ids.join('\n'));
    // the menu cannot show the id (its items have fixed titles): the message names it
    void vscode.window.setStatusBarMessage(`Copied ${ids.length > 1 ? `${ids.length} session IDs` : `session ID ${ids[0].slice(0, 8)}…`}`, 4000);
  });

  // "Check Setup": a report in a read-only editor tab, safe to paste into an issue.
  const reportUri = vscode.Uri.from({ scheme: 'session-tree', path: '/Session Tree — Check Setup.md' });
  let reportText = '';
  const reportChanged = new vscode.EventEmitter<vscode.Uri>();
  ctx.subscriptions.push(
    reportChanged,
    vscode.workspace.registerTextDocumentContentProvider('session-tree', { onDidChange: reportChanged.event, provideTextDocumentContent: () => reportText }),
  );
  reg('sessionTree.checkSetup', async (): Promise<SetupReport> => {
    hooksOn = checkHooks();
    updateChrome();
    const report = await checkSetup(ctx, store, provider);
    reportText = report.text;
    reportChanged.fire(reportUri);
    log.info(`Check Setup: ${report.problems} problem(s), ${report.warnings} warning(s)`);
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(reportUri), { preview: true });
    const msg = report.problems
      ? `Session Tree: ${report.problems} problem(s)${report.warnings ? `, ${report.warnings} warning(s)` : ''} — see the report.`
      : report.warnings
        ? `Session Tree works, with ${report.warnings} warning(s) — see the report.`
        : 'Session Tree: everything looks fine.';
    const show = report.problems ? vscode.window.showErrorMessage : report.warnings ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    void show(msg, 'Copy Report').then((pick) => {
      if (pick) void vscode.env.clipboard.writeText(report.text);
    });
    return report;
  });

  // The "…" menu shows one of the two, by the setting (VS Code 1.90 has no check marks for
  // extension commands).
  reg('sessionTree.showSecondLine', () => setFlag('showSecondLine', true));
  reg('sessionTree.hideSecondLine', () => setFlag('showSecondLine', false));
  reg('sessionTree.showSubagentSecondLine', () => setFlag('showSubagentSecondLine', true));
  reg('sessionTree.hideSubagentSecondLine', () => setFlag('showSubagentSecondLine', false));
  reg('sessionTree.showSubagents', () => setFlag('showSubagents', true));
  reg('sessionTree.hideSubagents', () => setFlag('showSubagents', false));
  reg('sessionTree.showAllProjects', () => setFlag('showAllProjects', true));
  reg('sessionTree.hideAllProjects', () => setFlag('showAllProjects', false));

  reg('sessionTree.openSettings', () =>
    vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${ctx.extension.id}`),
  );

  reg('sessionTree.refresh', () => {
    hub.updateOwn();
    store.computeProjectDirs();
    hooksOn = checkHooks();
    store.refresh();
    store.publish();
    hub.claimNow();
  });

  reg('sessionTree.installHooks', async () => {
    if (process.platform === 'win32' && !gitBashHere().path) {
      offerGitForWindows(true);
      return;
    }
    const ok = await vscode.window.showInformationMessage(
      'Install Claude Code hooks for live session status?',
      {
        modal: true,
        detail:
          `Adds ${hooks.HOOK_SPECS.length} small hooks to ${settingsFile()} (a backup is saved next to it; your existing hooks stay as they are). ` +
          'Each hook only writes the latest event of a session — and of each of its sub-agents, kept for a day — to ~/.claude/session-tree/state, readable only by you. Nothing leaves your computer.\n\n' +
          'Sessions that are already running may need to be reopened to pick them up.',
      },
      'Install',
    );
    if (ok !== 'Install') return;
    try {
      const file = settingsFile();
      const settings = hooks.readSettings(file);
      const added = hooks.addOurHooks(settings);
      if (added) hooks.writeSettings(file, settings);
      hooksOn = checkHooks();
      updateChrome();
      log.info(added ? `Installed ${added} hooks in ${redact(file)}` : 'Hooks were already installed');
      void vscode.window.showInformationMessage(added ? `Installed ${added} hooks. Live status starts with the next prompt.` : 'Hooks were already installed.');
    } catch (err) {
      log.error(`Installing hooks failed: ${errorText(err)}`);
      void vscode.window.showErrorMessage(`Could not update settings.json — nothing was changed. ${errorText(err)}`);
    }
  });

  reg('sessionTree.uninstallHooks', async () => {
    const ok = await vscode.window.showWarningMessage(
      'Remove the Session Tree hooks from Claude Code settings?',
      { modal: true, detail: 'Only hooks added by this extension are removed. Folders and labels stay.' },
      'Remove',
    );
    if (ok !== 'Remove') return;
    try {
      const file = settingsFile();
      const settings = hooks.readSettings(file);
      const removed = hooks.removeOurHooks(settings);
      if (removed) hooks.writeSettings(file, settings);
      hooksOn = checkHooks();
      updateChrome();
      log.info(removed ? `Removed ${removed} hooks` : 'No Session Tree hooks to remove');
      void vscode.window.showInformationMessage(removed ? `Removed ${removed} hooks.` : 'No Session Tree hooks found.');
    } catch (err) {
      log.error(`Removing hooks failed: ${errorText(err)}`);
      void vscode.window.showErrorMessage(`Could not update settings.json — nothing was changed. ${errorText(err)}`);
    }
  });

  // Hooks from an older version of this extension: update only our own entries (backup next to settings.json).
  // Also on Windows without Git Bash: older entries lack onFailure "continue" (see hooks.hookEntry).
  {
    const file = settingsFile();
    try {
      const up = hooks.upgradeOnStart(file);
      if (up?.doneElsewhere) {
        log.info(`Hooks were updated by another window meanwhile (v${up.from} → v${hooks.HOOK_VERSION}); this one's write failed: ${up.error}`);
        hooksOn = checkHooks();
      } else if (up?.error !== undefined) {
        // e.g. a read-only settings.json: tried again on the next start, Check Setup says why
        log.warn(`Could not update the hooks in ${redact(file)} — nothing was changed: ${up.error}`);
      } else if (up) {
        log.info(`Updated ${up.changed} hook(s) from an older version (v${up.from} → v${hooks.HOOK_VERSION})`);
        hooksOn = checkHooks();
        const news =
          up.from < 2
            ? ' They now also keep the latest event of each sub-agent for a day, readable only by you.'
            : up.from < 3
              ? ' They are lighter now (each event starts two small programs instead of about nine) and no longer take a compaction in the background as work.'
              : '';
        void vscode.window.showInformationMessage(
          `Session Tree: updated its ${up.changed} Claude Code hook${up.changed === 1 ? '' : 's'} to the new version (backup saved next to settings.json).${news}`,
        );
      }
    } catch (err) {
      log.warn(`Claude Code settings not readable, left alone: ${errorText(err)}`); // unreadable settings: never touch them
    }
  }

  // A window opened to show a session of its project: the request is waiting for it. Taken before
  // the first listing, which takes a while with many projects (the window that asked is waiting).
  hub.claimNow();
  store.start();
  updateChrome();
  log.info(
    `Started ${ctx.extension.packageJSON.version}: ${store.transcriptDirs.length} folder(s), ${store.all().length} session(s), live status ${hooksOn ? 'on' : 'off (hooks not installed)'}`,
  );
  if (store.carriedFrom) log.info(`Folders and labels carried over from ${store.carriedFrom}`);
  offerToUninstallEarlierCopies(ctx, log, !!store.carriedFrom);

  // A settings.json that links to a missing file or cannot be written cannot get the hooks: Check Setup says so instead.
  if (!hooksOn && !ctx.globalState.get(PROMPT_DISMISSED_KEY) && !hooks.danglingLink(settingsFile()) && !hooks.notWritable(settingsFile())) {
    if (process.platform === 'win32' && !gitBashHere().path) {
      offerGitForWindows(false, ctx);
    } else {
      void vscode.window
        .showInformationMessage('Session Tree: install Claude Code hooks to see which sessions are working, waiting for you or done?', 'Install…', 'Not now', "Don't ask again")
        .then((pick) => {
          if (pick === 'Install…') void vscode.commands.executeCommand('sessionTree.installHooks');
          if (pick === "Don't ask again") void ctx.globalState.update(PROMPT_DISMISSED_KEY, true);
        });
    }
  }
  return {
    store,
    provider,
    decorations,
    view,
    viewState,
    hub,
    setOpener: (fn) => {
      openSession = fn ?? openClaudeSession;
    },
    setWindowOpener: (fn) => {
      openWindow = fn;
    },
    setLinkOpener: (fn) => {
      openLink = fn ?? ((uri) => vscode.env.openExternal(uri));
    },
  };
}

/**
 * Live status on Windows needs Git for Windows: Claude Code runs hooks in its Git Bash. `asked`:
 * the user chose Install (a warning); otherwise the first-start offer (with "Don't ask again").
 */
function offerGitForWindows(asked: boolean, ctx?: vscode.ExtensionContext): void {
  const text =
    'Session Tree: live status (working, waiting for you, done) needs Git for Windows — Claude Code runs hooks in its Git Bash, and it is not installed here. ' +
    'Install it, restart VS Code, then install the hooks. Folders and labels work without it.';
  const picks = asked ? ['Get Git for Windows'] : ['Get Git for Windows', 'Not now', "Don't ask again"];
  void (asked ? vscode.window.showWarningMessage : vscode.window.showInformationMessage)(text, ...picks).then((pick) => {
    if (pick === 'Get Git for Windows') void vscode.env.openExternal(vscode.Uri.parse(GIT_FOR_WINDOWS_URL));
    if (pick === "Don't ask again" && ctx) void ctx.globalState.update(PROMPT_DISMISSED_KEY, true);
  });
}

/**
 * The extension installed from a .vsix under its earlier id, next to this one: two trees and two
 * sets of commands. Offered once per window start while it is there.
 */
function offerToUninstallEarlierCopies(ctx: vscode.ExtensionContext, log: vscode.LogOutputChannel, carried: boolean): void {
  const own = ctx.extension.id.toLowerCase();
  const earlier = PREVIOUS_IDS.filter((id) => id !== own && vscode.extensions.getExtension(id));
  if (!earlier.length) return;
  log.info(`Also installed under an earlier id: ${earlier.join(', ')}`);
  void vscode.window
    .showWarningMessage(
      `Session Tree is also installed from a .vsix under its earlier name, so its tree shows twice. Uninstall that copy?${carried ? ' Its folders and labels for this window are already here.' : ''}`,
      'Uninstall',
      'Not now',
    )
    .then(async (pick) => {
      if (pick !== 'Uninstall') return;
      try {
        for (const id of earlier) await vscode.commands.executeCommand('workbench.extensions.uninstallExtension', id);
      } catch (err) {
        log.warn(`Uninstalling ${earlier.join(', ')} failed: ${errorText(err)}`);
        void vscode.window.showWarningMessage(`Could not uninstall ${earlier.join(', ')}: remove it in the Extensions view.`);
        return;
      }
      const reload = await vscode.window.showInformationMessage('Session Tree: the earlier copy is uninstalled. Reload the window to finish.', 'Reload Window');
      if (reload) void vscode.commands.executeCommand('workbench.action.reloadWindow');
    });
}

export function deactivate(): void {
  /* disposables handle cleanup */
}

/** Status bar tooltip: which sessions need you, most urgent first. */
function statusTooltip(store: SessionStore, c: { running: number; waiting: number; done: number }): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.appendMarkdown(`Claude sessions: ${c.running} working, ${c.waiting} waiting for you, ${c.done} finished\n\n`);
  const order = attentionOrder(store.counted());
  for (const id of order.slice(0, 8)) {
    const v = store.lookup(id);
    const project = store.get(id) ? undefined : store.projectOf(id);
    if (v) md.appendMarkdown(`${v.status === 'waiting' ? '$(bell-dot)' : '$(pass-filled)'} ${escapeMd(v.title)}${project ? ` — ${escapeMd(project.name)}` : ''}  \n`);
  }
  if (order.length > 8) md.appendMarkdown(`… and ${order.length - 8} more  \n`);
  if (order.length) md.appendMarkdown('\nClick to open the next one.');
  return md;
}

/**
 * Turns an on/off setting of the view (sessionTree.<key>) on or off where it takes effect: in the
 * workspace's settings when it is set there (they win over yours), otherwise in your user settings
 * — there as no entry at all when it goes back to its default.
 */
export async function setFlag(key: string, on: boolean): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('sessionTree');
  const i = cfg.inspect<boolean>(key);
  if (i?.workspaceValue !== undefined) await cfg.update(key, on, vscode.ConfigurationTarget.Workspace);
  else await cfg.update(key, on === i?.defaultValue ? undefined : on, vscode.ConfigurationTarget.Global);
}

function checkHooks(): boolean {
  try {
    return hooks.hasOurHooks(hooks.readSettings(settingsFile()));
  } catch {
    return false;
  }
}

/**
 * Opens (or focuses, when already open) a Claude Code session tab in this window. A session another
 * window asked for (`requested`) opens only through Claude Code's command (openRequestedSession).
 */
async function openClaudeSession(id: string, requested = false): Promise<void> {
  if (requested) return openRequestedSession(id);
  try {
    // Claude Code contributes the command: VS Code starts it for the call when it has not started yet
    await vscode.commands.executeCommand(CLAUDE_OPEN_SESSION, id);
    return;
  } catch {
    /* not installed, not enabled here, or it failed: the public link below */
  }
  let uri = vscode.Uri.parse(`${vscode.env.uriScheme}://anthropic.claude-code/open?session=${encodeURIComponent(id)}`);
  try {
    // tied to this window (VS Code adds its id to the link): a plain one goes to the window in front
    uri = await vscode.env.asExternalUri(uri);
  } catch {
    /* the plain link */
  }
  const ok = await openLink(uri);
  if (!ok) void vscode.window.showErrorMessage('Could not open the session — is Claude Code for VS Code installed?');
}

/**
 * A session another window asked this one to open: only through Claude Code's command, waited for.
 * This window may have just been opened for it, and Claude Code registers its command only once it
 * has started; its public link instead would go to the window in front — maybe the one that asked
 * (Claude would work in the wrong folder) — and VS Code asks before it opens such a link. Without
 * Claude Code here (Restricted Mode, not installed), a message says why.
 */
async function openRequestedSession(id: string): Promise<void> {
  if (!vscode.workspace.isTrusted) {
    untrustedRequest = { id, at: Date.now() };
    const pick = await vscode.window.showWarningMessage(
      'Session Tree: trust this folder to open the Claude session another window asked for — Claude Code does not run in Restricted Mode.',
      'Manage Workspace Trust',
    );
    if (pick) void vscode.commands.executeCommand('workbench.trust.manage');
    return;
  }
  const claude = vscode.extensions.getExtension(CLAUDE_EXTENSION);
  if (claude && !claude.isActive) await within(Promise.resolve(claude.activate()).then(undefined, () => undefined), CLAUDE_START_MS);
  const deadline = Date.now() + (claude ? CLAUDE_START_MS : CLAUDE_MISSING_MS);
  while (!(await vscode.commands.getCommands(true)).includes(CLAUDE_OPEN_SESSION)) {
    if (Date.now() >= deadline) {
      void vscode.window.showWarningMessage(
        claude
          ? 'Session Tree: Claude Code did not start in this window, so the session another window asked for could not open. Open it from the Claude Code panel.'
          : 'Session Tree: Claude Code for VS Code is not installed or not enabled in this window, so the session another window asked for could not open.',
      );
      return;
    }
    await sleep(250);
  }
  try {
    await vscode.commands.executeCommand(CLAUDE_OPEN_SESSION, id);
  } catch {
    void vscode.window.showWarningMessage('Session Tree: Claude Code could not open the session another window asked for. Open it from the Claude Code panel.');
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Waits for a promise, but not longer than `ms`. */
const within = (p: Promise<unknown>, ms: number): Promise<unknown> => Promise.race([p, sleep(ms)]);

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
