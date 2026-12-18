/**
 * The README screenshots (scripts/screenshots.js): runs inside a throw-away VS Code with invented
 * sessions, lays out folders and labels, opens the view and a file, then waits until the harness
 * has taken the screenshots (ST_DONE appears).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Api } from '../extension';
import type { ColorName } from '../core/model';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(fn: () => T | undefined | false, what: string, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(100);
  }
}

export interface DemoLayout {
  folders: { id: string; name: string; parent: string | null; color?: ColorName }[];
  /** session title → folder id */
  place: Record<string, string>;
  /** the labels of the tree (a new tree starts without any) */
  labelDefs: { id: string; name: string; color: ColorName | null }[];
  /** session title → label id */
  labels: Record<string, string>;
  /** titles of finished sessions already looked at (quiet, not "finished — not seen yet") */
  seen?: string[];
  sessions: number;
  /** file opened in the editor, relative to the workspace folder */
  open: string;
}

export async function run(): Promise<void> {
  const layout = JSON.parse(process.env.ST_DEMO!) as DemoLayout;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as { publisher: string; name: string };
    const ext = vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`);
    if (!ext) throw new Error('extension not found');
    const { store } = (await ext.activate()) as Api;
    await until(() => store.all().length >= layout.sessions, 'sessions', 20_000);
    const idOf = (title: string) => {
      const s = store.all().find((v) => v.title === title);
      if (!s) throw new Error(`no session "${title}"`);
      return s.id;
    };
    for (const f of layout.folders) store.state.folders[f.id] = { name: f.name, parent: f.parent, ...(f.color ? { color: f.color } : {}) };
    for (const [title, folder] of Object.entries(layout.place)) store.state.placement[idOf(title)] = folder;
    store.state.labelDefs = layout.labelDefs.map((l) => ({ ...l }));
    for (const [title, label] of Object.entries(layout.labels)) store.state.labels[idOf(title)] = label;
    for (const title of layout.seen ?? []) store.state.seen[idOf(title)] = Date.now();
    store.commit();

    const root = vscode.workspace.workspaceFolders![0].uri;
    await vscode.window.showTextDocument(vscode.Uri.joinPath(root, layout.open), { preview: false });
    await vscode.commands.executeCommand('workbench.view.extension.sessionTree');
    await sleep(1500);
    fs.writeFileSync(process.env.ST_READY!, 'ready');
    await until(() => fs.existsSync(process.env.ST_DONE!), 'the screenshots', 5 * 60_000);
  } catch (err) {
    fs.writeFileSync(process.env.ST_READY!, `error: ${err instanceof Error ? err.stack : String(err)}`);
  }
}
