/**
 * Runs inside a real VS Code extension host (see scripts/integration.js).
 * Fake transcripts and hook state files are prepared by the harness in CLAUDE_CONFIG_DIR.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import * as model from '../core/model';
import type { Api } from '../extension';
import { agentUri, BLINK_COLORS, folderUri, sessionUri, type Node, type SessionTreeProvider } from '../tree';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(fn: () => T | undefined | false, what: string, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(100);
  }
}

function walk(p: SessionTreeProvider, node?: Node, out: { node: Node; item: vscode.TreeItem }[] = []) {
  for (const n of p.getChildren(node)) {
    out.push({ node: n, item: p.getTreeItem(n) });
    walk(p, n, out);
  }
  return out;
}

const iconId = (item: vscode.TreeItem) => (item.iconPath instanceof vscode.ThemeIcon ? item.iconPath.id : undefined);
/** File name of an SVG icon (dark variant), e.g. "waiting-dark.svg". */
const iconFile = (item: vscode.TreeItem) => {
  const p = item.iconPath as { dark?: vscode.Uri } | undefined;
  return p && p.dark instanceof vscode.Uri ? path.basename(p.dark.path) : undefined;
};

export async function run(): Promise<void> {
  const log: string[] = [];
  const step = (s: string) => log.push(`ok  ${s}`);
  const resultFile = process.env.ST_RESULT!;
  try {
    const ext = vscode.extensions.getExtension('local-dev.session-tree-for-claude-code');
    assert.ok(ext, 'extension found');
    const api = (await ext.activate()) as Api;
    const { store, provider, decorations } = api;
    step('activated');

    const cmds = await vscode.commands.getCommands(true);
    for (const c of ['sessionTree.open', 'sessionTree.newFolder', 'sessionTree.setLabel', 'sessionTree.manageLabels', 'sessionTree.moveTo', 'sessionTree.installHooks', 'sessionTree.refresh', 'sessionTree.nextAttention']) {
      assert.ok(cmds.includes(c), `command ${c}`);
    }
    step('commands registered');

    await until(() => store.all().length >= 6, 'sessions');
    const byTitle = (t: string) => store.all().find((s) => s.title === t);
    assert.equal(byTitle('Session A')?.status, 'running');
    assert.equal(byTitle('Session B')?.status, 'waiting');
    assert.equal(byTitle('Session C')?.status, 'done');
    assert.equal(byTitle('Session I')?.status, 'idle', 'interrupted');
    assert.equal(byTitle('Session S')?.status, 'stale');
    assert.equal(byTitle('Brand new')?.status, 'idle', 'event-only session');
    assert.equal(byTitle('Session D')?.status, 'idle');
    step(`statuses (${store.all().length} sessions)`);

    // sub-agents hang under their session: the working one types (one bubble), the finished one is dimmed
    {
      const sa = byTitle('Session A')!;
      assert.deepEqual(sa.agents.map((x) => [x.id, x.status]), [['ag1', 'running'], ['ag2', 'done']]);
      assert.equal(provider.getTreeItem(provider.sessionNode(sa.id)).collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
      const kids = provider.getChildren(provider.sessionNode(sa.id));
      assert.deepEqual(kids.map((k) => (k.kind === 'agent' ? k.id : '?')), ['ag1', 'ag2']);
      const working = provider.getTreeItem(kids[0]);
      assert.equal(working.label, 'Find the callers');
      assert.equal(working.description, 'Explore · Bash: Run the tests');
      assert.match(iconFile(working) ?? '', /^r\d-dark\.svg$/, 'one bubble with "typing" dots — never the two-bubble session icon');
      assert.match((working.iconPath as { dark: vscode.Uri }).dark.path, /\/media\/agent\/r[0-3]-dark\.svg$/);
      assert.equal(iconId(provider.getTreeItem(kids[1])), 'check');
      assert.equal(provider.getParent(kids[0]), provider.sessionNode(sa.id));
      assert.ok(decorations.provideFileDecoration(agentUri(sa.id, 'ag1'))?.badge, 'working time badge');
      assert.equal((decorations.provideFileDecoration(agentUri(sa.id, 'ag2'))?.color as { id?: string } | undefined)?.id, 'disabledForeground');
      assert.equal(provider.getTreeItem(provider.sessionNode(byTitle('Session B')!.id)).collapsibleState, vscode.TreeItemCollapsibleState.None);
      // SubagentStop → finished, the session itself unchanged
      const f = path.join(process.env.CLAUDE_CONFIG_DIR!, 'session-tree', 'state', `${sa.id}.agents`, 'ag1.json');
      fs.writeFileSync(f, JSON.stringify({ session_id: sa.id, agent_id: 'ag1', hook_event_name: 'SubagentStop' }));
      await until(() => store.get(sa.id)?.agents.find((x) => x.id === 'ag1')?.status === 'done', 'SubagentStop of the agent', 5000);
      assert.equal(store.get(sa.id)?.status, 'running');
      step('sub-agents under the session');
    }

    let tree = walk(provider);
    const rootKinds = provider.getChildren().map((n) => n.kind);
    assert.equal(rootKinds[0], 'setup', '"Turn on live status" row first while hooks are missing');
    assert.equal(provider.getTreeItem({ kind: 'setup' }).command?.command, 'sessionTree.installHooks');
    assert.ok(rootKinds.includes('older'), 'Older node');
    assert.equal(iconFile(provider.getTreeItem({ kind: 'older' })), 'closed-dark.svg', 'Older looks like a folder (same indentation)');
    for (const t of tree) {
      const withAgents = t.node.kind === 'session' && (store.get(t.node.id)?.agents.length ?? 0) > 0;
      if (t.node.kind !== 'folder' && t.node.kind !== 'older' && !withAgents && t.item.collapsibleState !== vscode.TreeItemCollapsibleState.None) {
        throw new Error('only folders and sessions with sub-agents may be collapsible');
      }
    }
    const older = provider.getChildren({ kind: 'older' });
    assert.deepEqual(older.map((n) => n.kind === 'session' && store.get(n.id)?.title), ['Session D']);
    const icons = Object.fromEntries(tree.filter((t) => t.node.kind === 'session').map((t) => [String(t.item.label), iconId(t.item)]));
    const aIcon = provider.getTreeItem({ kind: 'session', id: byTitle('Session A')!.id }).iconPath as { light: vscode.Uri; dark: vscode.Uri };
    assert.match(aIcon.dark.path, /\/media\/working\/w[0-7]-dark\.svg$/, 'working = blinking bubbles');
    assert.ok(fs.existsSync(aIcon.dark.fsPath) && fs.existsSync(aIcon.light.fsPath), 'icon files are packaged');
    const again = provider.getTreeItem({ kind: 'session', id: byTitle('Session A')!.id }).iconPath as { dark: vscode.Uri };
    assert.equal(again.dark.path, aIcon.dark.path, 'same session → same variant');
    const statusFile = (title: string) => {
      const ic = provider.getTreeItem({ kind: 'session', id: byTitle(title)!.id }).iconPath as { light: vscode.Uri; dark: vscode.Uri };
      assert.ok(fs.existsSync(ic.dark.fsPath) && fs.existsSync(ic.light.fsPath), `${title}: icon files are packaged`);
      return path.basename(ic.dark.path);
    };
    assert.equal(statusFile('Session B'), 'waiting-dark.svg', 'waiting = bubbles + orange dot');
    assert.equal(statusFile('Session C'), 'done-dark.svg', 'done = bubbles + green check');
    assert.equal(statusFile('Session S'), 'stale-dark.svg', 'no signal = dashed bubbles');
    assert.equal(icons['Session D'], 'comment-discussion', 'idle = conversation icon');
    const d = byTitle('Session D')!;
    const dimmed = (id: string) => {
      const ic = provider.getTreeItem({ kind: 'session', id }).iconPath as vscode.ThemeIcon;
      return ic.color instanceof vscode.ThemeColor;
    };
    assert.equal(dimmed(d.id), true, 'not open in a tab → dimmed');
    provider.setOpenTabLabels(['Session D']);
    assert.equal(dimmed(d.id), false, 'open in a tab → bright');
    assert.equal(provider.isOpenInTab('Session Dxx'), false, 'exact title, not a prefix');
    provider.setOpenTabLabels(['Session …']);
    assert.equal(provider.isOpenInTab('Session D'), true, 'truncated tab label (…) matches by prefix');
    provider.setOpenTabLabels([]);
    step('tree items render');

    assert.deepEqual(store.counts(), { running: 1, waiting: 1, done: 1 });

    // time badge at the right edge (max 2 characters)
    const badge = (title: string) => decorations.provideFileDecoration(sessionUri(byTitle(title)!.id))?.badge;
    assert.equal(badge('Session A'), '1m');
    assert.equal(badge('Session S'), '½h');
    assert.equal(badge('Session D'), '4w');
    const tip = provider.resolveTreeItem(provider.getTreeItem({ kind: 'session', id: byTitle('Session B')!.id }), { kind: 'session', id: byTitle('Session B')!.id });
    assert.ok(tip.tooltip instanceof vscode.MarkdownString && tip.tooltip.value.includes('Waiting for you'));
    const aNode: Node = { kind: 'session', id: byTitle('Session A')!.id };
    const aTip = () => (provider.resolveTreeItem(provider.getTreeItem(aNode), aNode).tooltip as vscode.MarkdownString).value;
    assert.ok(aTip().includes('$(git-branch) feature/x'), 'git branch');
    assert.ok(aTip().includes('**You:** hello') && aTip().includes('**Claude:** Working on it'), `where it stopped:\n${aTip()}`);
    await vscode.workspace.getConfiguration('sessionTree').update('showConversationInTooltip', false, vscode.ConfigurationTarget.Global);
    assert.ok(!aTip().includes('**You:**') && aTip().includes('feature/x'), 'conversation hidden when sharing the screen');
    await vscode.workspace.getConfiguration('sessionTree').update('showConversationInTooltip', undefined, vscode.ConfigurationTarget.Global);
    step('time badges + tooltip');

    // working session: title blinking is off by default; switched on it changes colours; off again → plain
    const aId = byTitle('Session A')!.id;
    const titleColor = (): string | undefined => (decorations.provideFileDecoration(sessionUri(aId))?.color as unknown as { id?: string } | undefined)?.id;
    const cfg = vscode.workspace.getConfiguration('sessionTree');
    await sleep(700);
    assert.equal(titleColor(), undefined, 'off by default');
    await cfg.update('animateWorkingTitle', true, vscode.ConfigurationTarget.Global);
    await until(() => titleColor() && BLINK_COLORS.includes(titleColor()!), 'blinking title colour', 3000);
    const seenColors = new Set<string>();
    const end = Date.now() + 6000;
    while (Date.now() < end && seenColors.size < 2) {
      seenColors.add(titleColor()!);
      await sleep(200);
    }
    assert.ok(seenColors.size >= 2, `title colour changes (saw ${[...seenColors].join(', ')})`);
    await cfg.update('animateWorkingTitle', false, vscode.ConfigurationTarget.Global);
    await until(() => titleColor() === undefined, 'blinking off → no colour', 3000);
    await cfg.update('animateWorkingTitle', undefined, vscode.ConfigurationTarget.Global);
    step('blinking title');

    // no change → no re-render (this is what made labelled rows blink)
    let fired = 0;
    let decoFired = 0;
    const listener = store.onDidChange(() => fired++);
    const decoListener = decorations.onDidChangeFileDecorations(() => decoFired++);
    store.refresh();
    store.refresh();
    listener.dispose();
    decoListener.dispose();
    assert.equal(fired, 0, 'refresh without changes must not fire');
    assert.equal(decoFired, 0, 'no badge / colour change → no re-decoration');
    step('no re-render without changes');

    // folders + drag & drop
    const work = model.addFolder(store.state, 'Work', null);
    const sub = model.addFolder(store.state, 'Sub', work);
    store.commit();
    const b = byTitle('Session B')!;
    const dt = new vscode.DataTransfer();
    provider.handleDrag([{ kind: 'session', id: b.id }, { kind: 'folder', id: sub }], dt);
    provider.handleDrop(undefined, dt); // to top level
    assert.equal(store.get(b.id)?.folderId, undefined);
    assert.equal(store.state.folders[sub].parent, null);
    const dt2 = new vscode.DataTransfer();
    provider.handleDrag([{ kind: 'session', id: b.id }], dt2);
    provider.handleDrop({ kind: 'folder', id: sub }, dt2);
    assert.equal(store.get(b.id)?.folderId, sub);
    const dt3 = new vscode.DataTransfer();
    provider.handleDrag([{ kind: 'folder', id: sub }], dt3);
    provider.handleDrop({ kind: 'folder', id: work }, dt3);
    assert.equal(store.state.folders[sub].parent, work);
    const dt4 = new vscode.DataTransfer();
    provider.handleDrag([{ kind: 'folder', id: work }], dt4);
    provider.handleDrop({ kind: 'folder', id: sub }, dt4); // cycle → refused
    assert.equal(store.state.folders[work].parent, null);
    const workItem = provider.getTreeItem({ kind: 'folder', id: work });
    assert.equal(workItem.description, '1 waiting', 'folder summarizes nested sessions');
    assert.deepEqual(provider.getParent({ kind: 'session', id: b.id }), { kind: 'folder', id: sub });
    step('folders + drag & drop');

    // labels
    model.setLabel(store.state, b.id, 'testing');
    store.commit();
    assert.equal(store.get(b.id)?.label?.name, 'Testing');
    assert.equal(provider.getTreeItem({ kind: 'session', id: b.id }).description, 'Testing');
    assert.equal(decorations.provideFileDecoration(sessionUri(b.id))?.tooltip, 'Testing');
    assert.equal((decorations.provideFileDecoration(sessionUri(b.id))?.color as { id?: string } | undefined)?.id, 'sessionTree.color.yellow', 'title in the label colour');
    model.setLabel(store.state, b.id, 'todo');
    store.commit();
    assert.equal(decorations.provideFileDecoration(sessionUri(b.id))?.color, undefined, '"To do" keeps the normal text colour');
    model.setLabel(store.state, b.id, 'testing');
    store.commit();
    step('labels');

    // go to next session waiting for you: waiting first, then finished; pressing again moves on
    const opened: string[] = [];
    api.setOpener(async (id) => {
      opened.push(id);
    });
    const c = byTitle('Session C')!;
    for (let i = 0; i < 4; i++) await vscode.commands.executeCommand('sessionTree.nextAttention');
    assert.deepEqual(
      opened.map((id) => store.get(id)?.title),
      ['Session B', 'Session C', 'Session B', 'Session B'],
      'B (waiting) → C (finished, now seen) → back to B, the only one left',
    );
    assert.equal(store.get(c.id)?.status, 'idle', 'opened finished session counts as seen');
    assert.equal(store.get(b.id)?.status, 'waiting', 'opening does not answer the question');
    step('go to next waiting session');

    // seen
    store.markSeen([c.id]);
    assert.equal(store.get(c.id)?.status, 'idle');
    step('seen');

    // live update through the state directory watcher
    const a = byTitle('Session A')!;
    const stateDir = path.join(process.env.CLAUDE_CONFIG_DIR!, 'session-tree', 'state');
    const treeEvents: (Node | Node[] | undefined | void)[] = [];
    const treeListener = provider.onDidChangeTreeData((e) => treeEvents.push(e));
    const windowBefore = Math.floor(store.get(a.id)!.lastActivity / 600_000);
    const ev = fs.readFileSync(path.join(stateDir, `${a.id}.json`), 'utf8').replace('"PreToolUse"', '"Stop"');
    fs.writeFileSync(path.join(stateDir, `${a.id}.tmp`), ev);
    fs.renameSync(path.join(stateDir, `${a.id}.tmp`), path.join(stateDir, `${a.id}.json`));
    await until(() => store.get(a.id)?.status === 'done', 'watcher picks up Stop', 5000);
    treeListener.dispose();
    step('live update via file watcher');
    if (Math.floor(store.get(a.id)!.lastActivity / 600_000) === windowBefore) {
      assert.ok(treeEvents.length > 0, 'tree notified');
      assert.ok(
        treeEvents.every((e) => Array.isArray(e)),
        'status change refreshes rows, not the whole tree',
      );
      assert.ok(treeEvents.some((e) => Array.isArray(e) && e.includes(provider.sessionNode(a.id))), 'the changed row is refreshed');
      step('status change → only that row re-rendered');
    }

    // new session in folder
    store.expectNewSessionIn(work);
    const newId = 'aaaaaaaa-0000-4000-8000-000000000099';
    const tp = path.join(path.dirname(byTitle('Session A')!.event!.transcriptPath!), `${newId}.jsonl`);
    fs.writeFileSync(tp, JSON.stringify({ type: 'ai-title', aiTitle: 'Created from folder', sessionId: newId }) + '\n');
    store.refresh();
    assert.equal(store.get(newId)?.folderId, work);
    step('new session lands in the chosen folder');

    await vscode.commands.executeCommand('sessionTree.refresh');
    await vscode.commands.executeCommand('sessionTree.view.focus');
    await sleep(300);
    tree = walk(provider);
    assert.ok(tree.length >= 9);
    step('refresh + view focus');

    // folders: own icons; a collapsed folder shows the most urgent thing inside; colour on icon + name
    const workRow = () => provider.getTreeItem(provider.folderNode(work));
    assert.equal(iconFile(workRow()), 'opened-dark.svg');
    assert.equal(workRow().collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
    await vscode.commands.executeCommand('workbench.actions.treeView.sessionTree.view.collapseAll');
    await until(() => store.state.collapsed[work] === true, 'collapse event for the folder');
    assert.equal(iconFile(workRow()), 'waiting-dark.svg', 'collapsed folder with a session waiting for you');
    assert.equal(workRow().collapsibleState, vscode.TreeItemCollapsibleState.Collapsed, 'collapsed state remembered');
    assert.match(String((provider.resolveTreeItem(workRow(), provider.folderNode(work)).tooltip as vscode.MarkdownString).value), /Waiting for you: 1/);
    assert.ok(api.view.visible, 'view visible');
    await api.view.reveal(provider.sessionNode(b.id), { select: true, focus: false }); // like "go to next": expands Work and Sub
    await until(() => store.state.collapsed[work] === false, 'expand event for the folder');
    assert.equal(iconFile(workRow()), 'opened-dark.svg', 'expanded again: a plain open folder');
    model.setFolderColor(store.state, work, 'purple');
    store.commit();
    assert.equal(iconFile(workRow()), 'purple-opened-dark.svg');
    assert.equal((decorations.provideFileDecoration(folderUri(work))?.color as { id?: string } | undefined)?.id, 'sessionTree.color.purple', 'name in the colour');
    model.setFolderColor(store.state, work, null);
    store.commit();
    assert.equal(decorations.provideFileDecoration(folderUri(work)), undefined);
    step('folder icons, collapsed folder status, folder colour');

    // Check Setup: a report in a read-only tab, without conversation content
    const report = (await vscode.commands.executeCommand('sessionTree.checkSetup')) as { text: string; problems: number; warnings: number };
    const r = report.text;
    assert.match(r, /^Session Tree for Claude Code \S+ — Check Setup/);
    assert.match(r, /✗ Claude Code for VS Code is not installed/, 'test instance runs without Claude Code');
    assert.match(r, /⚠ Live-status hooks are not installed/);
    assert.match(r, /✓ The hook runs on this machine — sh, \d+ ms/);
    assert.match(r, /· Last hook event .* — Stop/, 'newest event = the Stop written by the watcher step');
    assert.match(r, /✓ Transcripts: .* — \d+ sessions, \d+ with a title/);
    assert.match(r, /· Sessions in the tree: \d+ — \d+ working, \d+ waiting, \d+ finished/);
    for (const v of store.all()) assert.ok(!r.includes(v.title), `no session titles in the report (${v.title})`);
    assert.ok(report.problems >= 1 && report.warnings >= 1);
    assert.equal(vscode.window.activeTextEditor?.document.uri.scheme, 'session-tree', 'report opened in a tab');
    assert.equal(vscode.window.activeTextEditor?.document.getText(), r);
    step('check setup report');

    // persisted state survives a reload of the model
    const persisted = model.normalize(JSON.parse(JSON.stringify(store.state)));
    assert.equal(persisted.placement[b.id], sub);
    assert.equal(persisted.collapsed[work], false);
    step('state round-trip');

    fs.writeFileSync(resultFile, JSON.stringify({ ok: true, log }, null, 2));
  } catch (err) {
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, log, error: String((err as Error)?.stack ?? err) }, null, 2));
    throw err;
  }
}
