/**
 * Runs inside a real VS Code extension host (see scripts/integration.js).
 * Fake transcripts and hook state files are prepared by the harness in CLAUDE_CONFIG_DIR.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { findGitBash, hookEnv } from '../core/gitbash';
import { HOOK_COMMAND } from '../core/hooks';
import * as model from '../core/model';
import { encodeProjectPath } from '../core/paths';
import { folderProjectKey, hashKey, readPublished, writePrivate, writeRequest } from '../core/projects';
import { secondLine } from '../core/secondline';
import { sessionRowKey } from '../core/viewstate';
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

/**
 * view.reveal right after a collapse: the collapse redraws rows, and VS Code 1.90 draws that 200 ms
 * later and fails a reveal that meets it ("Data tree node not found"). Tries again, as a person would.
 */
async function revealAfterRedraw(view: vscode.TreeView<Node>, node: Node, options: { select: boolean; focus: boolean }): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await view.reveal(node, options);
    } catch (e) {
      if (i >= 3 || !/not found/i.test(String(e))) throw e;
      await sleep(300);
    }
  }
}

function walk(p: SessionTreeProvider, node?: Node, out: { node: Node; item: vscode.TreeItem }[] = []) {
  for (const n of p.getChildren(node)) {
    out.push({ node: n, item: p.getTreeItem(n) });
    walk(p, n, out);
  }
  return out;
}

/**
 * Removes a folder. On Windows a folder the extension watches goes only once its watcher lets go,
 * until then the delete gives EBUSY / EPERM / ENOTEMPTY: retried without blocking the extension host.
 */
const rmTree = (p: string) => fs.promises.rm(p, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });

/** Like the hook: a temp file renamed over the old one. */
function writeAtomic(file: string, text: string, mtime?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, text);
  if (mtime !== undefined) fs.utimesSync(`${file}.tmp`, mtime / 1000, mtime / 1000);
  fs.renameSync(`${file}.tmp`, file);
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
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as { publisher: string; name: string };
    const ext = vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`);
    assert.ok(ext, 'extension found');
    const api = (await ext.activate()) as Api;
    const { store, provider, decorations } = api;
    step('activated');

    const cmds = await vscode.commands.getCommands(true);
    for (const c of [
      'sessionTree.open',
      'sessionTree.newFolder',
      'sessionTree.setLabel',
      'sessionTree.manageLabels',
      'sessionTree.moveTo',
      'sessionTree.installHooks',
      'sessionTree.refresh',
      'sessionTree.nextAttention',
      'sessionTree.showSecondLine',
      'sessionTree.hideSecondLine',
      'sessionTree.showSubagentSecondLine',
      'sessionTree.hideSubagentSecondLine',
      'sessionTree.showSubagents',
      'sessionTree.hideSubagents',
      'sessionTree.showAllProjects',
      'sessionTree.hideAllProjects',
      'sessionTree.markRead',
      'sessionTree.markUnread',
      'sessionTree.hideSession',
      'sessionTree.unhideSession',
    ]) {
      assert.ok(cmds.includes(c), `command ${c}`);
    }
    // used to uninstall a copy under an earlier id (extension.ts, offerToUninstallEarlierCopies)
    assert.ok(cmds.includes('workbench.extensions.uninstallExtension'), 'VS Code command workbench.extensions.uninstallExtension');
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
    assert.equal(byTitle('Session A')?.action, 'Bash', 'a working session shows its tool');
    assert.equal(byTitle('Session S')?.action, 'Bash', 'also when its signal is old');
    for (const t of ['Session C', 'Session I', 'Session D', 'Brand new']) assert.equal(byTitle(t)?.action, undefined, `${t}: nothing going on`);
    {
      const cfg = vscode.workspace.getConfiguration('sessionTree');
      await cfg.update('showSessionActivity', false, vscode.ConfigurationTarget.Global);
      await until(() => byTitle('Session A')?.action === undefined, 'showSessionActivity off hides the line', 5000);
      await cfg.update('showSessionActivity', undefined, vscode.ConfigurationTarget.Global);
      await until(() => byTitle('Session A')?.action === 'Bash', 'and it comes back', 5000);
    }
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
      writeAtomic(f, JSON.stringify({ session_id: sa.id, agent_id: 'ag1', hook_event_name: 'SubagentStop' }));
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
      if (t.node.kind !== 'folder' && t.node.kind !== 'older' && t.node.kind !== 'hidden' && !withAgents && t.item.collapsibleState !== vscode.TreeItemCollapsibleState.None) {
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
    assert.ok(/\*\*You:\*\*(<\/span>)? hello/.test(aTip()) && /\*\*Claude:\*\*(<\/span>)? Working on it/.test(aTip()), `where it stopped:\n${aTip()}`);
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

    // placed by hand: dropped onto a session of its own folder → pinned there, a pin before its
    // description; Alt+↑ / Alt+↓, Unpin and Unpin All as the commands they are
    {
      const dd = byTitle('Session D')!;
      model.placeSession(store.state, dd.id, sub);
      store.commit();
      const order = () => provider.sessionOrder(sub);
      assert.deepEqual([...order()].sort(), [b.id, dd.id].sort());
      const [first, second] = order();
      const dtPin = new vscode.DataTransfer();
      provider.handleDrag([provider.sessionNode(second)], dtPin);
      provider.handleDrop(provider.sessionNode(first), dtPin); // dragged up: right above it
      assert.deepEqual(order(), [second, first]);
      assert.equal(store.get(second)?.pinned, true);
      assert.match(((provider.getTreeItem(provider.sessionNode(second)).iconPath as { dark: vscode.Uri }).dark).path, /\/media\/pinned\/[\w-]+-dark\.svg$/, 'its icon with the pin');
      assert.match(provider.getTreeItem(provider.sessionNode(second)).contextValue ?? '', /Pinned$/);
      assert.equal(provider.getTreeItem(provider.folderNode(sub)).contextValue, 'folderPinned');
      await vscode.commands.executeCommand('sessionTree.moveDown', provider.sessionNode(second));
      assert.deepEqual(order(), [first, second], 'one place down');
      assert.equal(store.get(first)?.pinned, undefined, 'only the moved one is pinned');
      // as the key calls it: no argument, the selected row
      await vscode.commands.executeCommand('sessionTree.view.focus');
      await until(() => api.view.visible, 'the view shown');
      await revealAfterRedraw(api.view, provider.sessionNode(second), { select: true, focus: true });
      await until(() => api.view.selection.length === 1 && api.view.selection[0].kind === 'session' && (api.view.selection[0] as { id: string }).id === second, 'the session selected');
      await vscode.commands.executeCommand('sessionTree.moveUp');
      assert.deepEqual(order(), [second, first], 'one place up, from the selection');
      await vscode.commands.executeCommand('sessionTree.unpin', provider.sessionNode(second));
      assert.equal(store.get(second)?.pinned, undefined);
      assert.equal(provider.getTreeItem(provider.folderNode(sub)).contextValue, 'folder');
      await vscode.commands.executeCommand('sessionTree.moveDown', provider.sessionNode(order()[0]));
      assert.equal(provider.getTreeItem(provider.folderNode(sub)).contextValue, 'folderPinned');
      await vscode.commands.executeCommand('sessionTree.unpinAll', provider.folderNode(sub));
      assert.deepEqual(Object.keys(store.state.pins), []);
      assert.equal(provider.getTreeItem(provider.folderNode(sub)).contextValue, 'folder');
      model.placeSession(store.state, dd.id, null);
      store.commit();
      assert.equal(store.get(dd.id)?.folderId, undefined);
    }
    step('placed by hand: pinned');

    // Rename… of a session no Claude Code process has open: the custom-title line appended to its
    // transcript (core/rename); F2 does the same. Open to the Side and Open in Terminal go through
    // Claude Code's commands — stand-ins here (no Claude Code in this VS Code, and claude never runs)
    {
      const dir = path.dirname(store.transcriptOf(byTitle('Session D')!.id)!.file);
      const rid = '55555555-0000-4000-8000-000000000001';
      const rfile = path.join(dir, `${rid}.jsonl`);
      const ts = new Date(Date.now() - 3600_000).toISOString();
      fs.writeFileSync(
        rfile,
        [{ type: 'user', timestamp: ts, message: { role: 'user', content: 'Work' } }, { type: 'ai-title', aiTitle: 'Rename me' }, { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }] } }]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
      );
      store.refresh();
      await until(() => !!byTitle('Rename me'), 'the session to rename listed');
      const node = provider.sessionNode(rid);
      const win = vscode.window as unknown as { showInputBox: unknown; createTerminal: unknown };
      const realInput = win.showInputBox;
      const realTerminal = win.createTerminal;
      const asked: string[] = [];
      const answers = ['Renamed in the tree', 'Again with F2'];
      win.showInputBox = async (o: vscode.InputBoxOptions) => {
        asked.push(o.value ?? '');
        return answers.shift();
      };
      let terminalMade = false;
      win.createTerminal = () => {
        terminalMade = true;
        return { show: () => undefined, sendText: () => undefined, dispose: () => undefined };
      };
      const calls: Record<string, unknown[]> = {};
      const stubs = ['claude-vscode.editor.open', 'claude-vscode.terminal.open'].map((c) => vscode.commands.registerCommand(c, (...args: unknown[]) => void (calls[c] = args)));
      try {
        await vscode.commands.executeCommand('sessionTree.renameSession', node);
        await until(() => store.get(rid)?.title === 'Renamed in the tree', 'renamed');
        assert.deepEqual(asked, ['Rename me'], 'the box shows the name it has');
        const lines = fs.readFileSync(rfile, 'utf8').trim().split('\n');
        assert.deepEqual(JSON.parse(lines[lines.length - 1]), { type: 'custom-title', sessionId: rid, customTitle: 'Renamed in the tree' }, 'the line Claude Code writes, at the end');
        assert.equal(lines.length, 4, 'nothing else changed');
        await vscode.commands.executeCommand('sessionTree.rename', node);
        await until(() => store.get(rid)?.title === 'Again with F2', 'F2 renames a session too');
        await vscode.commands.executeCommand('sessionTree.openToSide', node);
        const side = calls['claude-vscode.editor.open'] as unknown[];
        assert.equal(side?.[0], rid);
        assert.equal(side?.[2], vscode.ViewColumn.Beside, 'next to the editor in front');
        assert.ok((side?.[5] as { programmatic?: unknown })?.programmatic, 'without changing where Claude Code opens sessions');
        await vscode.commands.executeCommand('sessionTree.openInTerminal', node);
        if ((vscode.workspace.workspaceFolders ?? []).length === 1) {
          assert.deepEqual((calls['claude-vscode.terminal.open'] as unknown[])?.slice(0, 2), [undefined, ['--resume', rid]], "through Claude Code's Open in Terminal");
          assert.equal(terminalMade, false);
        } else {
          assert.equal(terminalMade, true, 'a terminal of its folder');
        }
      } finally {
        win.showInputBox = realInput;
        win.createTerminal = realTerminal;
        for (const d of stubs) d.dispose();
        fs.rmSync(rfile, { force: true });
        store.refresh();
      }
      await until(() => !store.get(rid), 'gone again');
    }
    step('Rename…, Open to the Side, Open in Terminal');

    // Colour… on a session (over its label's colour) and on a folder: one command, the picker stood in
    {
      const sid = byTitle('Session D')!.id;
      const win = vscode.window as unknown as { createQuickPick: unknown };
      const realPick = win.createQuickPick;
      let pick: model.ColorName | null = 'green';
      const titles: string[] = [];
      win.createQuickPick = () => {
        let accept: (() => void) | undefined;
        let hide: (() => void) | undefined;
        const qp = {
          items: [] as { color?: model.ColorName | null; kind?: number }[],
          activeItems: [] as unknown[],
          selectedItems: [] as unknown[],
          placeholder: '',
          onDidAccept: (f: () => void) => ((accept = f), { dispose: () => undefined }),
          onDidHide: (f: () => void) => ((hide = f), { dispose: () => undefined }),
          hide: () => hide?.(),
          dispose: () => undefined,
          show: () => {
            titles.push(qp.placeholder);
            qp.selectedItems = [qp.items.find((i) => i.kind !== vscode.QuickPickItemKind.Separator && i.color === pick)];
            accept?.();
          },
        };
        return qp;
      };
      try {
        await vscode.commands.executeCommand('sessionTree.setColor', provider.sessionNode(sid));
        await until(() => store.get(sid)?.color === 'green', 'the session coloured');
        assert.equal(store.state.colors[sid], 'green');
        assert.match(titles[0], /^Colour for “Session D”/);
        pick = null;
        await vscode.commands.executeCommand('sessionTree.setColor', provider.sessionNode(sid));
        await until(() => store.get(sid)?.color === undefined, '"No colour"');
        const f = model.addFolder(store.state, 'Coloured', null);
        store.commit();
        pick = 'purple';
        await vscode.commands.executeCommand('sessionTree.setColor', provider.folderNode(f));
        assert.equal(store.state.folders[f].color, 'purple', 'the same command colours a folder');
        model.deleteFolder(store.state, f);
        store.commit();
      } finally {
        win.createQuickPick = realPick;
      }
    }
    step('Colour… of a session and of a folder');

    // labels: a new tree starts without any; then as in a tree that kept the defaults of earlier versions
    assert.deepEqual(store.state.labelDefs, [], 'no default labels');
    assert.equal(store.state.defaultLabelsPruned, true);
    assert.deepEqual(model.labelMenu(store.state.labelDefs), { shown: { todo: false, progress: false, review: false, testing: false, done: false }, other: false, choose: false });
    assert.equal(model.hasContent(store.state), true, 'folders');
    store.state.labelDefs = model.DEFAULT_LABELS.map((l) => ({ ...l }));
    store.commit();
    model.setLabel(store.state, b.id, 'testing');
    store.commit();
    assert.equal(store.get(b.id)?.label?.name, 'Testing');
    assert.equal(provider.getTreeItem({ kind: 'session', id: b.id }).description, 'Allow? Bash · Testing', 'what the session asks, then the label');
    assert.equal(decorations.provideFileDecoration(sessionUri(b.id))?.tooltip, 'Testing');
    assert.equal((decorations.provideFileDecoration(sessionUri(b.id))?.color as { id?: string } | undefined)?.id, 'sessionTree.color.yellow', 'title in the label colour');
    model.setLabel(store.state, b.id, 'todo');
    store.commit();
    assert.equal(decorations.provideFileDecoration(sessionUri(b.id))?.color, undefined, '"To do" keeps the normal text colour');
    model.setLabel(store.state, b.id, 'testing');
    store.commit();
    step('labels: none in a new tree; a label colours the title');

    // the row menu's "Label" submenu: a default label in one click, "No Label"; every selected session
    {
      const bNode = provider.sessionNode(b.id);
      const aId = byTitle('Session A')!.id;
      const aNode = provider.sessionNode(aId);
      const labelsBefore = { ...store.state.labels };
      const defsBefore = store.state.labelDefs.map((l) => ({ ...l }));
      for (const cmd of ['sessionTree.label.todo', 'sessionTree.label.progress', 'sessionTree.label.review', 'sessionTree.label.testing', 'sessionTree.label.done', 'sessionTree.label.other', 'sessionTree.label.choose', 'sessionTree.label.clear', 'sessionTree.label.new']) {
        assert.ok(cmds.includes(cmd), `command ${cmd}`);
      }
      await vscode.commands.executeCommand('sessionTree.label.review', bNode);
      assert.equal(store.state.labels[b.id], 'review');
      await vscode.commands.executeCommand('sessionTree.label.done', bNode, [bNode, aNode]);
      assert.deepEqual([store.state.labels[b.id], store.state.labels[aId]], ['done', 'done'], 'every selected session');
      await vscode.commands.executeCommand('sessionTree.label.clear', bNode, [bNode, aNode]);
      assert.deepEqual([store.state.labels[b.id], store.state.labels[aId]], [undefined, undefined]);
      // a default label that is gone sets nothing (the menu no longer lists it either)
      model.deleteLabel(store.state, 'progress');
      store.commit();
      await vscode.commands.executeCommand('sessionTree.label.progress', bNode);
      assert.equal(store.state.labels[b.id], undefined);
      assert.equal(model.labelMenu(store.state.labelDefs).shown.progress, false);
      store.state.labelDefs = defsBefore;
      store.state.labels = labelsBefore;
      store.commit();
      assert.equal(store.get(b.id)?.label?.name, 'Testing');
      step('the "Label" submenu: one click per default label, "No Label", several sessions at once');
    }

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

    // a sub-agent comes to a session: the row gets an arrow and the agent, the session shows what
    // the agent does, and the selection stays on the row (its id changes); it goes again the same way
    {
      const cNode = provider.sessionNode(c.id);
      const projDir = path.dirname(byTitle('Session A')!.event!.transcriptPath!);
      const sub = path.join(projDir, c.id, 'subagents');
      const agentEvent = path.join(stateDir, `${c.id}.agents`, 'fg1.json');
      const event = (name: string, extra: Record<string, unknown> = {}, mtime?: number) =>
        writeAtomic(agentEvent, JSON.stringify({ session_id: c.id, agent_id: 'fg1', agent_type: 'general-purpose', hook_event_name: name, ...extra }), mtime);
      assert.equal(provider.getTreeItem(cNode).collapsibleState, vscode.TreeItemCollapsibleState.None);
      await api.view.reveal(cNode, { select: true, focus: false });
      await until(() => api.view.selection.length === 1 && api.view.selection[0] === cNode, 'Session C selected');
      const treeEvents: unknown[] = [];
      const listener = provider.onDidChangeTreeData((e) => treeEvents.push(e));
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, 'agent-fg1.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Check the docs', requestShape: 'foreground' }));
      fs.writeFileSync(path.join(sub, 'agent-fg1.jsonl'), '{}\n');
      event('PermissionRequest', { tool_name: 'Bash' });
      await until(() => store.get(c.id)?.agents.some((x) => x.id === 'fg1'), 'the new sub-agent', 5000);
      assert.ok(treeEvents.length > 0, 'tree notified');
      assert.equal(provider.getTreeItem(cNode).collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
      assert.deepEqual(provider.getChildren(cNode).map((n) => (n.kind === 'agent' ? n.id : '?')), ['fg1']);
      assert.equal(store.get(c.id)?.status, 'waiting', 'a sub-agent asking for permission: the session waits for you');
      assert.equal(store.get(c.id)?.viaAgents, true);
      const cTip = () => (provider.resolveTreeItem(provider.getTreeItem(cNode), cNode).tooltip as vscode.MarkdownString).value;
      assert.match(cTip(), /Waiting for you — in a sub-agent/);
      assert.match(cTip(), /Sub-agent: 1 waiting for you/);
      await sleep(1500);
      assert.deepEqual(api.view.selection, [cNode], 'the selection stays on the session row');
      // the agent goes on: the session works
      event('PostToolUse', { tool_name: 'Bash' });
      await until(() => store.get(c.id)?.status === 'running', 'session works through its agent', 5000);
      // the turn that waited for the agent ends (Stop after the agent's last sign of life): the agent is done
      writeAtomic(path.join(stateDir, `${c.id}.json`), JSON.stringify({ session_id: c.id, cwd: '/x', hook_event_name: 'Stop' }), Date.now() + 3000);
      await until(() => store.get(c.id)?.agents.find((x) => x.id === 'fg1')?.status === 'done', 'waited agent done after the Stop', 5000);
      assert.equal(store.get(c.id)?.status, 'done');
      // showSubagents off: no rows, the status still counts the agents
      await vscode.workspace.getConfiguration('sessionTree').update('showSubagents', false, vscode.ConfigurationTarget.Global);
      await until(() => store.get(c.id)?.agents.length === 0, 'agents hidden');
      assert.equal(provider.getTreeItem(cNode).collapsibleState, vscode.TreeItemCollapsibleState.None);
      await vscode.workspace.getConfiguration('sessionTree').update('showSubagents', undefined, vscode.ConfigurationTarget.Global);
      await until(() => store.get(c.id)?.agents.length === 1, 'agents shown again');
      // dropping a session onto an agent row puts it in that agent's session's folder
      const dt = new vscode.DataTransfer();
      provider.handleDrag([cNode], dt);
      provider.handleDrop(provider.agentNode(b.id, 'whatever'), dt);
      assert.equal(store.get(c.id)?.folderId, store.get(b.id)?.folderId);
      model.placeSession(store.state, c.id, null);
      store.commit();
      await api.view.reveal(cNode, { select: true, focus: false });
      // the agent is gone: the row loses its arrow and keeps the selection
      await rmTree(path.join(projDir, c.id));
      fs.rmSync(agentEvent, { force: true });
      await until(() => store.get(c.id)?.agents.length === 0, 'agent gone', 5000);
      assert.equal(provider.getTreeItem(cNode).collapsibleState, vscode.TreeItemCollapsibleState.None);
      await sleep(1500);
      assert.deepEqual(api.view.selection, [cNode], 'the selection stays after the last agent went');
      listener.dispose();
      step('sub-agents come and go: arrow, status through the agent, selection kept, drop on an agent row, showSubagents');
    }

    // the selection of a session row whose first sub-agent comes (VS Code drops it: the row gets
    // another id) — each case on a session of its own, as the id is kept once a row had agents
    {
      const projDir = path.dirname(byTitle('Session A')!.event!.transcriptPath!);
      const selected = (n: Node) => api.view.selection.length === 1 && JSON.stringify(api.view.selection[0]) === JSON.stringify(n);
      let next = 0;
      const freshSession = (title: string) => {
        const sid = `aaaaaaaa-0000-4000-8000-0000000002${String(next++).padStart(2, '0')}`;
        const tp = path.join(projDir, `${sid}.jsonl`);
        const rows = [
          { type: 'user', message: { role: 'user', content: 'hello' }, sessionId: sid },
          { type: 'ai-title', aiTitle: title, sessionId: sid },
        ];
        fs.writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
        writeAtomic(path.join(stateDir, `${sid}.json`), JSON.stringify({ session_id: sid, transcript_path: tp, cwd: '/x', hook_event_name: 'Stop' }));
        return sid;
      };
      const addAgent = (sid: string, aid: string) => {
        const dir = path.join(projDir, sid, 'subagents');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `agent-${aid}.jsonl`), '{}\n');
        fs.writeFileSync(path.join(dir, `agent-${aid}.meta.json`), JSON.stringify({ agentType: 'Explore', description: `Agent ${aid}`, requestShape: 'background' }));
      };
      const dropAgents = (sid: string) => rmTree(path.join(projDir, sid));
      const hasAgents = (sid: string, n: number) => store.get(sid)?.agents.length === n;
      const pick = async (n: Node) => {
        await api.view.reveal(n, { select: true, focus: false });
        await until(() => selected(n), 'row selected');
      };

      // the first agent: selected again; the last one gone and a new one: the row keeps its id
      const x1 = freshSession('Fresh 1');
      await until(() => store.get(x1), 'fresh session', 5000);
      const x1Node = provider.sessionNode(x1);
      await pick(x1Node);
      addAgent(x1, 'k1');
      await until(() => hasAgents(x1, 1), 'first agent', 5000);
      await until(() => selected(x1Node), 'selected again after the first agent', 5000);
      await dropAgents(x1);
      await until(() => hasAgents(x1, 0), 'agent gone', 5000);
      assert.equal(provider.getTreeItem(x1Node).id, `s:${x1}:agents`, 'the row keeps its id');
      assert.equal(provider.getTreeItem(x1Node).collapsibleState, vscode.TreeItemCollapsibleState.None);
      await sleep(1500);
      assert.ok(selected(x1Node), 'still selected');
      addAgent(x1, 'k2');
      await until(() => hasAgents(x1, 1), 'a new agent', 5000);
      assert.equal(provider.getTreeItem(x1Node).collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
      await sleep(1500);
      assert.ok(selected(x1Node), 'still selected');
      await dropAgents(x1);
      step('the first sub-agent: the selection comes back; later ones keep the row id and the selection');

      // the first agent and a new session in the same refresh (the whole tree is drawn again)
      const x2 = freshSession('Fresh 2');
      await until(() => store.get(x2), 'fresh session', 5000);
      const x2Node = provider.sessionNode(x2);
      await pick(x2Node);
      freshSession('Fresh 3');
      addAgent(x2, 'k3');
      store.refresh();
      await until(() => hasAgents(x2, 1), 'first agent', 5000);
      await until(() => selected(x2Node), 'selected again after a whole redraw', 5000);
      await dropAgents(x2);

      // a session in an open folder (the folder draws the row again)
      const x4 = freshSession('Fresh 4');
      await until(() => store.get(x4), 'fresh session', 5000);
      model.placeSession(store.state, x4, work);
      store.commit();
      const x4Node = provider.sessionNode(x4);
      await pick(x4Node);
      addAgent(x4, 'k4');
      await until(() => hasAgents(x4, 1), 'first agent', 5000);
      await until(() => selected(x4Node), 'selected again in its folder', 5000);
      await dropAgents(x4);
      step('the selection comes back after a whole redraw and inside a folder');

      // the view was hidden when the first agent came: it comes back when the view is shown, and
      // picking another row after that is not undone
      const x5 = freshSession('Fresh 5');
      await until(() => store.get(x5), 'fresh session', 5000);
      const x5Node = provider.sessionNode(x5);
      await pick(x5Node);
      await vscode.commands.executeCommand('workbench.view.explorer');
      await until(() => !api.view.visible, 'view hidden');
      addAgent(x5, 'k5');
      await until(() => hasAgents(x5, 1), 'agent added while the view is hidden', 5000);
      await sleep(5500); // hidden for longer than the 5 s a visible view waits for the selection to come back
      await vscode.commands.executeCommand('sessionTree.view.focus');
      await until(() => api.view.visible, 'view shown');
      await until(() => selected(x5Node), 'selection back after the view was shown', 5000);
      // (clearing the selection needs a list with keyboard focus, which a test window does not get;
      // the unit tests of Reselect cover it)
      await sleep(5500);
      const aNode = provider.sessionNode(a.id);
      await pick(aNode);
      await sleep(1500);
      assert.ok(selected(aNode), 'a row picked after the change stays picked');
      await dropAgents(x5);
      step('selection after a hidden view; picking another row afterwards is kept');

      // moved into a collapsed folder while hidden: not selected again (that would open the folder)
      const x6 = freshSession('Fresh 6');
      await until(() => store.get(x6), 'fresh session', 5000);
      const closed = model.addFolder(store.state, 'Closed', null);
      store.state.collapsed[closed] = true;
      store.commit();
      const x6Node = provider.sessionNode(x6);
      await pick(x6Node);
      await vscode.commands.executeCommand('workbench.view.explorer');
      await until(() => !api.view.visible, 'view hidden');
      model.placeSession(store.state, x6, closed);
      store.commit();
      addAgent(x6, 'k6');
      await until(() => hasAgents(x6, 1), 'agent added while the view is hidden', 5000);
      await vscode.commands.executeCommand('sessionTree.view.focus');
      await until(() => api.view.visible, 'view shown');
      await sleep(1500);
      assert.equal(store.state.collapsed[closed], true, 'the folder stays collapsed');
      assert.ok(!selected(x6Node));
      await dropAgents(x6);
      model.deleteFolder(store.state, closed);
      store.commit();
      step('a session moved into a collapsed folder is not selected again');

      // hidden view; the session (in an open folder) starts working before its first agent: the
      // folder's "1 working" refreshes its row, and VS Code forgets the rows inside until the view is
      // shown (view.selection reads [] meanwhile) — the selection still comes back
      {
        const x7 = freshSession('Fresh 7');
        await until(() => store.get(x7), 'fresh session', 5000);
        model.placeSession(store.state, x7, work);
        store.commit();
        const x7Node = provider.sessionNode(x7);
        await pick(x7Node);
        await vscode.commands.executeCommand('workbench.view.explorer');
        await until(() => !api.view.visible, 'view hidden');
        const tp7 = path.join(projDir, `${x7}.jsonl`);
        writeAtomic(path.join(stateDir, `${x7}.json`), JSON.stringify({ session_id: x7, transcript_path: tp7, cwd: '/x', hook_event_name: 'UserPromptSubmit' }));
        await until(() => store.get(x7)?.status === 'running', 'session works', 5000);
        await sleep(500);
        addAgent(x7, 'k7');
        await until(() => hasAgents(x7, 1), 'agent added while the view is hidden', 5000);
        await vscode.commands.executeCommand('sessionTree.view.focus');
        await until(() => api.view.visible, 'view shown');
        await until(() => selected(x7Node), 'selected again: its folder was refreshed while hidden', 5000);
        await dropAgents(x7);
        model.placeSession(store.state, x7, null);
        store.commit();
      }
      // ... and a new session appears (a whole refresh) before a top-level session's first agent
      {
        const x8 = freshSession('Fresh 8');
        await until(() => store.get(x8), 'fresh session', 5000);
        const x8Node = provider.sessionNode(x8);
        await pick(x8Node);
        await vscode.commands.executeCommand('workbench.view.explorer');
        await until(() => !api.view.visible, 'view hidden');
        const other = freshSession('Fresh 9');
        await until(() => store.get(other), 'another new session', 5000);
        await sleep(500);
        addAgent(x8, 'k8');
        await until(() => hasAgents(x8, 1), 'agent added while the view is hidden', 5000);
        await vscode.commands.executeCommand('sessionTree.view.focus');
        await until(() => api.view.visible, 'view shown');
        await until(() => selected(x8Node), 'selected again after a whole refresh while hidden', 5000);
        await dropAgents(x8);
        step('selection after a refresh of a hidden view before the first agent');
      }
      // a top-level session's second agent wave comes up open (revealing an agent fires no expand)
      {
        const x11 = freshSession('Fresh 11');
        await until(() => store.get(x11), 'fresh session', 5000);
        addAgent(x11, 'k11a');
        await until(() => hasAgents(x11, 1), 'first agent', 5000);
        await sleep(800);
        await dropAgents(x11);
        await until(() => hasAgents(x11, 0), 'agent gone', 5000);
        await sleep(800);
        addAgent(x11, 'k11b');
        await until(() => hasAgents(x11, 1), 'a new agent', 5000);
        await sleep(1200);
        const expandedSessions: string[] = [];
        const sub = api.view.onDidExpandElement((e) => {
          if (e.element.kind === 'session') expandedSessions.push(e.element.id);
        });
        await api.view.reveal(provider.agentNode(x11, 'k11b'), { select: false, focus: false });
        await sleep(800);
        assert.ok(!expandedSessions.includes(x11), 'the session row was open');
        sub.dispose();
        await dropAgents(x11);
      }
      // a session in a folder had agents; the folder was collapsed and opened again (VS Code made the
      // row anew, collapsed): its next agents still come up open
      {
        const x10 = freshSession('Fresh 10');
        await until(() => store.get(x10), 'fresh session', 5000);
        model.placeSession(store.state, x10, work);
        store.commit();
        await sleep(500);
        addAgent(x10, 'k10a');
        await until(() => hasAgents(x10, 1), 'first agent', 5000);
        await sleep(800);
        await dropAgents(x10);
        await until(() => hasAgents(x10, 0), 'agent gone', 5000);
        await sleep(800);
        const expandedSessions: string[] = [];
        const sub = api.view.onDidExpandElement((e) => {
          if (e.element.kind === 'session') expandedSessions.push(e.element.id);
        });
        await vscode.commands.executeCommand('workbench.actions.treeView.sessionTree.view.collapseAll');
        await until(() => store.state.collapsed[work] === true, 'Work collapsed');
        provider.refreshAll(); // any whole refresh: a new session, a re-sort, a Claude tab opened or renamed
        await sleep(800);
        await api.view.reveal(provider.sessionNode(x10), { select: false, focus: false }); // opens Work
        await until(() => store.state.collapsed[work] === false, 'Work expanded');
        await sleep(800);
        addAgent(x10, 'k10b');
        await until(() => hasAgents(x10, 1), 'a new agent', 5000);
        await sleep(1200);
        expandedSessions.length = 0;
        await api.view.reveal(provider.agentNode(x10, 'k10b'), { select: false, focus: false });
        await sleep(800);
        assert.ok(!expandedSessions.includes(x10), 'the session row was open');
        sub.dispose();
        await dropAgents(x10);
        model.placeSession(store.state, x10, null);
        store.commit();
        step('the next agents of a session come up open, also after its folder was collapsed');
      }
    }

    // the real hook: Claude Code's Notification about a sub-agent's question (it carries no agent_id)
    // stays out of the session's file, so no store — also one started later — takes it for the
    // session's own; the session's own question after it does get there
    {
      const sessionFile = path.join(stateDir, `${c.id}.json`);
      const gitBash = process.platform === 'win32' ? findGitBash({ env: process.env, exists: (f) => fs.existsSync(f) }).path : undefined;
      if (process.platform === 'win32') assert.ok(gitBash, 'Git Bash on the Windows runner');
      const shell = gitBash ?? '/bin/sh';
      const hook = (event: string, extra: Record<string, unknown> = {}) => {
        const input = JSON.stringify({ session_id: c.id, transcript_path: '/x.jsonl', cwd: '/x', hook_event_name: event, ...extra });
        // Windows: Git Bash, found and started as Claude Code does (its folder first on PATH)
        const r = spawnSync(shell, ['-c', HOOK_COMMAND], { input, env: { ...(gitBash ? hookEnv(gitBash, process.env) : process.env), CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR }, timeout: 5000 });
        assert.equal(r.status, 0, `hook ${event}`);
      };
      const own = () => JSON.parse(fs.readFileSync(sessionFile, 'utf8')).hook_event_name;
      const projDir = path.dirname(byTitle('Session A')!.event!.transcriptPath!);
      const sub = path.join(projDir, c.id, 'subagents');
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, 'agent-p1.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Asks', requestShape: 'background' }));
      fs.writeFileSync(path.join(sub, 'agent-p1.jsonl'), '{}\n');
      hook('PreToolUse', { tool_name: 'Agent', tool_input: { description: 'x' } });
      hook('PermissionRequest', { agent_id: 'p1', agent_type: 'Explore', tool_name: 'Bash', tool_input: { command: 'ls' } });
      // the session writes an event of its own before Claude Code's Notification about the agent
      hook('PreToolUse', { tool_name: 'Agent', tool_input: { description: 'y' } });
      hook('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
      assert.equal(own(), 'PreToolUse', "the agent's notification is not written to the session's file");
      await until(() => store.get(c.id)?.status === 'waiting' && store.get(c.id)?.viaAgents, 'the session waits through its agent', 5000);
      hook('PostToolUse', { agent_id: 'p1', agent_type: 'Explore', tool_name: 'Bash', tool_input: { command: 'ls' } });
      await until(() => store.get(c.id)?.status === 'running', 'answered: the session works again', 5000);
      // a minute later the session asks itself
      const ask = path.join(stateDir, `${c.id}.agents`, 'p1.ask');
      const minuteAgo = (Date.now() - 70_000) / 1000;
      fs.utimesSync(ask, minuteAgo, minuteAgo);
      hook('PermissionRequest', { tool_name: 'Write', tool_input: { file_path: '/x/a' } });
      await until(() => store.get(c.id)?.action === 'Allow? Write a', 'the row says what the request asks', 5000);
      hook('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Write' });
      assert.equal(own(), 'Notification', "the session's own question");
      await until(() => store.get(c.id)?.status === 'waiting' && !store.get(c.id)?.viaAgents, 'the session itself waits', 5000);
      // the notification carries no tool: the row keeps what the request asked
      assert.equal(store.get(c.id)?.action, 'Allow? Write a', 'the line of the permission request outlives its notification');
      assert.match(String(provider.getTreeItem(provider.sessionNode(c.id)).description), /^Allow\? Write a/);
      // an MCP tool: Claude Code's notification names it as it shows it ("Click"), the row keeps its server
      hook('PermissionRequest', { tool_name: 'mcp__chrome-devtools__click', tool_input: { uid: '1_2' } });
      await until(() => store.get(c.id)?.event?.event === 'PermissionRequest' && store.get(c.id)?.action === 'Allow? chrome-devtools: click', 'the MCP request is read', 5000);
      hook('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Click' });
      await until(() => store.get(c.id)?.event?.event === 'Notification', 'its notification is read', 5000);
      assert.equal(store.get(c.id)?.action, 'Allow? chrome-devtools: click', 'not "Allow? Click"');
      assert.match(String(provider.getTreeItem(provider.sessionNode(c.id)).description), /^Allow\? chrome-devtools: click/);
      await rmTree(path.join(stateDir, `${c.id}.agents`));
      await rmTree(path.join(projDir, c.id));
      writeAtomic(sessionFile, JSON.stringify({ session_id: c.id, cwd: '/x', hook_event_name: 'Stop' }), Date.now() + 1000);
      await until(() => store.get(c.id)?.status !== 'waiting', 'session C finished again', 5000);
      assert.equal(store.get(c.id)?.action, undefined, 'a finished session shows no tool');
      step("a sub-agent's permission notification is kept out of the session's file by the hook");
    }

    // a new agent shows at once, before its first hook event (watched sub-agent folder)
    {
      const sa = byTitle('Session A')!;
      const sub = path.join(path.dirname(sa.event!.transcriptPath!), sa.id, 'subagents');
      const t0 = Date.now();
      fs.writeFileSync(path.join(sub, 'agent-ag3.jsonl'), '{}\n');
      fs.writeFileSync(path.join(sub, 'agent-ag3.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Just started', requestShape: 'background' }));
      await until(() => store.get(sa.id)?.agents.some((x) => x.id === 'ag3'), 'a new agent without hook events', 5000);
      step(`a new sub-agent shows without waiting for its first hook event (${Date.now() - t0} ms)`);
      // Session A is top-level: its first agent redraws the whole tree. VS Code's reveal below
      // fails ("Data tree node not found") while that redraw is still under way — let it finish.
      await sleep(800);
    }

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
    await revealAfterRedraw(api.view, provider.sessionNode(b.id), { select: true, focus: false }); // like "go to next": expands Work and Sub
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
    if (process.platform === 'win32') assert.match(r, /✓ The hook runs on this machine — Git Bash \(default folder: C:\\Program Files\\Git\\bin\\bash\.exe\), \d+ ms/);
    else assert.match(r, /✓ The hook runs on this machine — sh, \d+ ms/);
    assert.match(r, /· Last hook event .* — Stop/, 'newest event = the Stop written by the watcher step');
    assert.match(r, /✓ Transcripts: .* — \d+ sessions, \d+ with a title/);
    assert.match(r, /· Sessions in the tree: \d+ — \d+ working, \d+ waiting, \d+ finished/);
    for (const v of store.all()) assert.ok(!r.includes(v.title), `no session titles in the report (${v.title})`);
    assert.ok(report.problems >= 1 && report.warnings >= 1);
    assert.equal(vscode.window.activeTextEditor?.document.uri.scheme, 'session-tree', 'report opened in a tab');
    assert.equal(vscode.window.activeTextEditor?.document.getText(), r);
    step('check setup report');

    // the second line under each session (sessionTree.showSecondLine): off by default; on, every
    // session outside "Older" has it as its first child, and a change of it redraws only that row
    {
      const cfg = () => vscode.workspace.getConfiguration('sessionTree');
      const Expanded = vscode.TreeItemCollapsibleState.Expanded;
      const lineOpts = () => ({
        showActivity: cfg().get<boolean>('showSessionActivity', true),
        showConversation: cfg().get<boolean>('showConversationInTooltip', true),
        reduceMotion: vscode.workspace.getConfiguration('workbench').get<string>('reduceMotion') === 'on',
      });
      const lineItem = (id: string) => provider.getTreeItem(provider.lineNode(id));
      const iconColor = (item: vscode.TreeItem) => ((item.iconPath as vscode.ThemeIcon | undefined)?.color as { id?: string } | undefined)?.id;
      const sessionRows = () => walk(provider).filter((t) => t.node.kind === 'session') as { node: { kind: 'session'; id: string }; item: vscode.TreeItem }[];
      const olderIds = () => new Set(provider.getChildren({ kind: 'older' }).flatMap((n) => (n.kind === 'session' ? [n.id] : [])));
      const s = byTitle('Session S')!;
      const brandNew = byTitle('Brand new')!;
      const projDir = path.dirname(byTitle('Session A')!.event!.transcriptPath!);
      const treeEvents: (Node | Node[] | undefined | void)[] = [];
      const listener = provider.onDidChangeTreeData((e) => treeEvents.push(e));
      const firedFor = (n: Node) => treeEvents.some((e) => Array.isArray(e) && e.includes(n));

      assert.equal(cfg().get('showSecondLine'), false, 'off by default');
      assert.equal(provider.secondLineOn, false);
      assert.ok(!walk(provider).some((t) => t.node.kind === 'line'), 'no line rows while off');
      assert.equal(provider.getTreeItem(provider.sessionNode(b.id)).description, 'Allow? Bash · Testing');

      // a selected session row: every row gets another id with the line, the selection comes back
      const cNode = provider.sessionNode(c.id);
      await api.view.reveal(cNode, { select: true, focus: false });
      await until(() => api.view.selection.length === 1 && api.view.selection[0] === cNode, 'Session C selected');
      await vscode.commands.executeCommand('sessionTree.showSecondLine');
      assert.equal(cfg().inspect('showSecondLine')?.globalValue, true, 'turned on in the user settings');
      await until(() => provider.secondLineOn, 'the tree has the line');
      assert.equal(treeEvents.filter((e) => e === undefined).length, 1, 'turning it on: one full refresh');
      await sleep(800); // let VS Code finish the whole redraw
      await until(() => api.view.selection.length === 1 && api.view.selection[0] === cNode, 'Session C still selected', 5000);
      const older = olderIds();
      assert.ok(older.has(d.id), 'Session D is under "Older"');
      let withLine = 0;
      for (const t of sessionRows()) {
        const v = store.get(t.node.id)!;
        const kids = provider.getChildren(t.node);
        if (older.has(v.id) || v.status === 'idle') {
          assert.ok(!kids.some((k) => k.kind === 'line'), `${v.title}: no line ${older.has(v.id) ? 'under "Older"' : 'when quiet'}`);
          assert.ok(t.item.id === `s:${v.id}` || t.item.id === `s:${v.id}:agents`, `${v.title}: the row as before`);
          continue;
        }
        assert.equal(kids[0], provider.lineNode(v.id), `${v.title}: the line is the first child, before sub-agents`);
        assert.equal(kids.filter((k) => k.kind === 'line').length, 1);
        assert.equal(kids.length, 1 + v.agents.length);
        assert.equal(t.item.collapsibleState, Expanded, `${v.title}: open by default`);
        assert.equal(t.item.id, `s:${v.id}:line`);
        assert.equal(t.item.description, v.label?.name ?? '', `${v.title}: only the label next to the title`);
        const li = lineItem(v.id);
        assert.equal(li.label, secondLine(v, lineOpts()).text, v.title);
        assert.ok(li.iconPath instanceof vscode.ThemeIcon, `${v.title}: every line has an icon (rows at one level indent alike)`);
        assert.equal(li.description, undefined);
        assert.equal(li.collapsibleState, vscode.TreeItemCollapsibleState.None);
        assert.equal(provider.getParent(kids[0]), t.node);
        withLine++;
      }
      assert.ok(withLine >= 4, `sessions with a line: ${withLine}`);
      const bLine = lineItem(b.id);
      assert.deepEqual([bLine.label, iconId(bLine), iconColor(bLine)], ['Allow? Bash', 'key', 'charts.orange'], 'waiting: what it asks, in orange');
      assert.equal(provider.getTreeItem(provider.sessionNode(b.id)).description, 'Testing', 'the action moved to the line');
      assert.deepEqual([lineItem(s.id).label, iconId(lineItem(s.id)), iconColor(lineItem(s.id))], ['Bash', 'terminal', undefined], 'no signal: what it was doing');
      const cLine = lineItem(c.id);
      assert.equal(store.get(c.id)?.status, 'done', 'Session C: finished, not seen');
      assert.deepEqual([cLine.label, iconId(cLine), iconColor(cLine)], ['You: hello', 'comment', 'disabledForeground'], 'finished, no reply yet: your prompt, dimmed');
      assert.equal(store.get(brandNew.id)?.status, 'idle');
      assert.ok(!provider.getChildren(provider.sessionNode(brandNew.id)).some((k) => k.kind === 'line'), 'quiet: no line');
      assert.equal(provider.getTreeItem(provider.sessionNode(brandNew.id)).id, `s:${brandNew.id}`);
      assert.equal(cLine.id, `l:${c.id}`);
      assert.equal(cLine.contextValue, 'line');
      assert.equal(cLine.command?.command, 'sessionTree.open');
      const tip = provider.resolveTreeItem(lineItem(b.id), provider.lineNode(b.id)).tooltip as vscode.MarkdownString;
      assert.equal(tip.value, 'Allow? Bash\n\nClick to open the session.');
      // the text always grey: a decoration of its own (the icon keeps its colour)
      for (const li of [bLine, cLine, lineItem(s.id)]) {
        assert.equal(li.resourceUri?.scheme, 'claude-session-line');
        assert.equal((decorations.provideFileDecoration(li.resourceUri!)?.color as { id?: string } | undefined)?.id, 'descriptionForeground');
        assert.equal(decorations.provideFileDecoration(li.resourceUri!)?.badge, undefined, 'no badge');
      }
      step('second line: on with the command, the first child of every session outside "Older", what it does / asks / answered');

      // A session that comes back to life gets the line and with it another row id; one that goes
      // quiet again loses it. VS Code drops the selection of such a row: it comes back.
      {
        const dNode = provider.sessionNode(d.id);
        const dSelected = () => api.view.selection.length === 1 && api.view.selection[0] === dNode;
        await api.view.reveal(dNode, { select: true, focus: false }); // opens "Older"
        await until(dSelected, 'Session D selected under "Older"');
        assert.equal(provider.getTreeItem(dNode).id, `s:${d.id}`);
        model.placeSession(store.state, d.id, work);
        store.commit();
        assert.equal(provider.getTreeItem(dNode).id, `s:${d.id}`, 'out of "Older" but quiet: no line, the same row');
        await sleep(800);
        await until(dSelected, 'Session D still selected in its folder', 5000);
        const dFile = path.join(stateDir, `${d.id}.json`);
        writeAtomic(dFile, JSON.stringify({ session_id: d.id, cwd: '/x', hook_event_name: 'UserPromptSubmit' }));
        await until(() => store.get(d.id)?.status === 'running' && provider.getTreeItem(dNode).id === `s:${d.id}:line`, 'Session D works: the row with the line', 5000);
        assert.equal(provider.getChildren(dNode)[0], provider.lineNode(d.id));
        await sleep(800); // its folder is drawn again
        await until(dSelected, 'Session D still selected, working', 5000);
        writeAtomic(dFile, JSON.stringify({ session_id: d.id, cwd: '/x', hook_event_name: 'Stop' }));
        await until(() => store.get(d.id)?.status === 'done', 'Session D finished, not seen: still the line', 5000);
        assert.equal(provider.getTreeItem(dNode).id, `s:${d.id}:line`);
        store.markSeen([d.id]);
        await until(() => store.get(d.id)?.status === 'idle' && provider.getTreeItem(dNode).id === `s:${d.id}`, 'Session D seen, quiet: the row without the line', 5000);
        await sleep(800);
        await until(dSelected, 'Session D still selected, quiet again', 5000);
        model.placeSession(store.state, d.id, null);
        store.commit();
        await sleep(800);
        await api.view.reveal(cNode, { select: true, focus: false });
        await until(() => api.view.selection.length === 1 && api.view.selection[0] === cNode, 'Session C selected again');
      }
      step('second line: a session that comes back to life or goes quiet keeps its selection (its row id changes)');

      // a click on the line opens its session; a drop onto it is a drop onto its session; it is not dragged
      const opened: string[] = [];
      api.setOpener(async (id) => {
        opened.push(id);
      });
      await vscode.commands.executeCommand(cLine.command!.command, ...(cLine.command!.arguments ?? []));
      assert.deepEqual(opened, [c.id], 'the line opens its session');
      const dt = new vscode.DataTransfer();
      provider.handleDrag([provider.sessionNode(c.id), provider.lineNode(b.id)], dt);
      assert.deepEqual(dt.get('application/vnd.code.tree.sessiontree.view')?.value, [provider.sessionNode(c.id)], 'a line is not dragged along');
      provider.handleDrop(provider.lineNode(b.id), dt);
      assert.equal(store.get(c.id)?.folderId, sub, "dropped onto B's line: into B's folder, as onto B");
      model.placeSession(store.state, c.id, null);
      store.commit();
      await sleep(800);
      step('second line: a click opens the session, a drop onto it goes to its session');

      // a working session: "Thinking…" right after the prompt (still when motion is reduced), then
      // its tool; a new tool redraws the line row only — not the session row, not the whole tree
      const sFile = path.join(stateDir, `${s.id}.json`);
      const sEvent = (extra: Record<string, unknown>) =>
        writeAtomic(sFile, JSON.stringify({ session_id: s.id, transcript_path: path.join(projDir, `${s.id}.jsonl`), cwd: '/x', hook_event_name: 'PreToolUse', ...extra }));
      sEvent({ hook_event_name: 'UserPromptSubmit' });
      await until(() => store.get(s.id)?.status === 'running' && lineItem(s.id).label === 'Thinking…', 'thinking', 5000);
      assert.equal(iconId(lineItem(s.id)), 'loading~spin');
      await vscode.workspace.getConfiguration('workbench').update('reduceMotion', 'on', vscode.ConfigurationTarget.Global);
      await until(() => iconId(lineItem(s.id)) === 'ellipsis', 'reduced motion: a still icon', 5000);
      await vscode.workspace.getConfiguration('workbench').update('reduceMotion', undefined, vscode.ConfigurationTarget.Global);
      await until(() => iconId(lineItem(s.id)) === 'loading~spin', 'spinning again', 5000);
      for (let attempt = 0; ; attempt++) {
        sEvent({ tool_name: 'Edit', tool_input: { file_path: '/x/src/one.ts' } });
        await until(() => lineItem(s.id).label === 'Edit one.ts', 'the tool on the line', 5000);
        assert.equal(iconId(lineItem(s.id)), 'edit');
        await sleep(500);
        const sortWindow = Math.floor(store.get(s.id)!.lastActivity / 600_000);
        treeEvents.length = 0;
        sEvent({ tool_name: 'Edit', tool_input: { file_path: '/x/src/two.ts' } });
        await until(() => lineItem(s.id).label === 'Edit two.ts', 'the next tool on the line', 5000);
        await sleep(300);
        // the order of sessions is kept within 10-minute windows: crossing one may re-sort the tree
        if (Math.floor(store.get(s.id)!.lastActivity / 600_000) !== sortWindow && attempt < 2) continue;
        assert.ok(treeEvents.length > 0, 'tree notified');
        assert.ok(treeEvents.every((e) => Array.isArray(e)), 'no full refresh');
        assert.ok(firedFor(provider.lineNode(s.id)), 'the line row redrawn');
        assert.ok(!firedFor(provider.sessionNode(s.id)), 'the session row not redrawn');
        break;
      }
      assert.equal(provider.getTreeItem(provider.sessionNode(s.id)).description, '', 'the session row stays as it was');
      step('second line: thinking, then the tool; a change of it redraws that line row only');

      // privacy settings apply to the line at once, and to the session rows' tooltips: VS Code keeps a
      // tooltip it has shown until its row is drawn again
      const tipOf = (id: string) => String((provider.resolveTreeItem(provider.getTreeItem(provider.sessionNode(id)), provider.sessionNode(id)).tooltip as vscode.MarkdownString).value);
      // Session C was opened by the click above (seen, so quiet: "Idle"); finished again, its line
      // shows where it stopped — the conversation text the setting hides
      assert.ok(!provider.getChildren(cNode).some((k) => k.kind === 'line'), 'seen, quiet: no line');
      writeAtomic(path.join(stateDir, `${c.id}.json`), JSON.stringify({ session_id: c.id, cwd: '/x', hook_event_name: 'Stop' }));
      await until(() => store.get(c.id)?.status === 'done' && lineItem(c.id).label === 'You: hello', 'Session C finished again, not seen: its prompt', 5000);
      assert.match(tipOf(c.id), /\*\*You:\*\*(<\/span>)? hello/);
      assert.match(tipOf(b.id), /\(PermissionRequest: Bash\)/);
      treeEvents.length = 0;
      await cfg().update('showConversationInTooltip', false, vscode.ConfigurationTarget.Global);
      await until(() => firedFor(provider.sessionNode(c.id)), 'the session row (its tooltip, its line) drawn again when the conversation is hidden', 5000);
      assert.deepEqual([lineItem(c.id).label, iconId(lineItem(c.id))], ['Finished', 'check'], 'no prompt, no reply');
      assert.ok(!tipOf(c.id).includes('hello'), 'nor in the tooltip');
      assert.ok(firedFor(provider.sessionNode(b.id)), 'every session row (each had a tooltip with the conversation)');
      assert.ok(!treeEvents.some((e) => e === undefined), 'no full refresh');
      await cfg().update('showConversationInTooltip', undefined, vscode.ConfigurationTarget.Global);
      await until(() => lineItem(c.id).label === 'You: hello', 'the prompt again', 5000);
      treeEvents.length = 0;
      await cfg().update('showSessionActivity', false, vscode.ConfigurationTarget.Global);
      await until(() => firedFor(provider.sessionNode(b.id)), 'the session row drawn again when what sessions do is hidden', 5000);
      assert.equal(lineItem(b.id).label, 'Waiting for you');
      assert.equal(lineItem(s.id).label, 'Thinking…');
      assert.ok(!tipOf(b.id).includes('Bash') && /\(PermissionRequest\)/.test(tipOf(b.id)), 'the tooltip names the event, not the tool');
      assert.ok(!treeEvents.some((e) => e === undefined), 'no full refresh');
      await cfg().update('showSessionActivity', undefined, vscode.ConfigurationTarget.Global);
      await until(() => lineItem(b.id).label === 'Allow? Bash', 'what it asks again', 5000);
      step('second line: showConversationInTooltip and showSessionActivity off hide its text at once, and the tooltips\' text');

      // collapsing a session row is remembered (apart from the tree state), also over a whole redraw
      await vscode.commands.executeCommand('sessionTree.view.focus');
      await vscode.commands.executeCommand('workbench.actions.treeView.sessionTree.view.collapseAll');
      await until(() => provider.isSessionCollapsed(s.id) && provider.isSessionCollapsed(c.id), 'collapsed session rows remembered');
      assert.equal(provider.getTreeItem(provider.sessionNode(s.id)).collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
      assert.ok(api.viewState.keys('s:').includes(sessionRowKey(s.id)));
      await api.view.reveal(provider.lineNode(c.id), { select: false, focus: false }); // opens Session C
      await until(() => !provider.isSessionCollapsed(c.id), 'Session C open again: forgotten (the default)');
      assert.equal(provider.getTreeItem(provider.sessionNode(c.id)).collapsibleState, Expanded);
      const storage = store.storageDir()!;
      store.writeCopy();
      const copy = fs.readFileSync(path.join(storage, 'tree.json'), 'utf8');
      assert.ok(!copy.includes(sessionRowKey(s.id)) && !(s.id in (JSON.parse(copy).collapsed ?? {})), 'not in the tree copy');
      assert.equal(store.state.collapsed[s.id], undefined, 'not in the tree state');
      api.viewState.setCollapsed(sessionRowKey('ffffffff-0000-4000-8000-000000000000'), true, false);
      provider.refreshChanged();
      assert.ok(!api.viewState.keys('s:').includes(sessionRowKey('ffffffff-0000-4000-8000-000000000000')), 'a session that is gone is forgotten');
      // the line off and on again: every row is drawn anew, VS Code takes its state from the tree
      await vscode.commands.executeCommand('sessionTree.hideSecondLine');
      await until(() => !provider.secondLineOn, 'off');
      await sleep(800);
      assert.ok(provider.isSessionCollapsed(s.id), 'still remembered while the line is off');
      await vscode.commands.executeCommand('sessionTree.showSecondLine');
      await until(() => provider.secondLineOn, 'on again');
      await sleep(800);
      const expanded: string[] = [];
      const onExpand = api.view.onDidExpandElement((e) => {
        if (e.element.kind === 'session') expanded.push(e.element.id);
      });
      await api.view.reveal(provider.lineNode(c.id), { select: false, focus: false });
      await sleep(600);
      assert.ok(!expanded.includes(c.id), 'Session C came up open');
      await api.view.reveal(provider.lineNode(s.id), { select: false, focus: false });
      await until(() => expanded.includes(s.id), 'Session S came up collapsed (revealing its line opened it)', 3000);
      onExpand.dispose();
      assert.ok(!provider.isSessionCollapsed(s.id), 'opened: remembered');
      // the folders collapsed above open again (the state round-trip below expects Work open)
      await api.view.reveal(provider.lineNode(b.id), { select: false, focus: false });
      await until(() => store.state.collapsed[work] === false, 'Work open again');
      step('second line: a collapsed session row is remembered (view state, not the tree), also after a whole redraw');

      // sub-agents get a second line too (sessionTree.showSubagentSecondLine, on by default): the row
      // keeps its name and kind, what it does or asks goes below; off — next to its name again
      {
        const cNode = provider.sessionNode(c.id);
        const projDir = path.dirname(byTitle('Session A')!.event!.transcriptPath!);
        const sub = path.join(projDir, c.id, 'subagents');
        const agentEvent = path.join(stateDir, `${c.id}.agents`, 'ln1.json');
        const event = (name: string, extra: Record<string, unknown> = {}) =>
          writeAtomic(agentEvent, JSON.stringify({ session_id: c.id, agent_id: 'ln1', agent_type: 'Explore', hook_event_name: name, ...extra }));
        fs.mkdirSync(sub, { recursive: true });
        fs.writeFileSync(path.join(sub, 'agent-ln1.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Fact-check the landing', requestShape: 'foreground' }));
        fs.writeFileSync(path.join(sub, 'agent-ln1.jsonl'), '{}\n');
        event('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls partials', description: 'Show landing partials' } });
        await until(() => store.get(c.id)?.agents.some((x) => x.id === 'ln1' && x.line === 'Show landing partials'), 'the sub-agent with its line', 5000);
        assert.equal(cfg().get('showSubagentSecondLine'), true, 'on by default');
        assert.ok(provider.agentLinesOn);
        const agent = provider.agentNode(c.id, 'ln1');
        const ai = provider.getTreeItem(agent);
        assert.deepEqual([ai.label, ai.description, ai.collapsibleState, ai.id], ['Fact-check the landing', 'Explore', Expanded, `a:${c.id}:ln1:line`], 'its kind only; open, under its own id');
        const kids = provider.getChildren(agent);
        assert.deepEqual(kids, [provider.alineNode(c.id, 'ln1')]);
        assert.equal(provider.getParent(kids[0]), agent);
        const al = () => provider.getTreeItem(provider.alineNode(c.id, 'ln1'));
        assert.deepEqual([al().label, iconId(al()), al().contextValue, al().command?.command], ['Show landing partials', 'terminal', 'line', 'sessionTree.open']);
        assert.equal(al().command?.arguments?.[0], cNode, 'a click opens its session');
        assert.equal(al().id, `al:${c.id}:ln1`);
        assert.equal((decorations.provideFileDecoration(al().resourceUri!)?.color as { id?: string } | undefined)?.id, 'descriptionForeground', 'grey too');
        const tip = provider.resolveTreeItem(al(), provider.alineNode(c.id, 'ln1')).tooltip as vscode.MarkdownString;
        assert.equal(tip.value, 'Show landing partials\n\nClick to open the session.');
        // it asks: the line says so, in orange
        event('PermissionRequest', { tool_name: 'Write', tool_input: { file_path: '/x/.env' } });
        await until(() => al().label === 'Allow? Write .env', 'the line asks', 5000);
        assert.deepEqual([iconId(al()), iconColor(al())], ['key', 'charts.orange']);
        assert.equal(provider.getTreeItem(agent).description, 'Explore', 'the row stays as it was');
        // off with the command: the action next to its name, no child
        await vscode.commands.executeCommand('sessionTree.hideSubagentSecondLine');
        assert.equal(cfg().inspect('showSubagentSecondLine')?.globalValue, false);
        await until(() => !provider.agentLinesOn, 'sub-agent lines off');
        assert.deepEqual(provider.getChildren(agent), []);
        const off = provider.getTreeItem(agent);
        assert.deepEqual([off.collapsibleState, off.id, off.description], [vscode.TreeItemCollapsibleState.None, `a:${c.id}:ln1`, 'Explore · Write .env']);
        assert.equal(provider.getChildren(cNode)[0], provider.lineNode(c.id), 'the session keeps its own line');
        await vscode.commands.executeCommand('sessionTree.showSubagentSecondLine');
        assert.equal(cfg().inspect('showSubagentSecondLine')?.globalValue, undefined, 'back to the default: no entry left in the user settings');
        await until(() => provider.agentLinesOn, 'on again');
        assert.deepEqual(provider.getChildren(agent), [provider.alineNode(c.id, 'ln1')]);
        // allowed and done: the line says what it did; the row's tooltip leaves that to the line
        // (the row is not drawn again when it changes, and VS Code keeps a tooltip until it is)
        event('PostToolUse', { tool_name: 'Write', tool_input: { file_path: '/x/.env' } });
        await until(() => al().label === 'Write .env', 'the line after the permission', 5000);
        const rowTip = provider.resolveTreeItem(provider.getTreeItem(agent), agent).tooltip as vscode.MarkdownString;
        assert.ok(!/Now:|Last:/.test(rowTip.value), rowTip.value);
        event('SubagentStop');
        await until(() => store.get(c.id)?.agents.find((x) => x.id === 'ln1')?.status === 'done', 'the sub-agent finished', 5000);
        await until(() => iconColor(al()) === 'disabledForeground', 'its line dimmed', 5000);
        assert.deepEqual([al().label, iconId(al())], ['Write .env', 'edit'], 'finished: what it did last (the stop took the place of that event in its file)');
        await rmTree(path.join(stateDir, `${c.id}.agents`));
        fs.rmSync(path.join(sub, 'agent-ln1.meta.json'), { force: true });
        fs.rmSync(path.join(sub, 'agent-ln1.jsonl'), { force: true });
        await until(() => !store.get(c.id)?.agents.some((x) => x.id === 'ln1'), 'the sub-agent gone', 10_000);
        await sleep(800);
        step('second line under sub-agents: its kind on the row, what it does or asks below; off and on with the commands');
      }

      // off again: the tree as before; set in the workspace, the command changes it there
      await vscode.commands.executeCommand('sessionTree.hideSecondLine');
      assert.equal(cfg().inspect('showSecondLine')?.globalValue, undefined, 'back to the default: no entry left in the user settings');
      await until(() => !provider.secondLineOn, 'off');
      await sleep(800);
      assert.ok(!walk(provider).some((t) => t.node.kind === 'line'), 'no line rows');
      for (const t of sessionRows()) {
        const v = store.get(t.node.id)!;
        assert.equal(t.item.description, [v.action, v.label?.name].filter(Boolean).join(' · '), v.title);
        assert.ok(t.item.id === `s:${v.id}` || t.item.id === `s:${v.id}:agents`, `${v.title}: ${t.item.id}`);
        assert.equal(t.item.collapsibleState, v.agents.length ? Expanded : vscode.TreeItemCollapsibleState.None, v.title);
      }
      assert.equal(provider.getTreeItem(provider.sessionNode(b.id)).description, 'Allow? Bash · Testing');
      assert.equal(provider.getTreeItem(provider.sessionNode(s.id)).description, 'Edit two.ts');
      await cfg().update('showSecondLine', true, vscode.ConfigurationTarget.Workspace);
      await until(() => provider.secondLineOn, 'on from the workspace settings');
      await vscode.commands.executeCommand('sessionTree.hideSecondLine');
      assert.equal(cfg().inspect('showSecondLine')?.workspaceValue, false, 'turned off where it is set (the workspace wins over the user)');
      await until(() => !provider.secondLineOn, 'off');
      await cfg().update('showSecondLine', undefined, vscode.ConfigurationTarget.Workspace);
      listener.dispose();
      writeAtomic(sFile, JSON.stringify({ session_id: s.id, cwd: '/x', hook_event_name: 'Stop' }));
      await until(() => store.get(s.id)?.status === 'done', 'Session S done', 5000);
      step('second line: off — the rows as before; the command changes the setting where it is set');
      store.markSeen([c.id]); // back to how the next steps know it: seen, quiet
      await until(() => store.get(c.id)?.status === 'idle', 'Session C seen again', 5000);
    }

    // all projects (sessionTree.showAllProjects): off by default — the tree as before; on, one row
    // per project: this window's first (its tree as before), then the others alphabetically,
    // collapsed, read-only, without "Older"; a session of another project opens in its window
    {
      const cfg = () => vscode.workspace.getConfiguration('sessionTree');
      const hub = api.hub;
      assert.ok(hub.root && hub.projectsDir && hub.requestsDir, 'globalStorage on disk');
      const claudeDir = process.env.CLAUDE_CONFIG_DIR!;
      const wsPath = vscode.workspace.workspaceFolders![0].uri.fsPath;
      const now = Date.now();
      const xid = (n: number) => `bbbbbbbb-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
      /** A project next to the workspace: its folder, its transcripts, the hook's state files. */
      const otherProject = (name: string, sessions: { n: number; title: string; ago: number; event?: string; tool?: string }[]) => {
        const cwd = path.join(path.dirname(wsPath), name);
        fs.mkdirSync(cwd, { recursive: true });
        const dir = path.join(claudeDir, 'projects', encodeProjectPath(cwd));
        fs.mkdirSync(dir, { recursive: true });
        for (const s of sessions) {
          const tp = path.join(dir, `${xid(s.n)}.jsonl`);
          const ts = new Date(now - s.ago).toISOString();
          const rows = [
            { type: 'user', cwd, timestamp: ts, sessionId: xid(s.n), message: { role: 'user', content: 'go on' } },
            { type: 'ai-title', aiTitle: s.title, sessionId: xid(s.n) },
          ];
          writeAtomic(tp, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', now - s.ago);
          if (s.event) writeAtomic(path.join(stateDir, `${xid(s.n)}.json`), JSON.stringify({ session_id: xid(s.n), transcript_path: tp, cwd, hook_event_name: s.event, tool_name: s.tool }), now - Math.min(s.ago, 20_000));
        }
        return { cwd, dir };
      };
      const billing = otherProject('billing-service', [
        { n: 1, title: 'Fix invoices', ago: 60_000, event: 'PermissionRequest', tool: 'Bash' },
        { n: 2, title: 'Old idea', ago: 30 * 24 * 3600_000 },
        { n: 3, title: 'Refactor ledger', ago: 60_000, event: 'PreToolUse', tool: 'Bash' },
        { n: 4, title: 'Archived plan', ago: 30 * 24 * 3600_000 },
      ]);
      otherProject('docs-site', [{ n: 5, title: 'Write the guide', ago: 3 * 3600_000 }]);
      otherProject('api-gateway', [{ n: 6, title: 'Rate limits', ago: 2 * 3600_000, event: 'Stop' }]);
      otherProject('legacy-tool', [{ n: 7, title: 'Long ago', ago: 40 * 24 * 3600_000 }]);
      // billing-service was open in a window of this version: its folders, labels and "seen" are published
      const billingKey = folderProjectKey(billing.cwd);
      const billingState = model.emptyState();
      billingState.folders.fbugs = { name: 'Bugs', parent: null, color: 'red' };
      billingState.placement[xid(1)] = 'fbugs';
      billingState.placement[xid(4)] = 'fbugs';
      model.addLabel(billingState, 'In review', 'pink');
      model.setLabel(billingState, xid(1), billingState.labelDefs[0].id);
      writePrivate(
        path.join(hub.projectsDir!, `${hashKey(billingKey)}.json`),
        JSON.stringify({ v: 1, key: billingKey, name: 'billing-service', folders: [vscode.Uri.file(billing.cwd).toString()], paths: [billing.cwd], dirs: [path.basename(billing.dir)], state: billingState, at: now }),
      );
      store.refresh();

      // off: nothing else is read, the tree is as before
      assert.equal(cfg().get('showAllProjects'), false, 'off by default');
      assert.deepEqual(store.others(), []);
      assert.ok(!provider.getChildren().some((n) => n.kind === 'project'), 'no project rows');
      assert.equal(store.lookup(xid(1)), undefined);
      assert.ok(!fs.readdirSync(hub.projectsDir!).includes(`${store.ownProject!.hash}.json`), 'nothing published while off');
      assert.deepEqual(hub.activity, { watchers: 0, timer: false }, 'nothing watched, no timer while off');
      const countsOff = store.counts();
      const rootOff = provider.getChildren();
      // sessions opened here and windows shown: recorded (they would open real ones)
      const opened: string[] = [];
      const windows: string[] = [];
      api.setOpener(async (id) => {
        opened.push(id);
      });
      api.setWindowOpener(async (uri) => {
        windows.push(uri.toString());
      });
      // a request for this window's project that waits while the mode is off: taken once it is on
      writeRequest(hub.requestsDir!, store.ownProject!.key, c.id, Date.now());

      // on with the command: one full refresh, this window's project first, then the others alphabetically;
      // a selected session row (it gets a new parent) is selected again
      const cNode = provider.sessionNode(c.id);
      const cSelected = () => api.view.selection.length === 1 && api.view.selection[0] === cNode;
      await vscode.commands.executeCommand('sessionTree.view.focus');
      await api.view.reveal(cNode, { select: true, focus: false });
      await until(cSelected, 'Session C selected');
      const treeEvents: (Node | Node[] | undefined | void)[] = [];
      const listener = provider.onDidChangeTreeData((e) => treeEvents.push(e));
      await vscode.commands.executeCommand('sessionTree.showAllProjects');
      assert.equal(cfg().inspect('showAllProjects')?.globalValue, true, 'turned on in the user settings');
      await until(() => provider.allProjectsOn, 'all projects in the tree');
      await sleep(800);
      assert.equal(treeEvents.filter((e) => e === undefined).length, 1, 'turning it on: one full refresh');
      await until(cSelected, 'Session C still selected under its project', 5000);
      assert.deepEqual(hub.activity, { watchers: 2, timer: true }, 'on: the shared folders are watched');
      await until(() => opened.includes(c.id), 'the request that waited is taken when the mode is turned on', 5000);
      opened.length = 0;
      const own = provider.ownProjectNode()!;
      const root = provider.getChildren();
      assert.deepEqual(root.map((n) => n.kind), ['setup', 'project', 'project', 'project', 'project'], 'the setup row stays on top');
      assert.equal(root[1], own);
      const names = root.slice(1).map((n) => String(provider.getTreeItem(n).label));
      assert.deepEqual(names, [vscode.workspace.name, 'api-gateway', 'billing-service', 'docs-site'], 'own first, then alphabetical; legacy-tool is quiet: not listed');
      assert.deepEqual(provider.getChildren(own), rootOff.filter((n) => n.kind !== 'setup'), "this window's tree, as before");
      const ownItem = provider.getTreeItem(own);
      assert.equal(ownItem.collapsibleState, vscode.TreeItemCollapsibleState.Expanded, 'own: open');
      assert.equal(ownItem.contextValue, 'project');
      assert.equal(iconId(ownItem), 'root-folder-opened');
      assert.equal(ownItem.id, `p:${store.ownProject!.hash}`);
      assert.ok(!String(ownItem.description).includes('this window'), 'no extra text');
      const billingNode = provider.projectNode(billingKey);
      const bItem = provider.getTreeItem(billingNode);
      assert.equal(bItem.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed, 'others: closed');
      assert.equal(bItem.contextValue, 'otherProject');
      assert.equal(bItem.description, '1 waiting · 1 working');
      assert.equal(iconFile(bItem), 'waiting-dark.svg', 'closed: the most urgent state inside');
      assert.equal(provider.getTreeItem(root[1]).description, provider.getTreeItem(own).description);
      step('all projects: off — nothing read; on with the command — one full refresh, own project first and open, the others alphabetical and closed');

      // inside another project: its folders, labels and statuses 1:1, read-only, without "Older"
      const bKids = provider.getChildren(billingNode);
      assert.deepEqual(bKids.map((n) => n.kind), ['xfolder', 'xsession']);
      const bugs = bKids[0];
      const bugsItem = provider.getTreeItem(bugs);
      assert.equal(bugsItem.label, 'Bugs');
      assert.equal(bugsItem.contextValue, 'otherFolder');
      assert.equal(iconFile(bugsItem), 'red-opened-dark.svg', 'its colour');
      assert.match(bugsItem.id!, /^p:[0-9a-f]{16}\/f:fbugs$/, 'ids of another project start with its hash');
      assert.equal(bugsItem.description, '1 waiting');
      assert.equal((decorations.provideFileDecoration(bugsItem.resourceUri!)?.color as { id?: string } | undefined)?.id, 'sessionTree.color.red');
      const inBugs = provider.getChildren(bugs);
      assert.deepEqual(inBugs.map((n) => n.kind === 'xsession' && store.lookup(n.id)?.title), ['Fix invoices', 'Archived plan'], 'a folder shows all its sessions, old ones too');
      const x1 = inBugs[0];
      const x1Item = provider.getTreeItem(x1);
      assert.equal(x1Item.contextValue, 'otherSession');
      assert.equal(x1Item.description, 'Allow? Bash · In review', 'what it asks, its label');
      assert.equal(iconFile(x1Item), 'waiting-dark.svg');
      assert.equal(x1Item.command?.command, 'sessionTree.open');
      assert.equal(decorations.provideFileDecoration(sessionUri(xid(1)))?.tooltip, 'In review', 'label colour and time badge as here');
      assert.deepEqual(provider.getChildren(bKids[1]), [], 'no second line while it is off');
      assert.equal(store.lookup(xid(3))?.status, 'running');
      assert.ok(!walk(provider, billingNode).some((t) => t.node.kind === 'older' || (t.node.kind === 'xsession' && t.node.id === xid(2))), 'no "Older": its old loose session is not shown');
      assert.equal(provider.getParent(x1), bugs);
      assert.equal(provider.getParent(bugs), billingNode);
      assert.equal(provider.getParent(billingNode), undefined);
      assert.equal(provider.getParent(provider.sessionNode(c.id)), own, "this window's top-level rows hang under its project");
      // read-only: not dragged, nothing dropped onto it
      const dtx = new vscode.DataTransfer();
      provider.handleDrag([x1, bugs, billingNode], dtx);
      assert.equal(dtx.get('application/vnd.code.tree.sessiontree.view'), undefined, 'nothing of another project is dragged');
      // (a session and a folder that are not at the top level: a drop that did anything would move them there)
      const before = JSON.stringify(store.state);
      assert.equal(store.get(b.id)?.folderId, sub);
      assert.equal(store.state.folders[sub].parent, work);
      const dtNested = new vscode.DataTransfer();
      provider.handleDrag([provider.sessionNode(b.id), provider.folderNode(sub)], dtNested);
      for (const target of [bugs, x1, billingNode, provider.getChildren(x1)[0] ?? x1]) provider.handleDrop(target, dtNested);
      assert.equal(JSON.stringify(store.state), before, 'dropping onto another project changes nothing');
      const dto = new vscode.DataTransfer();
      model.placeSession(store.state, c.id, work);
      store.commit();
      provider.handleDrag([provider.sessionNode(c.id)], dto);
      provider.handleDrop(own, dto);
      assert.equal(store.get(c.id)?.folderId, undefined, 'dropping onto this window\'s project row: the top level');
      // counters and the badge cover the whole tree
      assert.deepEqual(store.counts(), { ...countsOff, running: countsOff.running + 1, waiting: countsOff.waiting + 1 });
      assert.equal(api.view.badge?.value, store.counts().waiting + store.counts().done);
      step('all projects: another project 1:1 (folders, colours, labels, statuses), read-only, without "Older"; counters cover it');

      // what this window publishes for the others
      const ownFile = path.join(hub.projectsDir!, `${store.ownProject!.hash}.json`);
      await until(() => fs.existsSync(ownFile), 'this window published', 5000);
      const published = readPublished(ownFile)!;
      assert.equal(published.key, store.ownProject!.key);
      assert.equal(published.pid, process.pid, 'open here: requests are taken');
      assert.deepEqual(published.dirs, store.transcriptDirs.map((d) => path.basename(d)));
      assert.ok(published.state.folders[work], 'its folders');
      if (process.platform !== 'win32') assert.equal(fs.statSync(ownFile).mode & 0o777, 0o600, 'readable only by the user');
      // written again after each change here
      model.placeSession(store.state, c.id, work);
      store.commit();
      await until(() => readPublished(ownFile)?.state.placement[c.id] === work, 'a move published for the others', 5000);
      model.placeSession(store.state, c.id, null);
      store.commit();
      await until(() => readPublished(ownFile)?.state.placement[c.id] === undefined, 'and the move back', 5000);
      step('all projects: this window publishes its project (folders, labels, seen, transcript folders) for the other windows, after each change');

      // a change billing-service's window publishes shows here; its folder "Bugs" stays as it was drawn here
      // (VS Code keeps the state of a row it has drawn): what billing-service's window did to it does not change its icon
      {
        const billingFile = path.join(hub.projectsDir!, `${hashKey(billingKey)}.json`);
        const original = fs.readFileSync(billingFile, 'utf8');
        const changed = model.normalize(JSON.parse(original).state);
        changed.folders.fdocs = { name: 'Docs', parent: null };
        changed.collapsed.fbugs = true;
        model.setLabel(changed, xid(3), model.addLabel(changed, 'Testing', 'yellow').id);
        changed.hidden[xid(4)] = Date.now(); // "Archived plan" (in Bugs) hidden in its window
        writePrivate(billingFile, JSON.stringify({ ...JSON.parse(original), state: changed, at: Date.now() }));
        await until(() => provider.getChildren(billingNode).some((n) => n.kind === 'xfolder' && n.id === 'fdocs'), "its window's new folder in the tree", 5000);
        assert.equal(store.lookup(xid(3))?.label?.name, 'Testing', 'and its new label');
        assert.equal(store.lookup(xid(4)), undefined, 'a session hidden in its window is not shown here');
        assert.deepEqual(provider.getChildren(bugs).map((n) => n.kind === 'xsession' && store.lookup(n.id)?.title), ['Fix invoices']);
        assert.equal(store.other(billingKey)?.state.collapsed.fbugs, true);
        const bugsNow = provider.getTreeItem(bugs);
        assert.equal(bugsNow.collapsibleState, vscode.TreeItemCollapsibleState.Expanded, 'as drawn here');
        assert.equal(iconFile(bugsNow), 'red-opened-dark.svg', 'an open folder, not the state inside a closed one');
        assert.equal(provider.isOtherFolderCollapsed(billingKey, 'fbugs'), false);
        writePrivate(billingFile, original);
        await until(() => !provider.getChildren(billingNode).some((n) => n.kind === 'xfolder' && n.id === 'fdocs'), 'back as it was', 5000);
        assert.equal(store.lookup(xid(4))?.title, 'Archived plan', 'unhidden there: shown again');
      }
      step("all projects: a change another window publishes shows here; a folder of it keeps the state it was drawn with");

      // opening a session of another project: never here — a request for its window, its window to the front
      const requests = () => fs.readdirSync(hub.requestsDir!).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(fs.readFileSync(path.join(hub.requestsDir!, n), 'utf8')));
      const clearRequests = () => {
        for (const n of fs.readdirSync(hub.requestsDir!)) fs.rmSync(path.join(hub.requestsDir!, n), { force: true });
      };
      await vscode.commands.executeCommand(x1Item.command!.command, ...(x1Item.command!.arguments ?? []));
      assert.equal(opened.length, 0, 'not opened in this window');
      assert.deepEqual(windows, [vscode.Uri.file(billing.cwd).toString()], 'its window brought to the front (or opened)');
      assert.deepEqual(requests().map((r) => [r.project, r.session]), [[billingKey, xid(1)]], 'a request for its window');
      await sleep(600);
      assert.equal(requests().length, 1, 'not taken by this window');
      clearRequests();
      // a request for this window's project: taken at once, the session opened here
      writeRequest(hub.requestsDir!, store.ownProject!.key, c.id, Date.now());
      // (the folder is watched; the 20 s tick backs that up)
      await until(() => opened.includes(c.id), 'a request for this project is taken and opened', 25_000);
      assert.deepEqual(requests(), [], 'claimed and removed');
      assert.equal(api.provider.getTreeItem(provider.sessionNode(c.id)).command?.command, 'sessionTree.open');
      // The real opener, as in a window that has just opened for the request: Claude Code's command is
      // not there yet (it comes once Claude Code has started). It is waited for; the public link is
      // never used (it would go to the window in front, maybe the one that asked). The session is marked seen.
      {
        writeAtomic(path.join(stateDir, `${c.id}.json`), JSON.stringify({ session_id: c.id, cwd: '/x', hook_event_name: 'Stop' }));
        await until(() => store.get(c.id)?.status === 'done', 'Session C finished, not seen', 5000);
        const links: string[] = [];
        api.setLinkOpener(async (u) => {
          links.push(u.toString());
          return true;
        });
        api.setOpener(undefined);
        const viaClaude: string[] = [];
        let stub: vscode.Disposable | undefined;
        const later = setTimeout(() => {
          stub = vscode.commands.registerCommand('claude-vscode.primaryEditor.open', (id: string) => {
            viaClaude.push(id);
          });
        }, 1500);
        const asked = Date.now();
        writeRequest(hub.requestsDir!, store.ownProject!.key, c.id, asked);
        try {
          await until(() => requests().length === 0, 'taken at once', 5000);
          await until(() => viaClaude.includes(c.id), "opened through Claude Code's command once it is there", 15_000);
        } finally {
          clearTimeout(later);
          stub?.dispose();
          api.setLinkOpener(undefined);
          api.setOpener(async (id) => {
            opened.push(id);
          });
        }
        assert.deepEqual(links, [], 'never through the public link');
        assert.ok((store.state.seen[c.id] ?? 0) >= asked, 'marked seen');
        await until(() => store.get(c.id)?.status === 'idle', 'seen: no longer "finished"', 5000);
      }
      // the second line and a sub-agent row of another project's session open it in its window too
      await vscode.commands.executeCommand('sessionTree.showSecondLine');
      await until(() => provider.secondLineOn, 'second line on');
      const x3 = provider.xsessionNode(billingKey, xid(3));
      const x3Line = provider.getChildren(x3)[0];
      assert.equal(x3Line.kind, 'xline');
      const x3LineItem = provider.getTreeItem(x3Line);
      assert.deepEqual([x3LineItem.label, iconId(x3LineItem)], ['Bash', 'terminal'], 'the second line under another project\'s session');
      assert.match(x3LineItem.id!, /^p:[0-9a-f]{16}\/l:/);
      assert.match(provider.getTreeItem(x3).id!, /^p:[0-9a-f]{16}\/s:.*:line$/);
      windows.length = 0;
      await vscode.commands.executeCommand(x3LineItem.command!.command, ...(x3LineItem.command!.arguments ?? []));
      assert.deepEqual(opened, [c.id], 'still nothing of another project opened here');
      assert.deepEqual(requests().map((r) => r.session), [xid(3)]);
      clearRequests();
      await vscode.commands.executeCommand('sessionTree.hideSecondLine');
      await until(() => !provider.secondLineOn, 'second line off');
      // Copy Session ID works on another project's session; Set Label does nothing there
      await vscode.commands.executeCommand('sessionTree.copyId', x1);
      assert.equal(await vscode.env.clipboard.readText(), xid(1));
      step('all projects: a session of another project opens in its window (a request + vscode.openFolder), never here; a request for this project is taken');

      // go to next waiting covers the other projects; a jump there opens nothing here
      windows.length = 0;
      opened.length = 0;
      await vscode.commands.executeCommand('sessionTree.view.focus');
      await until(() => api.view.visible, 'view visible');
      for (let i = 0; i < 8 && !windows.length; i++) await vscode.commands.executeCommand('sessionTree.nextAttention');
      assert.ok(windows.length, 'reached the waiting session of another project');
      assert.ok(!opened.includes(xid(1)));
      assert.ok(requests().some((r) => r.session === xid(1) && r.project === billingKey));
      clearRequests();
      // the jump reveals the row without waiting for it: done once it is selected (VS Code opened billing-service)
      await until(() => api.view.selection.length === 1 && api.view.selection[0] === x1, 'the waiting session of billing-service selected by the jump', 5000);
      assert.equal(provider.isProjectCollapsed(billingNode), false, 'opened rows are remembered');
      await sleep(800); // the rows it opened are drawn again (VS Code sends those redraws 200 ms late)
      step('all projects: Go to Next Session Waiting for You reaches the other projects');

      // remembered per project: collapse all, then this window's project comes up closed after a redraw
      await vscode.commands.executeCommand('sessionTree.view.focus');
      await vscode.commands.executeCommand('workbench.actions.treeView.sessionTree.view.collapseAll');
      await until(() => provider.isProjectCollapsed(own), 'own project collapsed: remembered');
      assert.ok(api.viewState.keys('p:').includes(`p:${store.ownProject!.hash}`));
      assert.ok(!api.viewState.keys('p:').includes(`p:${hashKey(billingKey)}`), 'closed is the default of other projects: nothing kept');
      assert.equal(iconFile(provider.getTreeItem(own)), 'waiting-dark.svg', "closed: what is going on inside (Session B waits)");
      await revealAfterRedraw(api.view, provider.sessionNode(b.id), { select: false, focus: false }); // opens the project, Work and Sub
      await until(() => !provider.isProjectCollapsed(own) && store.state.collapsed[work] === false, 'open again');
      assert.ok(!api.viewState.keys('p:').includes(`p:${store.ownProject!.hash}`), 'back to the default: forgotten');
      step('all projects: a collapsed project is remembered (view state); reveal opens it');

      // a session of another project that starts now shows with its first hook event
      const late = otherProject('edge-proxy', [{ n: 8, title: 'Cache headers', ago: 1000, event: 'UserPromptSubmit' }]);
      await until(() => store.others().some((p) => p.name === 'edge-proxy'), 'a new project with a working session', 10_000);
      assert.equal(store.lookup(xid(8))?.status, 'running');
      assert.ok(late);
      step('all projects: a project that starts working is listed on its first hook event');

      // off again: the tree as before, the published file says "closed", nothing watched
      await api.view.reveal(cNode, { select: true, focus: false });
      await until(cSelected, 'Session C selected');
      treeEvents.length = 0;
      await vscode.commands.executeCommand('sessionTree.hideAllProjects');
      assert.equal(cfg().inspect('showAllProjects')?.globalValue, undefined, 'back to the default: no entry left in the user settings');
      await until(() => !provider.allProjectsOn, 'off');
      await sleep(800);
      assert.equal(treeEvents.filter((e) => e === undefined).length, 1, 'turning it off: one full refresh');
      await until(cSelected, 'Session C still selected at the top level', 5000);
      assert.deepEqual(provider.getChildren().map((n) => n.kind), rootOff.map((n) => n.kind));
      assert.ok(!provider.getChildren().some((n) => n.kind === 'project'));
      assert.deepEqual(store.others(), []);
      assert.deepEqual(store.counts(), countsOff);
      assert.equal(hub.enabled, false);
      assert.deepEqual(hub.activity, { watchers: 0, timer: false }, 'off: watchers closed, timer stopped');
      assert.equal(readPublished(ownFile)?.pid, undefined, 'the published file stays, without the pid: no window takes requests for it');
      assert.equal(provider.getParent(provider.sessionNode(c.id)), undefined);
      listener.dispose();
      step('all projects: off — the tree as before, the published file says "closed"');
    }

    // Mark as Unread / Mark as Read: a quiet session shows as finished, not seen yet — the green
    // check, the badge — until it is seen; a new hook event ends the mark
    {
      const iId = byTitle('Session I')!.id;
      const cNode = provider.sessionNode(c.id);
      const iNode = provider.sessionNode(iId);
      const bNode = provider.sessionNode(b.id);
      const badge = () => api.view.badge?.value ?? 0;
      assert.deepEqual([store.get(c.id)?.status, store.get(iId)?.status], ['idle', 'idle']);
      assert.equal(provider.getTreeItem(cNode).contextValue, 'sessionIdle', 'Mark as Unread on a quiet row');
      assert.equal(provider.getTreeItem(bNode).contextValue, 'session', 'none of the new commands on a waiting one');
      const counts = store.counts();
      const badgeBefore = badge();
      await vscode.commands.executeCommand('sessionTree.markUnread', cNode, [cNode, iNode, bNode]);
      assert.deepEqual([store.get(c.id)?.status, store.get(iId)?.status, store.get(b.id)?.status], ['done', 'done', 'waiting'], 'every selected quiet session; the waiting one as it was');
      assert.equal(iconFile(provider.getTreeItem(cNode)), 'done-dark.svg', 'the green check');
      assert.equal(provider.getTreeItem(cNode).contextValue, 'sessionDone', 'now Mark as Read');
      assert.deepEqual(store.counts(), { ...counts, done: counts.done + 2 });
      await until(() => badge() === badgeBefore + 2, 'the badge counts them', 3000);
      assert.ok(store.state.unread[c.id] && store.state.unread[iId], 'kept in the tree state');
      await vscode.commands.executeCommand('sessionTree.markRead', iNode);
      assert.equal(store.get(iId)?.status, 'idle');
      assert.equal(store.state.unread[iId], undefined);
      await until(() => badge() === badgeBefore + 1, 'the badge follows', 3000);
      // a new hook event: the mark goes, the normal rules alone decide
      await sleep(50);
      writeAtomic(path.join(stateDir, `${c.id}.json`), JSON.stringify({ session_id: c.id, cwd: '/x', hook_event_name: 'UserPromptSubmit' }));
      await until(() => store.get(c.id)?.status === 'running', 'Session C works again', 5000);
      assert.equal(store.state.unread[c.id], undefined, 'the mark is gone');
      writeAtomic(path.join(stateDir, `${c.id}.json`), JSON.stringify({ session_id: c.id, cwd: '/x', hook_event_name: 'Stop' }));
      await until(() => store.get(c.id)?.status === 'done', 'Session C finished', 5000);
      store.markSeen([c.id]);
      assert.equal(store.get(c.id)?.status, 'idle');
      await until(() => badge() === badgeBefore, 'the badge as before', 3000);
      step('Mark as Unread / Mark as Read: the green check and the badge; a new hook event ends the mark');
      // marked while its Claude tab is in front: it stays marked (the tree's change does not make it
      // seen); its tab becoming active again does. (A webview whose type has "claudeVSCodePanel" in it
      // is what the extension takes for a Claude tab; "seen" needs the window in front.)
      if (vscode.window.state.focused) {
        const panel = vscode.window.createWebviewPanel('claudeVSCodePanel', 'Session C', vscode.ViewColumn.One, {});
        try {
          await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === 'Session C', 'its tab in front', 5000);
          await sleep(300);
          await vscode.commands.executeCommand('sessionTree.markUnread', cNode);
          await sleep(800);
          assert.equal(store.get(c.id)?.status, 'done', 'marked with its tab in front: still finished, not seen yet');
          // a quick prompt in that tab, answered before the tree read it: only its Stop comes — the
          // mark is over though the session stays finished, and its tab in front makes it seen
          writeAtomic(path.join(stateDir, `${c.id}.json`), JSON.stringify({ session_id: c.id, cwd: '/x', hook_event_name: 'Stop' }));
          await until(() => store.get(c.id)?.status === 'idle', 'the mark over, its tab in front: seen', 5000);
          assert.equal(store.state.unread[c.id], undefined);
          await vscode.commands.executeCommand('sessionTree.markUnread', cNode);
          await sleep(800);
          assert.equal(store.get(c.id)?.status, 'done', 'marked again, its tab still in front');
          const doc = await vscode.workspace.openTextDocument({ content: 'another tab' });
          await vscode.window.showTextDocument(doc, { preview: false, viewColumn: vscode.ViewColumn.One });
          await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label !== 'Session C', 'another tab in front', 5000);
          await sleep(300);
          assert.equal(store.get(c.id)?.status, 'done');
          panel.reveal(vscode.ViewColumn.One);
          await until(() => store.get(c.id)?.status === 'idle', 'seen: its tab became active', 5000);
          assert.equal(store.state.unread[c.id], undefined);
        } finally {
          panel.dispose();
          await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
        }
        step('Mark as Unread: its Claude tab in front keeps the mark, until the mark ends (also with a Stop alone); the tab becoming active again makes it seen');
      } else step('(Mark as Unread and the Claude tab: skipped, the window is not in front)');
    }

    // The tree follows the Claude tab you switch to (sessionTree.revealActiveSession): its session's
    // row is selected — in a folder still collapsed too — and the tab keeps the focus; not on a change
    // of the tree with the same tab, not with the setting off, not for a tab whose title no session has.
    // (Tab events need the window in front, as "seen" does.)
    if (vscode.window.state.focused) {
      const view = api.view;
      const iId = byTitle('Session I')!.id;
      const [iNode, bNode, cNode] = [iId, b.id, c.id].map((x) => provider.sessionNode(x));
      const selected = (n: Node) => view.selection.length === 1 && view.selection[0] === n;
      const reveal = model.addFolder(store.state, 'Reveal', null);
      store.state.collapsed[reveal] = true; // drawn collapsed: VS Code applies it to a new row
      model.placeSession(store.state, iId, reveal);
      store.commit();
      await vscode.commands.executeCommand('sessionTree.view.focus');
      await until(() => view.visible, 'view visible');
      await revealAfterRedraw(view, cNode, { select: true, focus: false });
      await until(() => selected(cNode), 'another row selected first', 5000);
      const panels: vscode.WebviewPanel[] = [];
      const open = async (title: string) => {
        const p = vscode.window.createWebviewPanel('claudeVSCodePanel', title, vscode.ViewColumn.One, {});
        panels.push(p);
        await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === title, `its tab in front: ${title}`, 5000);
        return p;
      };
      try {
        const pI = await open('Session I');
        await until(() => selected(iNode), 'Session I selected, its collapsed folder opened', 5000);
        await until(() => !model.isCollapsed(store.state, reveal), 'the folder opened by the reveal', 3000);
        assert.equal(vscode.window.tabGroups.activeTabGroup.activeTab?.label, 'Session I', 'the tab stays in front');
        // a change of the tree with the same tab in front: the row picked meanwhile stays
        await revealAfterRedraw(view, cNode, { select: true, focus: false });
        await until(() => selected(cNode), 'Session C picked', 5000);
        model.setFolderColor(store.state, reveal, 'green');
        store.commit();
        await sleep(800);
        assert.ok(selected(cNode), 'not selected again on a change of the tree');
        const pB = await open('Session B');
        await until(() => selected(bNode), 'Session B selected', 5000);
        pI.reveal(vscode.ViewColumn.One);
        await until(() => selected(iNode), 'Session I selected again: its tab came to the front', 5000);
        // the setting off: nothing
        await vscode.workspace.getConfiguration('sessionTree').update('revealActiveSession', false, vscode.ConfigurationTarget.Global);
        pB.reveal(vscode.ViewColumn.One);
        await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === 'Session B', 'Session B in front', 5000);
        await sleep(800);
        assert.ok(selected(iNode), 'setting off: the selection stays');
        await vscode.workspace.getConfiguration('sessionTree').update('revealActiveSession', undefined, vscode.ConfigurationTarget.Global);
        // a tab of no session here
        await open('Session Nowhere');
        await sleep(800);
        assert.ok(selected(iNode), 'no session of that title: the selection stays');
      } finally {
        for (const p of panels) p.dispose();
        model.placeSession(store.state, iId, null);
        model.deleteFolder(store.state, reveal);
        store.commit();
      }
      step('the tree follows the Claude tab you switch to: its session selected (its folder opened), the tab keeps the focus; not on a change of the tree, with the setting off or for an unknown title');
    } else step('(the tree following the Claude tab: skipped, the window is not in front)');

    // A task a session started in the background that still runs: a row under the quiet session (its
    // status as it was), while Claude Code's process of the session runs; gone with that process, and
    // when the task's notification comes
    {
      const cNode = provider.sessionNode(c.id);
      assert.equal(store.get(c.id)?.status, 'idle');
      const transcript = path.join(path.dirname(byTitle('Session A')!.event!.transcriptPath!), `${c.id}.jsonl`);
      const registry = path.join(process.env.CLAUDE_CONFIG_DIR!, 'sessions');
      fs.mkdirSync(registry, { recursive: true });
      const entry = path.join(registry, `${process.pid}.json`);
      const proc = (pid: number) => JSON.stringify({ pid, sessionId: c.id, cwd: '/x', startedAt: Date.now() - 60_000, procStart: 'x', status: 'idle', updatedAt: Date.now() });
      fs.writeFileSync(entry, proc(process.pid));
      const at = new Date().toISOString();
      const counts = store.counts();
      fs.appendFileSync(
        transcript,
        [
          { type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_bgint1', name: 'Bash', input: { command: 'npm run dev', description: 'Start the dev server', run_in_background: true } }] } },
          { type: 'user', timestamp: at, toolUseResult: { stdout: '', stderr: '', interrupted: false, isImage: false, backgroundTaskId: 'bint1' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_bgint1', content: 'Running in the background' }] } },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
      );
      await until(() => store.get(c.id)?.backgroundTasks === 1, 'the task in the background (the transcript watcher)', 5000);
      assert.equal(store.get(c.id)?.status, 'idle', 'the session stays quiet');
      assert.deepEqual(store.counts(), counts, 'counted nowhere');
      const taskRow = () => provider.getChildren(cNode).find((n) => n.kind === 'agent');
      const row = await until(taskRow, 'its row', 3000);
      const item = provider.getTreeItem(row);
      assert.deepEqual([item.label, item.description], ['Start the dev server', 'in the background']);
      assert.equal(decorations.provideFileDecoration(agentUri(c.id, 'toolu_bgint1'))?.badge, '1m', 'how long it runs');
      const tip = provider.resolveTreeItem(provider.getTreeItem(cNode), cNode).tooltip as vscode.MarkdownString;
      assert.match(tip.value, /1 task in the background/);
      // the Stop that ends a turn lists what still runs (Claude Code 2.1.145): that list counts — a
      // task the transcript has not shown gets a row too, one the list leaves out has ended
      {
        const stateFile = path.join(stateDir, `${c.id}.json`);
        const stop = (tasks?: unknown[]) => writeAtomic(stateFile, JSON.stringify({ session_id: c.id, cwd: '/x', hook_event_name: 'Stop', last_assistant_message: 'Done.', ...(tasks ? { background_tasks: tasks } : {}) }));
        const labels = () => provider.getChildren(cNode).filter((n) => n.kind === 'agent').map((n) => provider.getTreeItem(n).label);
        stop([
          { id: 'bint1', type: 'shell', status: 'running', description: 'Start the dev server', command: 'npm run dev' },
          { id: 'bint2', type: 'monitor', status: 'running', description: 'Watch the build log' },
          { id: 'bint3', type: 'shell', status: 'completed', description: 'Over already', command: 'true' },
        ]);
        await until(() => store.get(c.id)?.backgroundTasks === 2, 'two tasks: the listed ones that run', 5000);
        assert.deepEqual(labels(), ['Start the dev server', 'Watch the build log']);
        assert.equal(decorations.provideFileDecoration(agentUri(c.id, 'toolu_bgint1'))?.badge, '1m', 'a task the transcript knows keeps its start');
        await sleep(50);
        stop([]);
        await until(() => store.get(c.id)?.backgroundTasks === undefined, 'none listed: none runs, whatever the transcript says', 5000);
        await sleep(50);
        stop(); // a Claude Code before the list: the transcript alone
        await until(() => store.get(c.id)?.backgroundTasks === 1, 'no list: the transcript', 5000);
        assert.deepEqual(labels(), ['Start the dev server']);
        store.markSeen([c.id]);
        await until(() => store.get(c.id)?.status === 'idle', 'Session C quiet again', 3000);
        // a turn stopped on an API error: Claude Code writes its error message, and no Stop comes
        await sleep(50);
        writeAtomic(stateFile, JSON.stringify({ session_id: c.id, cwd: '/x', hook_event_name: 'UserPromptSubmit' }));
        await until(() => store.get(c.id)?.status === 'running', 'Session C works', 5000);
        await sleep(50);
        fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), isApiErrorMessage: true, error: 'rate_limit', apiErrorStatus: 429, message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: rate limited' }] } }) + '\n');
        await until(() => store.get(c.id)?.status === 'done' && store.get(c.id)?.apiError === 'rate_limit', 'finished on the API error', 5000);
        const tipErr = provider.resolveTreeItem(provider.getTreeItem(cNode), cNode).tooltip as vscode.MarkdownString;
        assert.match(tipErr.value, /Stopped: usage or rate limit/);
        await sleep(50);
        stop();
        await until(() => store.get(c.id)?.event?.event === 'Stop' && store.get(c.id)?.apiError === undefined, 'a Stop after it: a plain finish', 5000);
        store.markSeen([c.id]);
        await until(() => store.get(c.id)?.status === 'idle', 'Session C quiet again', 5000);
      }
      // the process is gone (a file left behind by a killed one)
      fs.writeFileSync(entry, proc(2_147_483_000));
      store.refresh();
      await until(() => !taskRow() && store.get(c.id)?.backgroundTasks === undefined, 'no task: its process is gone', 3000);
      fs.writeFileSync(entry, proc(process.pid));
      store.refresh();
      await until(taskRow, 'its process runs again', 3000);
      // Claude Code's notification that it ended
      fs.appendFileSync(
        transcript,
        JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), origin: { kind: 'task-notification', producer: 'session-task' }, message: { role: 'user', content: '<task-notification><task-id>bint1</task-id><tool-use-id>toolu_bgint1</tool-use-id><status>completed</status></task-notification>' } }) + '\n',
      );
      await until(() => !taskRow() && store.get(c.id)?.backgroundTasks === undefined, 'gone with its notification', 5000);
      assert.equal(store.get(c.id)?.status, 'idle');
      await rmTree(registry);
      store.refresh();
      step('a task started in the background: a row under its quiet session while its process runs, its status as it was; after a Stop the tasks it lists (also one the transcript has not shown); gone with its process or its notification; a turn stopped on an API error finishes with its reason');
    }

    // Hide Session: under "Hidden" at the very bottom (a folder icon, collapsed), counted nowhere;
    // Unhide puts it back where it was; a hidden session that does something comes back by itself
    {
      const sId = byTitle('Session S')!.id;
      const iId = byTitle('Session I')!.id;
      const dId = byTitle('Session D')!.id;
      const [sNode, iNode, dNode, bNode] = [sId, iId, dId, b.id].map((x) => provider.sessionNode(x));
      assert.equal(store.get(sId)?.status, 'done', 'Session S finished, not seen yet');
      const dWhere = provider.getParent(dNode); // (its prompt in the second line's steps took it out of "Older")
      model.placeSession(store.state, iId, work);
      store.commit();
      const counts = store.counts();
      const badgeBefore = api.view.badge?.value ?? 0;
      assert.ok(!provider.getChildren().some((n) => n.kind === 'hidden'), 'no "Hidden" before');
      await vscode.commands.executeCommand('sessionTree.hideSession', sNode, [sNode, iNode, dNode, bNode]);
      assert.deepEqual([sId, iId, dId, b.id].map((x) => !!store.get(x)?.hidden), [true, true, true, false], 'not a waiting session');
      const root = provider.getChildren();
      const hidden = root[root.length - 1];
      assert.equal(hidden.kind, 'hidden', 'the last row');
      assert.ok(!root.some((n) => n.kind === 'older') || root[root.length - 2].kind === 'older', 'after "Older"');
      const hItem = provider.getTreeItem(hidden);
      assert.deepEqual([hItem.label, hItem.description, hItem.collapsibleState], ['Hidden', '3', vscode.TreeItemCollapsibleState.Collapsed]);
      assert.equal(iconFile(hItem), 'closed-dark.svg', 'a folder icon, as "Older"');
      assert.deepEqual(provider.getChildren(hidden).map((n) => (n.kind === 'session' ? n.id : '?')).sort(), [sId, iId, dId].sort());
      assert.equal(provider.getTreeItem(sNode).contextValue, 'hiddenSession', 'only Copy Session ID and Unhide there');
      assert.equal(provider.getParent(iNode), hidden);
      assert.ok(!provider.getChildren(provider.folderNode(work)).includes(iNode), 'out of its folder');
      assert.equal(store.get(iId)?.folderId, work, 'its folder is kept');
      assert.deepEqual(store.counts(), { ...counts, done: counts.done - 1 }, 'Session S counts no more');
      await until(() => (api.view.badge?.value ?? 0) === badgeBefore - 1, 'nor in the badge', 3000);
      for (const t of walk(provider)) {
        const withAgents = t.node.kind === 'session' && (store.get(t.node.id)?.agents.length ?? 0) > 0;
        if (t.node.kind !== 'folder' && t.node.kind !== 'older' && t.node.kind !== 'hidden' && !withAgents) assert.equal(t.item.collapsibleState, vscode.TreeItemCollapsibleState.None, String(t.item.label));
      }
      // label and move commands leave hidden rows alone, also in a mixed selection
      await vscode.commands.executeCommand('sessionTree.label.todo', bNode, [bNode, sNode]);
      assert.equal(store.state.labels[sId], undefined, 'no label on a hidden session');
      model.setLabel(store.state, b.id, 'testing');
      store.commit();
      // nothing is dropped onto "Hidden"
      const before = JSON.stringify(store.state);
      const dt = new vscode.DataTransfer();
      provider.handleDrag([bNode, sNode], dt);
      provider.handleDrop(hidden, dt);
      provider.handleDrop(sNode, dt);
      assert.equal(JSON.stringify(store.state), before, 'a drop onto "Hidden" or a hidden session changes nothing');
      // Unhide: back where it was — its folder, the top level
      await vscode.commands.executeCommand('sessionTree.unhideSession', iNode, [iNode, dNode]);
      assert.equal(provider.getParent(iNode), provider.folderNode(work), 'back in its folder');
      assert.equal(provider.getParent(dNode), dWhere, 'back where it was');
      assert.equal(provider.getTreeItem(provider.getChildren().find((n) => n.kind === 'hidden')!).description, '1');
      // kept in the tree state and its copy
      store.writeCopy();
      assert.ok(model.normalize(JSON.parse(fs.readFileSync(path.join(store.storageDir()!, 'tree.json'), 'utf8'))).hidden[sId], 'in the copy');
      // Session S does something: it comes back by itself
      await sleep(50);
      writeAtomic(path.join(stateDir, `${sId}.json`), JSON.stringify({ session_id: sId, cwd: '/x', hook_event_name: 'UserPromptSubmit' }));
      await until(() => store.get(sId)?.status === 'running' && !store.get(sId)?.hidden, 'Session S back by itself', 5000);
      assert.equal(store.state.hidden[sId], undefined);
      assert.ok(!provider.getChildren().some((n) => n.kind === 'hidden'), 'nothing hidden: no "Hidden"');
      writeAtomic(path.join(stateDir, `${sId}.json`), JSON.stringify({ session_id: sId, cwd: '/x', hook_event_name: 'Stop' }));
      await until(() => store.get(sId)?.status === 'done', 'Session S finished', 5000);
      model.placeSession(store.state, iId, null);
      store.commit();
      step('Hide Session: "Hidden" at the bottom, counted nowhere; Unhide back to its folder; back by itself with new work');
    }

    // Hide Session and Mark as Unread read what was written since the last refresh: a session that
    // asks for permission or starts working the moment it is hidden or marked is neither. A drop of
    // what VS Code itself puts under the tree's type (a hidden session, "Older" dragged) moves nothing.
    {
      const cNode = provider.sessionNode(c.id);
      const stateFile = path.join(stateDir, `${c.id}.json`);
      assert.equal(store.get(c.id)?.status, 'idle');
      const badgeBefore = api.view.badge?.value ?? 0;
      await sleep(50);
      // hidden before the watcher fired (nothing awaited in between): the tree still shows it quiet
      writeAtomic(stateFile, JSON.stringify({ session_id: c.id, cwd: '/x', hook_event_name: 'PermissionRequest', tool_name: 'Bash' }));
      store.hide([c.id]);
      assert.deepEqual([store.get(c.id)?.status, store.get(c.id)?.hidden, store.state.hidden[c.id]], ['waiting', undefined, undefined], 'waiting for you: not hidden');
      assert.ok(!provider.getChildren().some((n) => n.kind === 'hidden' && provider.getChildren(n).some((x) => x.kind === 'session' && x.id === c.id)), 'not under "Hidden"');
      await until(() => (api.view.badge?.value ?? 0) === badgeBefore + 1, 'counted in the badge', 3000);
      await sleep(50);
      writeAtomic(stateFile, JSON.stringify({ session_id: c.id, cwd: '/x', hook_event_name: 'Stop' }));
      await until(() => store.get(c.id)?.status === 'done', 'Session C finished', 5000);
      store.markSeen([c.id]);
      await sleep(50);
      writeAtomic(stateFile, JSON.stringify({ session_id: c.id, cwd: '/x', hook_event_name: 'UserPromptSubmit' }));
      store.markUnread([c.id]);
      assert.deepEqual([store.get(c.id)?.status, store.get(c.id)?.markedUnread, store.state.unread[c.id]], ['running', undefined, undefined], 'working: not marked');
      await sleep(50);
      writeAtomic(stateFile, JSON.stringify({ session_id: c.id, cwd: '/x', hook_event_name: 'Stop' }));
      await until(() => store.get(c.id)?.status === 'done', 'Session C finished', 5000);
      store.markSeen([c.id]);
      await until(() => (api.view.badge?.value ?? 0) === badgeBefore, 'the badge as before', 3000);
      // VS Code adds its own text (JSON) under the tree's type to every drag; it stays when the extension sets nothing
      const before = JSON.stringify(store.state);
      const dt = new vscode.DataTransfer();
      dt.set('application/vnd.code.tree.sessiontree.view', new vscode.DataTransferItem(JSON.stringify({ id: 'sessionTree.view', itemHandles: ['0/0:older'] })));
      provider.handleDrag([{ kind: 'older' }], dt);
      for (const target of [provider.folderNode(work), cNode, undefined]) assert.doesNotThrow(() => provider.handleDrop(target, dt));
      assert.equal(JSON.stringify(store.state), before, 'nothing moved');
      step('Hide Session / Mark as Unread: what was written since the last refresh counts (asks for permission, works: neither); a drop of VS Code\'s own drag text moves nothing');
    }

    // Hide Session is stamped as of before its refresh: a prompt sent while that refresh runs (after it
    // read the state folder) is newer, the session works and is not hidden. A session that waits for
    // you is never hidden: a permission request the hook wrote a moment before the stamp and renamed
    // into place only after it brings the session back at once.
    {
      const cNode = provider.sessionNode(c.id);
      const stateFile = path.join(stateDir, `${c.id}.json`);
      const spin = (ms: number) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          /* the refresh still runs */
        }
      };
      assert.equal(store.get(c.id)?.status, 'idle');
      const badgeBefore = api.view.badge?.value ?? 0;
      let once = true;
      const sub = store.onDidRefresh(() => {
        if (!once) return;
        once = false;
        spin(5);
        writeAtomic(stateFile, JSON.stringify({ session_id: c.id, cwd: '/x', hook_event_name: 'UserPromptSubmit' }), Date.now());
        spin(5);
      });
      try {
        store.hide([c.id]);
      } finally {
        sub.dispose();
      }
      assert.deepEqual([store.get(c.id)?.status, store.get(c.id)?.hidden, store.state.hidden[c.id]], ['running', undefined, undefined], 'a prompt sent while the hide ran: working, not hidden');
      assert.ok(!provider.getChildren().some((n) => n.kind === 'hidden'), 'no "Hidden"');
      await sleep(50);
      writeAtomic(stateFile, JSON.stringify({ session_id: c.id, cwd: '/x', hook_event_name: 'Stop' }));
      await until(() => store.get(c.id)?.status === 'done', 'Session C finished', 5000);
      store.markSeen([c.id]);
      await until(() => (api.view.badge?.value ?? 0) === badgeBefore, 'the badge as before', 3000);
      store.hide([c.id]);
      const hiddenRow = provider.getChildren().find((n) => n.kind === 'hidden');
      assert.ok(hiddenRow && provider.getChildren(hiddenRow).includes(cNode), 'under "Hidden"');
      writeAtomic(stateFile, JSON.stringify({ session_id: c.id, cwd: '/x', hook_event_name: 'PermissionRequest', tool_name: 'Bash' }), store.state.hidden[c.id] - 100);
      await until(() => store.get(c.id)?.status === 'waiting', 'Session C waiting', 5000);
      assert.deepEqual([store.get(c.id)?.hidden, store.state.hidden[c.id]], [undefined, undefined], 'waiting for you: never hidden');
      assert.ok(!provider.getChildren().some((n) => n.kind === 'hidden'), 'out of "Hidden"');
      assert.equal(iconFile(provider.getTreeItem(cNode)), 'waiting-dark.svg');
      await until(() => (api.view.badge?.value ?? 0) === badgeBefore + 1, 'counted in the badge', 3000);
      await sleep(50);
      writeAtomic(stateFile, JSON.stringify({ session_id: c.id, cwd: '/x', hook_event_name: 'Stop' }));
      await until(() => store.get(c.id)?.status === 'done', 'Session C finished', 5000);
      store.markSeen([c.id]);
      await until(() => (api.view.badge?.value ?? 0) === badgeBefore, 'the badge as before', 3000);
      step('Hide Session: a prompt sent while the hide runs is newer than its stamp (not hidden); a session that waits for you is never hidden, also with an event from before the stamp');
    }

    // persisted state survives a reload of the model
    const persisted = model.normalize(JSON.parse(JSON.stringify(store.state)));
    assert.equal(persisted.placement[b.id], sub);
    assert.equal(persisted.collapsed[work], false);
    // the copy for a later id of the extension (core/carry): in the folder VS Code names after the id
    const storage = store.storageDir();
    assert.ok(storage, 'workspace storage');
    assert.equal(path.basename(storage), ext.id, 'the storage folder is named after the extension id');
    store.writeCopy();
    assert.equal(model.normalize(JSON.parse(fs.readFileSync(path.join(storage, 'tree.json'), 'utf8'))).placement[b.id], sub);
    step('state round-trip, copy for a later id');

    fs.writeFileSync(resultFile, JSON.stringify({ ok: true, log }, null, 2));
  } catch (err) {
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, log, error: String((err as Error)?.stack ?? err) }, null, 2));
    throw err;
  }
}
