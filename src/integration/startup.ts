/**
 * A window that starts with "All Projects" on while another window's request to open one of its
 * sessions waits in the shared folder — as when another window opened this one for it (see
 * scripts/integration.js, second run). The request is taken when the extension starts (no folder
 * event comes for a file that is already there) and the session is opened only through Claude
 * Code's command, which comes a moment later here (Claude Code is not installed: a stand-in is
 * registered); it is marked seen.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Api } from '../extension';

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

export async function run(): Promise<void> {
  const log: string[] = [];
  const resultFile = process.env.ST_RESULT!;
  const session = process.env.ST_START_SESSION!;
  const request = process.env.ST_START_REQUEST!;
  const asked = Number(process.env.ST_START_AT);
  // Claude Code's command, registered a moment after the start (Claude Code registers it once it has started)
  const opened: string[] = [];
  const stub = new Promise<vscode.Disposable>((resolve) =>
    setTimeout(() => resolve(vscode.commands.registerCommand('claude-vscode.primaryEditor.open', (id: string) => void opened.push(id))), 1000),
  );
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as { publisher: string; name: string };
    const ext = vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`);
    assert.ok(ext, 'extension found');
    const api = (await ext.activate()) as Api;
    assert.equal(api.provider.allProjectsOn, true, 'started with All Projects on');
    assert.ok(api.hub.requestsDir, 'globalStorage on disk');
    const file = path.join(api.hub.requestsDir, `${request}.json`);
    // taken at the start (the 20 s tick would take it only later)
    await until(() => !fs.existsSync(file), 'the waiting request taken at the start', 8000);
    log.push('ok  start: the request waiting in the shared folder is taken when the extension starts');
    await until(() => opened.includes(session), "the session opened through Claude Code's command once it is there", 15_000);
    log.push("ok  start: the session opened through Claude Code's command (waited for), not its public link");
    await until(() => (api.store.state.seen[session] ?? 0) >= asked && api.store.get(session)?.status !== 'done', 'the session marked seen', 5000);
    log.push('ok  start: the session marked seen once the store has listed it');
    (await stub).dispose();
    fs.writeFileSync(resultFile, JSON.stringify({ ok: true, log }, null, 2));
  } catch (err) {
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, log, error: String((err as Error)?.stack ?? err) }, null, 2));
    throw err;
  }
}
