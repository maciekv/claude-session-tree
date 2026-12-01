import * as vscode from 'vscode';
import { attentionOrder, nextInCycle } from './core/attention';
import { redact } from './core/diagnostics';
import * as hooks from './core/hooks';
import * as model from './core/model';
import { settingsFile } from './core/paths';
import { checkSetup, SetupReport } from './diagnostics';
import { SessionStore } from './store';
import { escapeMd, Node, SessionDecorations, SessionTreeProvider } from './tree';

const CLAUDE_OPEN_SESSION = 'claude-vscode.primaryEditor.open';
const CLAUDE_NEW_SESSION = 'claude-vscode.editor.open';
const PROMPT_DISMISSED_KEY = 'sessionTree.hooksPromptDismissed';

/** Opens a session tab; tests swap it so nothing leaves the test instance. */
let openSession: (id: string) => Promise<void> = openClaudeSession;

export interface Api {
  store: SessionStore;
  provider: SessionTreeProvider;
  decorations: SessionDecorations;
  view: vscode.TreeView<Node>;
  /** For tests only. */
  setOpener(fn: (id: string) => Promise<void>): void;
}

export function activate(ctx: vscode.ExtensionContext): Api {
  const log = vscode.window.createOutputChannel('Session Tree for Claude Code', { log: true });
  ctx.subscriptions.push(log);
  const store = new SessionStore(ctx, log);
  const provider = new SessionTreeProvider(store, ctx.extensionUri);
  const view = vscode.window.createTreeView<Node>('sessionTree.view', {
    treeDataProvider: provider,
    dragAndDropController: provider,
    canSelectMany: true,
    showCollapseAll: true,
  });
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.name = 'Session Tree for Claude Code';

  const decorations = new SessionDecorations(store);
  ctx.subscriptions.push(
    store,
    view,
    status,
    decorations,
    vscode.window.registerFileDecorationProvider(decorations),
    // remembered per folder: a collapsed folder shows what is going on inside
    view.onDidCollapseElement((e) => provider.setCollapsed(e.element, true)),
    view.onDidExpandElement((e) => provider.setCollapsed(e.element, false)),
  );

  let hooksOn = checkHooks();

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

  /** The Claude tab you are looking at counts as "seen". */
  const markActiveTabSeen = (): void => {
    if (!vscode.window.state.focused) return;
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (tab && tab.input instanceof vscode.TabInputWebview && tab.input.viewType.includes('claudeVSCodePanel')) {
      store.markSeenByTabLabel(tab.label);
    }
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
      store.computeProjectDirs();
      store.refresh();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('sessionTree')) store.refresh();
      if (e.affectsConfiguration('sessionTree.idleIcon') || e.affectsConfiguration('workbench.reduceMotion')) provider.refreshAll();
    }),
  );

  const selection = (node?: Node, nodes?: Node[]): Node[] => {
    if (nodes && nodes.length) return nodes;
    if (node) return [node];
    return [...view.selection];
  };
  const sessionIds = (node?: Node, nodes?: Node[]): string[] =>
    selection(node, nodes).flatMap((n) => (n.kind === 'session' ? [n.id] : []));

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
    const id = node?.kind === 'session' ? node.id : sessionIds()[0];
    if (!id) return;
    store.markSeen([id]);
    await openSession(id);
  });

  /** Waiting for you first, then finished; pressing again moves on to the next one. */
  let lastJump: string | undefined;
  reg('sessionTree.nextAttention', async () => {
    const id = nextInCycle(attentionOrder(store.all()), lastJump);
    if (!id) {
      void vscode.window.setStatusBarMessage('$(check) No Claude session is waiting for you', 3000);
      return;
    }
    lastJump = id;
    store.markSeen([id]);
    if (view.visible) view.reveal(provider.sessionNode(id), { select: true, focus: false }).then(undefined, () => undefined);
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

  reg('sessionTree.setFolderColor', async (node?: Node, nodes?: Node[]) => {
    const folders = selection(node, nodes).flatMap((n) => (n.kind === 'folder' && store.state.folders[n.id] ? [n.id] : []));
    if (!folders.length) return;
    const current = folders.length === 1 ? store.state.folders[folders[0]].color : undefined;
    type Item = vscode.QuickPickItem & { color: model.FolderColor | null };
    const icon = (c: string) => ({
      light: vscode.Uri.joinPath(ctx.extensionUri, 'media', 'folder', `${c}-closed-light.svg`),
      dark: vscode.Uri.joinPath(ctx.extensionUri, 'media', 'folder', `${c}-closed-dark.svg`),
    });
    const items: Item[] = [
      ...model.FOLDER_COLORS.map((c): Item => ({
        label: model.FOLDER_COLOR_NAMES[c],
        description: c === current ? 'current' : undefined,
        iconPath: icon(c),
        color: c,
      })),
      { label: '', kind: vscode.QuickPickItemKind.Separator, color: null },
      { label: 'No colour', description: current ? undefined : 'current', iconPath: new vscode.ThemeIcon('folder'), color: null },
    ];
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: folders.length > 1 ? `Colour for ${folders.length} folders` : `Colour for “${store.state.folders[folders[0]].name}”`,
    });
    if (!pick) return;
    for (const id of folders) model.setFolderColor(store.state, id, pick.color);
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
    const picked = selection(node, nodes).filter((n) => n.kind !== 'older');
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

  reg('sessionTree.setLabel', async (node?: Node, nodes?: Node[]) => {
    const ids = sessionIds(node, nodes);
    if (!ids.length) return;
    const s = store.state;
    const current = ids.length === 1 ? s.labels[ids[0]] : undefined;
    type Item = vscode.QuickPickItem & { action: 'set' | 'clear' | 'new'; id?: string };
    const items: Item[] = [
      ...s.labelDefs.map((l): Item => ({ label: `${l.id === current ? '$(check)' : '$(tag)'} ${l.name}`, action: 'set', id: l.id })),
      { label: '', kind: vscode.QuickPickItemKind.Separator, action: 'set' },
      { label: '$(close) No label', action: 'clear' },
      { label: '$(add) New label…', action: 'new' },
    ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder: ids.length > 1 ? `Label for ${ids.length} sessions` : 'Label' });
    if (!pick) return;
    let labelId: string | null = null;
    if (pick.action === 'set') labelId = pick.id ?? null;
    if (pick.action === 'new') {
      const name = await vscode.window.showInputBox({ prompt: 'New label', placeHolder: 'e.g. Blocked', validateInput: (v) => (v.trim() ? undefined : 'Enter a name') });
      if (!name) return;
      labelId = model.addLabel(s, name).id;
    }
    for (const id of ids) model.setLabel(s, id, labelId);
    store.commit();
  });

  reg('sessionTree.copyId', async (node?: Node, nodes?: Node[]) => {
    const ids = sessionIds(node, nodes);
    if (!ids.length) return;
    await vscode.env.clipboard.writeText(ids.join('\n'));
    void vscode.window.setStatusBarMessage(`Copied ${ids.length > 1 ? `${ids.length} session IDs` : 'session ID'}`, 2500);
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

  reg('sessionTree.openSettings', () =>
    vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${ctx.extension.id}`),
  );

  reg('sessionTree.refresh', () => {
    store.computeProjectDirs();
    hooksOn = checkHooks();
    store.refresh();
  });

  reg('sessionTree.installHooks', async () => {
    if (process.platform === 'win32') {
      void vscode.window.showWarningMessage('Live status needs a POSIX shell (macOS / Linux / WSL). Windows support is planned.');
      return;
    }
    const ok = await vscode.window.showInformationMessage(
      'Install Claude Code hooks for live session status?',
      {
        modal: true,
        detail:
          `Adds ${hooks.HOOK_SPECS.length} small hooks to ${settingsFile()} (a backup is saved next to it; your existing hooks stay as they are). ` +
          'Each hook only writes the latest event of a session to ~/.claude/session-tree/state. Nothing leaves your computer.\n\n' +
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
  try {
    const file = settingsFile();
    const settings = hooks.readSettings(file);
    if (process.platform !== 'win32' && hooks.ourHooksOutdated(settings)) {
      const changed = hooks.upgradeOurHooks(settings);
      if (changed) {
        hooks.writeSettings(file, settings);
        log.info(`Updated ${changed} hook(s) from an older version`);
        hooksOn = checkHooks();
        void vscode.window.showInformationMessage(
          `Session Tree: updated its ${changed} Claude Code hook${changed === 1 ? '' : 's'} to the new version (backup saved next to settings.json).`,
        );
      }
    }
  } catch (err) {
    log.warn(`Claude Code settings not readable, left alone: ${errorText(err)}`); // unreadable settings: never touch them
  }

  store.start();
  updateChrome();
  log.info(
    `Started ${ctx.extension.packageJSON.version}: ${store.transcriptDirs.length} folder(s), ${store.all().length} session(s), live status ${hooksOn ? 'on' : 'off (hooks not installed)'}`,
  );

  if (!hooksOn && process.platform !== 'win32' && !ctx.globalState.get(PROMPT_DISMISSED_KEY)) {
    void vscode.window
      .showInformationMessage('Session Tree: install Claude Code hooks to see which sessions are working, waiting for you or done?', 'Install…', 'Not now', "Don't ask again")
      .then((pick) => {
        if (pick === 'Install…') void vscode.commands.executeCommand('sessionTree.installHooks');
        if (pick === "Don't ask again") void ctx.globalState.update(PROMPT_DISMISSED_KEY, true);
      });
  }
  return {
    store,
    provider,
    decorations,
    view,
    setOpener: (fn) => {
      openSession = fn;
    },
  };
}

export function deactivate(): void {
  /* disposables handle cleanup */
}

/** Status bar tooltip: which sessions need you, most urgent first. */
function statusTooltip(store: SessionStore, c: { running: number; waiting: number; done: number }): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.appendMarkdown(`Claude sessions: ${c.running} working, ${c.waiting} waiting for you, ${c.done} finished\n\n`);
  const order = attentionOrder(store.all());
  for (const id of order.slice(0, 8)) {
    const v = store.get(id);
    if (v) md.appendMarkdown(`${v.status === 'waiting' ? '$(bell-dot)' : '$(pass-filled)'} ${escapeMd(v.title)}  \n`);
  }
  if (order.length > 8) md.appendMarkdown(`… and ${order.length - 8} more  \n`);
  if (order.length) md.appendMarkdown('\nClick to open the next one.');
  return md;
}

function checkHooks(): boolean {
  try {
    return hooks.hasOurHooks(hooks.readSettings(settingsFile()));
  } catch {
    return false;
  }
}

/** Opens (or focuses, when already open) a Claude Code session tab. */
async function openClaudeSession(id: string): Promise<void> {
  const all = await vscode.commands.getCommands(true);
  if (all.includes(CLAUDE_OPEN_SESSION)) {
    try {
      await vscode.commands.executeCommand(CLAUDE_OPEN_SESSION, id);
      return;
    } catch {
      /* fall back to the public link below */
    }
  }
  const uri = vscode.Uri.parse(`${vscode.env.uriScheme}://anthropic.claude-code/open?session=${encodeURIComponent(id)}`);
  const ok = await vscode.env.openExternal(uri);
  if (!ok) void vscode.window.showErrorMessage('Could not open the session — is Claude Code for VS Code installed?');
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
