#!/usr/bin/env node
/*
 * README screenshots: a throw-away VS Code with invented sessions (no real conversation is read),
 * the tree laid out by out/integration/demo.js, pictures taken over the Chrome DevTools Protocol.
 *   npm run screenshots          → docs/images/*.png
 * Needs Node 22 (WebSocket) and, on macOS, the installed VS Code (or VSCODE_BIN / VSCODE_VERSION).
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAC_CODE = '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
const PORT = Number(process.env.ST_CDP_PORT || 9339);
const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'docs', 'images');
const hooks = require(path.join(root, 'out', 'core', 'hooks.js'));

async function codeBinary() {
  if (process.env.VSCODE_BIN) return process.env.VSCODE_BIN;
  if (process.platform === 'darwin' && !process.env.VSCODE_VERSION && fs.existsSync(MAC_CODE)) return MAC_CODE;
  const { downloadAndUnzipVSCode } = require('@vscode/test-electron');
  return downloadAndUnzipVSCode(process.env.VSCODE_VERSION || 'stable');
}

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'st-shot-')));
const ws = path.join(tmp, 'shop-app');
const claude = path.join(tmp, 'claude');
const proj = path.join(claude, 'projects', ws.replace(/[^a-zA-Z0-9]/g, '-'));
const state = path.join(claude, 'session-tree', 'state');
for (const d of [ws, proj, state]) fs.mkdirSync(d, { recursive: true });

const now = Date.now();
const touch = (f, secondsAgo) => fs.utimesSync(f, (now - secondsAgo * 1000) / 1000, (now - secondsAgo * 1000) / 1000);
const id = (n) => `bbbbbbbb-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;

// ---- the workspace: one file to show in the editor
const file = 'src/checkout/applePay.ts';
fs.mkdirSync(path.join(ws, path.dirname(file)), { recursive: true });
fs.writeFileSync(
  path.join(ws, file),
  `import { PaymentClient, PaymentMethod } from '../payments/client';
import { Order } from '../orders/order';

/** Starts an Apple Pay payment for the order and returns the provider's session. */
export async function payWithApplePay(client: PaymentClient, order: Order) {
  if (order.total <= 0) throw new Error('Nothing to pay');

  const session = await client.createSession({
    orderId: order.id,
    amount: order.total,
    currency: order.currency,
    method: PaymentMethod.ApplePay,
  });

  return { sessionId: session.id, expiresAt: session.expiresAt };
}
`,
);

// ---- sessions (status: hook event and how long ago; age: transcript last written)
const sessions = [
  { n: 1, title: 'Add Apple Pay to checkout', event: 'PreToolUse', tool: 'Edit', input: { file_path: 'src/checkout/applePay.ts' }, evAgo: 4, age: 6, branch: 'feature/apple-pay',
    prompt: 'Add Apple Pay as a payment method in checkout. Use the existing payment client.',
    reply: "I'll add Apple Pay through the existing payment client. First I'm looking for every place that creates a payment session, then I'll write the tests." },
  { n: 2, title: 'Fix rounding in order totals', event: 'PermissionRequest', tool: 'Bash', input: { command: 'npm test -- orders', description: 'Run the order tests' }, evAgo: 50, age: 55, branch: 'fix/order-rounding',
    prompt: 'Totals are off by a cent for some discounts. Find out why and fix it.',
    reply: 'The discount is rounded per line and again on the total. I want to run the order tests to confirm.' },
  { n: 3, title: 'Speed up product search', event: 'Stop', evAgo: 140, age: 140, branch: 'perf/search-index',
    prompt: 'Product search takes 2 s on large catalogues. Make it faster.',
    reply: 'Search now uses the name index and loads prices in one query: 2.1 s → 180 ms on the large test catalogue.' },
  { n: 4, title: 'Reindex job retries', event: 'PreToolUse', tool: 'Bash', input: { command: 'npm run reindex', description: 'Run the reindex job' }, evAgo: 25 * 60, age: 25 * 60, branch: 'fix/reindex-retry',
    prompt: 'The nightly reindex gives up after one failure. Add retries with backoff.', reply: 'Adding retries with exponential backoff to the reindex job.' },
  { n: 5, title: 'Upgrade to Node 22', age: 2 * 3600, branch: 'chore/node-22', prompt: 'Plan the upgrade to Node 22.', reply: 'Here is the plan in four steps.' },
  { n: 6, title: 'Update the API docs', event: 'Stop', evAgo: 5 * 3600, age: 5 * 3600, seen: true, branch: 'docs/api', prompt: 'Update the API docs for the new endpoints.', reply: 'The docs now cover the three new endpoints.' },
  { n: 7, title: 'Spike: GraphQL gateway', age: 12 * 24 * 3600, prompt: 'Try a GraphQL gateway in front of the REST API.', reply: 'A summary of the spike.' },
  { n: 8, title: 'Try the new lint rules', age: 20 * 24 * 3600, prompt: 'Try the new lint rules.', reply: 'Nine rules would need changes.' },
];
const ts = (secondsAgo) => new Date(now - secondsAgo * 1000).toISOString();
for (const s of sessions) {
  const sid = id(s.n);
  const f = path.join(proj, `${sid}.jsonl`);
  const lines = [
    { type: 'user', timestamp: ts(s.age + 60), gitBranch: s.branch, cwd: ws, sessionId: sid, message: { role: 'user', content: s.prompt } },
    { type: 'ai-title', aiTitle: s.title, sessionId: sid },
    { type: 'assistant', timestamp: ts(s.age), gitBranch: s.branch, sessionId: sid, message: { role: 'assistant', content: [{ type: 'text', text: s.reply }] } },
    { type: 'last-prompt', lastPrompt: s.prompt, sessionId: sid },
  ];
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  touch(f, s.age);
  if (s.event) {
    const sf = path.join(state, `${sid}.json`);
    fs.writeFileSync(sf, JSON.stringify({ session_id: sid, transcript_path: f, cwd: ws, hook_event_name: s.event, ...(s.tool ? { tool_name: s.tool } : {}), ...(s.input ? { tool_input: s.input } : {}) }));
    touch(sf, s.evAgo);
  }
}
// sub-agents of the first session: two working, one finished
{
  const sid = id(1);
  const sub = path.join(proj, sid, 'subagents');
  const agents = path.join(state, `${sid}.agents`);
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(agents, { recursive: true });
  const agent = (aid, meta, event, extra, ago) => {
    fs.writeFileSync(path.join(sub, `agent-${aid}.meta.json`), JSON.stringify({ requestShape: 'background', ...meta }));
    const t = path.join(sub, `agent-${aid}.jsonl`);
    fs.writeFileSync(t, '{}\n');
    touch(t, ago);
    const ev = path.join(agents, `${aid}.json`);
    fs.writeFileSync(ev, JSON.stringify({ session_id: sid, cwd: ws, agent_id: aid, agent_type: meta.agentType, hook_event_name: event, ...extra }));
    touch(ev, ago);
  };
  agent('a1', { agentType: 'Explore', description: 'Find payment session calls' }, 'PreToolUse', { tool_name: 'Grep', tool_input: { pattern: 'createSession' } }, 3);
  agent('a2', { agentType: 'general-purpose', description: 'Write the checkout tests' }, 'PreToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(ws, 'src/checkout/applePay.test.ts') } }, 2);
  agent('a3', { agentType: 'general-purpose', description: 'Review the payment client', finished: true }, 'SubagentStop', {}, 70);
}

// live status is on: our hooks are in Claude Code's settings (no "Turn on live status" row)
const settings = {};
hooks.addOurHooks(settings);
fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify(settings, null, 2));

const layout = {
  folders: [
    { id: 'checkout', name: 'Checkout', parent: null, color: 'blue' },
    { id: 'search', name: 'Search', parent: null, color: 'purple' },
    { id: 'indexing', name: 'Indexing', parent: 'search' },
  ],
  place: {
    'Add Apple Pay to checkout': 'checkout',
    'Fix rounding in order totals': 'checkout',
    'Speed up product search': 'search',
    'Reindex job retries': 'indexing',
  },
  labels: {
    'Add Apple Pay to checkout': 'progress',
    'Fix rounding in order totals': 'review',
    'Speed up product search': 'testing',
    'Reindex job retries': 'progress',
    'Upgrade to Node 22': 'todo',
    'Update the API docs': 'done',
  },
  sessions: sessions.length,
  open: file,
};

// ---- VS Code
const ready = path.join(tmp, 'ready');
const done = path.join(tmp, 'done');
const userDir = path.join(tmp, 'user-data', 'User');
fs.mkdirSync(userDir, { recursive: true });
fs.writeFileSync(
  path.join(userDir, 'settings.json'),
  JSON.stringify({
    'update.mode': 'none',
    'telemetry.telemetryLevel': 'off',
    'workbench.colorTheme': 'Default Dark Modern',
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': false,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'workbench.layoutControl.enabled': false,
    'chat.commandCenter.enabled': false,
    'chat.disableAIFeatures': true,
    'window.commandCenter': false,
    'window.restoreWindows': 'none',
    'editor.minimap.enabled': false,
    'editor.fontSize': 13,
    'typescript.validate.enable': false,
    'workbench.editor.decorations.colors': false,
    'security.workspace.trust.enabled': false,
  }),
);
const env = { ...process.env, CLAUDE_CONFIG_DIR: claude, ST_READY: ready, ST_DONE: done, ST_DEMO: JSON.stringify(layout) };
for (const k of Object.keys(env)) if (k.startsWith('VSCODE_') || k.startsWith('ELECTRON_')) delete env[k];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(200);
  }
}

/** A minimal Chrome DevTools Protocol client over Node's WebSocket. */
async function cdp(url) {
  const sock = new WebSocket(url);
  await new Promise((res, rej) => {
    sock.onopen = res;
    sock.onerror = () => rej(new Error('CDP connection failed'));
  });
  let seq = 0;
  const waiting = new Map();
  sock.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    const w = msg.id && waiting.get(msg.id);
    if (!w) return;
    waiting.delete(msg.id);
    if (msg.error) w.rej(new Error(`${w.method}: ${msg.error.message}`));
    else w.res(msg.result);
  };
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const i = ++seq;
      waiting.set(i, { res, rej, method });
      sock.send(JSON.stringify({ id: i, method, params }));
    });
  const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true })).result.value;
  return { send, evaluate, close: () => sock.close() };
}

async function shoot(page, name, clip) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
  fs.writeFileSync(path.join(outDir, name), Buffer.from(data, 'base64'));
  console.log(`docs/images/${name}`);
}

/** Bounding box of the first element matching the selector (and containing the text), in CSS pixels. */
const box = (page, selector, text) =>
  page.evaluate(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => ${text ? `e.textContent.includes(${JSON.stringify(text)})` : 'true'});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  })()`);

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const code = spawn(
    await codeBinary(),
    [
      ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-gpu'] : []),
      ws,
      `--extensionDevelopmentPath=${root}`,
      `--extensionTestsPath=${path.join(root, 'out', 'integration', 'demo.js')}`,
      `--user-data-dir=${path.join(tmp, 'user-data')}`,
      `--extensions-dir=${path.join(tmp, 'extensions')}`,
      `--remote-debugging-port=${PORT}`,
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-workspace-trust',
      '--new-window',
    ],
    { env, stdio: 'ignore' },
  );
  try {
    await until(() => fs.existsSync(ready), 'the demo tree', 120_000);
    const msg = fs.readFileSync(ready, 'utf8');
    if (msg !== 'ready') throw new Error(msg);
    const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const target = targets.find((t) => t.type === 'page' && /workbench/.test(t.url));
    if (!target) throw new Error('no workbench page');
    const page = await cdp(target.webSocketDebuggerUrl);
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 760, deviceScaleFactor: 2, mobile: false });
    await sleep(2500);
    // a wider side bar: labels and agent kinds without "…" (drag the sash at its right edge)
    const side = await box(page, '.part.sidebar');
    const sashX = side.x + side.width;
    const mouse = (type, x, y) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
    await mouse('mousePressed', sashX, 300);
    for (let x = sashX; x <= 420; x += 20) await mouse('mouseMoved', x, 300);
    await mouse('mouseReleased', 420, 300);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 900, y: 600 });
    await sleep(800);

    // without the title bar ("[Extension Development Host] …")
    const title = await box(page, '.part.titlebar');
    const top = title ? title.y + title.height : 0;
    await shoot(page, 'overview.png', { x: 0, y: top, width: 1280, height: 760 - top });

    // the tooltip of a session: where it stopped
    const row = await box(page, '.monaco-list-row', 'Add Apple Pay to checkout');
    if (!row) throw new Error('row not found');
    for (let i = 0; i < 4; i++) await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: row.x + 50 + i * 4, y: row.y + row.height / 2 });
    const hover = await until(() => box(page, '.monaco-hover, .workbench-hover, .custom-hover', 'feature/apple-pay'), 'the tooltip', 10_000);
    await sleep(600);
    if (process.env.ST_DEBUG) {
      console.log('hover', hover, await page.evaluate(`[...document.querySelectorAll('.monaco-hover, .workbench-hover, .custom-hover')].map((e) => [e.className, getComputedStyle(e).opacity, getComputedStyle(e).visibility, e.textContent.slice(0, 60)])`));
      await shoot(page, 'debug-full.png');
    }
    const x = Math.max(0, row.x - 8);
    const y = Math.max(0, Math.min(row.y - row.height, hover.y) - 8); // with the folder row above
    const right = Math.max(row.x + row.width, hover.x + hover.width) + 12;
    const bottom = Math.max(row.y + row.height, hover.y + hover.height) + 12;
    await shoot(page, 'tooltip.png', { x, y, width: right - x, height: bottom - y });
    page.close();
  } finally {
    fs.writeFileSync(done, 'done');
    await Promise.race([new Promise((r) => code.once('exit', r)), sleep(20_000)]);
    if (code.exitCode === null) code.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
