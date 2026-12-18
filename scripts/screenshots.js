#!/usr/bin/env node
/*
 * README pictures: a throw-away VS Code with invented sessions (no real conversation is read),
 * the tree laid out by out/integration/demo.js, pictures taken over the Chrome DevTools Protocol.
 *   npm run screenshots          → docs/images/*.png and docs/images/demo.gif
 * Needs Node 22 (WebSocket) and, on macOS, the installed VS Code (or VSCODE_BIN / VSCODE_VERSION).
 * The animation needs ffmpeg (FFMPEG=/path/to/ffmpeg, default "ffmpeg" on PATH); without it the
 * pictures are made and the animation is skipped.
 */
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAC_CODE = '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
const PORT = Number(process.env.ST_CDP_PORT || 9339);
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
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
const projDir = (cwd) => path.join(claude, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
const proj = projDir(ws);
const state = path.join(claude, 'session-tree', 'state');
for (const d of [ws, proj, state]) fs.mkdirSync(d, { recursive: true });

const now = Date.now();
const touch = (f, secondsAgo) => {
  const t = (Date.now() - secondsAgo * 1000) / 1000;
  fs.utimesSync(f, t, t);
};
const id = (n) => `bbbbbbbb-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const ts = (secondsAgo) => new Date(now - secondsAgo * 1000).toISOString();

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
  { n: 6, title: 'Update the API docs', event: 'Stop', evAgo: 5 * 3600, age: 5 * 3600, branch: 'docs/api', prompt: 'Update the API docs for the new endpoints.', reply: 'The docs now cover the three new endpoints.' },
  { n: 7, title: 'Spike: GraphQL gateway', age: 12 * 24 * 3600, prompt: 'Try a GraphQL gateway in front of the REST API.', reply: 'A summary of the spike.' },
  { n: 8, title: 'Try the new lint rules', age: 20 * 24 * 3600, prompt: 'Try the new lint rules.', reply: 'Nine rules would need changes.' },
];
// other projects, for "All Projects" (no window of theirs has published folders or labels)
const billing = path.join(tmp, 'billing-api');
const mobile = path.join(tmp, 'mobile-app');
const otherSessions = [
  { n: 11, cwd: billing, title: 'Migrate the invoices', event: 'PermissionRequest', tool: 'Bash', input: { command: 'npm run migrate', description: 'Run the migration' }, evAgo: 90, age: 95, branch: 'feat/invoice-schema',
    prompt: 'Move invoices to the new schema.', reply: 'The migration is ready. I want to run it on the local database.' },
  { n: 12, cwd: billing, title: 'Add VAT to credit notes', event: 'PreToolUse', tool: 'Edit', input: { file_path: 'src/notes/creditNote.ts' }, evAgo: 5, age: 8, branch: 'feat/credit-note-vat',
    prompt: 'Credit notes must show VAT like invoices.', reply: 'Adding the VAT lines to credit notes.' },
  { n: 13, cwd: billing, title: 'Fix the PDF footer', age: 3 * 3600, branch: 'fix/pdf-footer', prompt: 'The PDF footer overlaps the totals.', reply: 'Fixed: the footer has its own row now.' },
  { n: 21, cwd: mobile, title: 'Offline mode for the cart', event: 'PreToolUse', tool: 'Read', input: { file_path: 'src/cart/cartStore.ts' }, evAgo: 3, age: 7, branch: 'feat/offline-cart',
    prompt: 'Keep the cart working offline.', reply: 'Looking at how the cart is stored.' },
  { n: 22, cwd: mobile, title: 'Dark mode icons', age: 26 * 3600, branch: 'fix/dark-icons', prompt: 'Some icons are invisible in dark mode.', reply: 'All icons now use the theme colour.' },
];

const transcriptOf = (n) => path.join(n.cwd ? projDir(n.cwd) : proj, `${id(n.n)}.jsonl`);
for (const s of [...sessions, ...otherSessions]) {
  const sid = id(s.n);
  const cwd = s.cwd || ws;
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(projDir(cwd), { recursive: true });
  const f = transcriptOf(s);
  const lines = [
    { type: 'user', timestamp: ts(s.age + 60), gitBranch: s.branch, cwd, sessionId: sid, message: { role: 'user', content: s.prompt } },
    { type: 'ai-title', aiTitle: s.title, sessionId: sid },
    { type: 'assistant', timestamp: ts(s.age), gitBranch: s.branch, sessionId: sid, message: { role: 'assistant', content: [{ type: 'text', text: s.reply }] } },
    { type: 'last-prompt', lastPrompt: s.prompt, sessionId: sid },
  ];
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  touch(f, s.age);
  if (s.event) sessionEvent(s.n, s.event, s.tool, s.input, s.evAgo);
}

/** The latest hook event of a session, as our hook writes it. */
function sessionEvent(n, event, tool, input, ago = 0) {
  const s = [...sessions, ...otherSessions].find((x) => x.n === n);
  const sid = id(n);
  const sf = path.join(state, `${sid}.json`);
  fs.writeFileSync(sf, JSON.stringify({ session_id: sid, transcript_path: transcriptOf(s), cwd: s.cwd || ws, hook_event_name: event, ...(tool ? { tool_name: tool } : {}), ...(input ? { tool_input: input } : {}) }));
  touch(sf, ago);
}

/** Claude's reply at the end of a session's transcript (written now). */
function reply(n, text) {
  const s = sessions.find((x) => x.n === n);
  const f = transcriptOf(s);
  fs.appendFileSync(f, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), gitBranch: s.branch, sessionId: id(n), message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n');
}

// sub-agents of the first session
const subDir = path.join(proj, id(1), 'subagents');
const agentsDir = path.join(state, `${id(1)}.agents`);
fs.mkdirSync(subDir, { recursive: true });
fs.mkdirSync(agentsDir, { recursive: true });
function agentMeta(aid, meta, ago = 0) {
  const m = path.join(subDir, `agent-${aid}.meta.json`);
  fs.writeFileSync(m, JSON.stringify({ requestShape: 'background', ...meta }));
  touch(m, ago);
  const t = path.join(subDir, `agent-${aid}.jsonl`);
  if (!fs.existsSync(t)) fs.writeFileSync(t, '{}\n');
  touch(t, ago);
}
function agentEvent(aid, agentType, event, extra = {}, ago = 0) {
  const ev = path.join(agentsDir, `${aid}.json`);
  fs.writeFileSync(ev, JSON.stringify({ session_id: id(1), cwd: ws, agent_id: aid, agent_type: agentType, hook_event_name: event, ...extra }));
  touch(ev, ago);
}
const A1 = { agentType: 'Explore', description: 'Find payment session calls' };
const A2 = { agentType: 'general-purpose', description: 'Write the checkout tests' };
const A3 = { agentType: 'general-purpose', description: 'Review the payment client' };
agentMeta('a1', A1, 3);
agentEvent('a1', A1.agentType, 'PreToolUse', { tool_name: 'Grep', tool_input: { pattern: 'createSession' } }, 3);
agentMeta('a3', { ...A3, finished: true }, 70);
agentEvent('a3', A3.agentType, 'SubagentStop', {}, 70);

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
  // labels made by the user (a new tree starts without any)
  labelDefs: [
    { id: 'l-todo', name: 'To do', color: null },
    { id: 'l-progress', name: 'In progress', color: 'blue' },
    { id: 'l-review', name: 'In review', color: 'pink' },
    { id: 'l-testing', name: 'Testing', color: 'yellow' },
    { id: 'l-done', name: 'Done', color: 'gray' },
  ],
  labels: {
    'Add Apple Pay to checkout': 'l-progress',
    'Fix rounding in order totals': 'l-review',
    'Speed up product search': 'l-testing',
    'Reindex job retries': 'l-progress',
    'Upgrade to Node 22': 'l-todo',
    'Update the API docs': 'l-done',
  },
  seen: ['Update the API docs'],
  sessions: sessions.length,
  open: file,
};

// ---- VS Code
const ready = path.join(tmp, 'ready');
const done = path.join(tmp, 'done');
const userDir = path.join(tmp, 'user-data', 'User');
fs.mkdirSync(userDir, { recursive: true });
const userSettings = {
  'update.mode': 'none',
  'telemetry.telemetryLevel': 'off',
  'workbench.colorTheme': 'Default Dark Modern',
  'workbench.startupEditor': 'none',
  'workbench.tips.enabled': false,
  'workbench.secondarySideBar.defaultVisibility': 'hidden',
  'workbench.layoutControl.enabled': false,
  'workbench.reduceMotion': 'off',
  'chat.commandCenter.enabled': false,
  'chat.disableAIFeatures': true,
  'window.commandCenter': false,
  'window.restoreWindows': 'none',
  // menus drawn by VS Code itself (in the page), not by the system: they can be photographed
  'window.titleBarStyle': 'custom',
  'window.menuStyle': 'custom',
  'editor.minimap.enabled': false,
  'editor.fontSize': 13,
  'editor.cursorBlinking': 'solid',
  'editor.scrollbar.horizontal': 'hidden',
  'typescript.validate.enable': false,
  'workbench.editor.decorations.colors': false,
  'security.workspace.trust.enabled': false,
};
/** VS Code watches its settings file: a change applies in the running window. */
const configure = (extra) => fs.writeFileSync(path.join(userDir, 'settings.json'), JSON.stringify({ ...userSettings, ...extra }, null, 2));
configure({});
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

async function capture(page, clip) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
  return Buffer.from(data, 'base64');
}
async function shoot(page, name, clip) {
  fs.writeFileSync(path.join(outDir, name), await capture(page, clip));
  console.log(`docs/images/${name}`);
}

/** Every element matching the selector, also inside shadow roots (VS Code draws its menus in one). */
const DEEP = `function deepAll(sel, root = document) {
  const out = [...root.querySelectorAll(sel)];
  for (const el of root.querySelectorAll('*')) if (el.shadowRoot) out.push(...deepAll(sel, el.shadowRoot));
  return out;
}`;
/** Bounding box of the first visible element matching the selector (and containing the text), in CSS pixels. */
const box = (page, selector, text) =>
  page.evaluate(`(() => {
    ${DEEP}
    const el = deepAll(${JSON.stringify(selector)}).find((e) => (${text ? `e.textContent.includes(${JSON.stringify(text)})` : 'true'}) && e.getBoundingClientRect().width > 0);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  })()`);
const union = (...b) => {
  const x = Math.min(...b.map((r) => r.x));
  const y = Math.min(...b.map((r) => r.y));
  return { x, y, width: Math.max(...b.map((r) => r.x + r.width)) - x, height: Math.max(...b.map((r) => r.y + r.height)) - y };
};
const pad = (r, p, max) => {
  const x = Math.max(0, r.x - p);
  const y = Math.max(0, r.y - p);
  return { x, y, width: Math.min(max.width, r.x + r.width + p) - x, height: Math.min(max.height, r.y + r.height + p) - y };
};

/** The bottom of the tree's last row, in CSS pixels. */
const rowsBottom = (page) =>
  page.evaluate(`(() => { const r = [...document.querySelectorAll('.part.sidebar .monaco-list-row')].map((e) => e.getBoundingClientRect()).filter((b) => b.height > 0); return r.length ? Math.max(...r.map((b) => b.bottom)) : 0; })()`);
/** The side bar from under the title bar down to its last row. */
async function sideShot(page, name, top) {
  const side = await box(page, '.part.sidebar');
  await shoot(page, name, { x: side.x, y: top, width: side.width, height: Math.min(side.y + side.height, (await rowsBottom(page)) + 14) - top });
}

/** The tree's text, for waiting until a change is drawn. */
const treeText = (page) => page.evaluate(`[...document.querySelectorAll('.part.sidebar .monaco-list-row')].map((e) => e.textContent).join('\\n')`);
const untilTree = (page, text, what) => until(async () => (await treeText(page)).includes(text), what, 15_000);

async function resize(page, width, height) {
  await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
  await sleep(1200);
  const title = await box(page, '.part.titlebar');
  return { x: 0, y: title ? title.y + title.height : 0, width, height: height - (title ? title.y + title.height : 0) };
}

/**
 * The animation: sessions at work for about 13 s, recorded frame by frame and put together by
 * ffmpeg. With the second line on. Also takes second-line.png when everything is on screen.
 */
async function animation(page, mouse) {
  const W = 860;
  const H = 600;
  const area = await resize(page, W, H);
  await mouse('mouseMoved', W - 120, H - 140);

  // the starting point
  sessionEvent(1, 'PreToolUse', 'Read', { file_path: 'src/checkout/applePay.ts' });
  agentEvent('a1', A1.agentType, 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'rg createSession', description: 'Find calls to createSession' } });
  sessionEvent(2, 'PreToolUse', 'Read', { file_path: 'src/orders/totals.ts' });
  sessionEvent(3, 'PreToolUse', 'Bash', { command: 'npm run bench:search', description: 'Run the search benchmark' });
  await untilTree(page, 'Run the search benchmark', 'the starting point');
  await sleep(1500);

  const timeline = [
    [1500, () => sessionEvent(1, 'PreToolUse', 'Edit', { file_path: 'src/checkout/applePay.ts' })],
    [2600, () => agentEvent('a1', A1.agentType, 'PreToolUse', { tool_name: 'Read', tool_input: { file_path: 'src/payments/client.ts' } })],
    [3700, () => sessionEvent(2, 'PermissionRequest', 'Bash', { command: 'npm test -- orders', description: 'Run the order tests' })],
    [4800, () => {
      agentMeta('a2', A2);
      agentEvent('a2', A2.agentType, 'PreToolUse', { tool_name: 'Edit', tool_input: { file_path: 'src/checkout/applePay.test.ts' } });
    }],
    [6300, () => {
      agentMeta('a1', { ...A1, finished: true });
      touch(path.join(subDir, 'agent-a1.jsonl'), 8); // its transcript: last written before the stop
      agentEvent('a1', A1.agentType, 'SubagentStop');
    }],
    [7800, () => {
      reply(3, 'Search now uses the name index and loads prices in one query: 2.1 s → 180 ms on the large test catalogue.');
      sessionEvent(3, 'Stop');
    }],
    [9600, 'second-line.png'],
    [10200, () => sessionEvent(1, 'PreToolUse', 'Bash', { command: 'npm test -- checkout', description: 'Run the checkout tests' })],
    [11600, () => sessionEvent(2, 'PreToolUse', 'Bash', { command: 'npm test -- orders', description: 'Run the order tests' })],
  ];
  const END = 14_000;
  const frames = path.join(tmp, 'frames');
  fs.mkdirSync(frames);
  const list = [];
  const t0 = Date.now();
  let next = 0;
  for (;;) {
    const at = Date.now() - t0;
    if (at >= END) break;
    while (next < timeline.length && timeline[next][0] <= at) {
      const [, step] = timeline[next++];
      if (typeof step === 'function') step();
      else await sideShot(page, step, area.y);
    }
    const png = await capture(page, area);
    const name = `f${String(list.length).padStart(4, '0')}.png`;
    fs.writeFileSync(path.join(frames, name), png);
    list.push({ name, at: Date.now() - t0 });
    await sleep(Math.max(0, 70 - (Date.now() - t0 - at)));
  }
  // ffmpeg's concat list: each frame for as long as it was on screen
  const lines = [];
  list.forEach((f, i) => {
    const until = i + 1 < list.length ? list[i + 1].at : END + 1500; // the last frame stays a moment
    lines.push(`file '${f.name}'`, `duration ${((until - f.at) / 1000).toFixed(3)}`);
  });
  lines.push(`file '${list[list.length - 1].name}'`);
  fs.writeFileSync(path.join(frames, 'list.txt'), lines.join('\n') + '\n');
  console.log(`${list.length} frames`);
  const gif = path.join(outDir, 'demo.gif');
  const r = spawnSync(
    FFMPEG,
    ['-y', '-f', 'concat', '-safe', '0', '-i', 'list.txt', '-vf',
      `scale=${Math.round(W * 1.5)}:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=full:max_colors=256[p];[b][p]paletteuse=dither=none:diff_mode=rectangle`,
      '-loop', '0', gif],
    { cwd: frames, stdio: 'inherit' },
  );
  if (r.error || r.status !== 0) console.log(`no animation: ${r.error ? r.error.message : `ffmpeg exited with ${r.status}`}`);
  else console.log(`docs/images/demo.gif (${Math.round(fs.statSync(gif).size / 1024)} KB)`);
  return area;
}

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
    const mouse = (type, x, y, button = 'left') =>
      page.send('Input.dispatchMouseEvent', { type, x, y, button, buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
    let area = await resize(page, 1280, 760);
    await sleep(1300);
    // a wider side bar: labels and agent kinds without "…" (drag the sash at its right edge)
    const side = await box(page, '.part.sidebar');
    const sashX = side.x + side.width;
    await mouse('mousePressed', sashX, 300);
    for (let x = sashX; x <= 420; x += 20) await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: 300, button: 'left', buttons: 1 });
    await mouse('mouseReleased', 420, 300);
    await mouse('mouseMoved', 900, 600);
    await sleep(800);

    // the whole window, without the title bar ("[Extension Development Host] …")
    await shoot(page, 'overview.png', area);

    // the tooltip of a session: where it stopped
    const row = await box(page, '.monaco-list-row', 'Add Apple Pay to checkout');
    if (!row) throw new Error('row not found');
    for (let i = 0; i < 4; i++) await mouse('mouseMoved', row.x + 50 + i * 4, row.y + row.height / 2);
    const hover = await until(() => box(page, '.monaco-hover, .workbench-hover, .custom-hover', 'feature/apple-pay'), 'the tooltip', 10_000);
    await sleep(600);
    {
      const x = Math.max(0, row.x - 8);
      const y = Math.max(0, Math.min(row.y - row.height, hover.y) - 8); // with the folder row above
      const right = Math.max(row.x + row.width, hover.x + hover.width) + 12;
      const bottom = Math.max(row.y + row.height, hover.y + hover.height) + 12;
      await shoot(page, 'tooltip.png', { x, y, width: right - x, height: bottom - y });
    }
    await mouse('mouseMoved', 900, 600);
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(800);

    // live: the second line on, sessions at work
    configure({ 'sessionTree.showSecondLine': true });
    await untilTree(page, 'Find payment session calls', 'the second line');
    await sleep(1500);
    area = await animation(page, mouse);
    // a taller window from here on: the menu of a finished session (Mark as Read, Hide Session) and
    // the Label submenu end above the status bar
    const win = { width: 860, height: 660 };
    area = await resize(page, win.width, win.height);

    // all projects (without the second line)
    configure({ 'sessionTree.showAllProjects': true });
    await untilTree(page, 'billing-api', 'the other projects');
    await sleep(1500);
    {
      // open one of the other projects: a click on its arrow (a click on the row would select it)
      const p = await page.evaluate(`(() => {
        const row = [...document.querySelectorAll('.part.sidebar .monaco-list-row')].find((e) => e.textContent.includes('billing-api'));
        const r = row.querySelector('.monaco-tl-twistie').getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`);
      await mouse('mousePressed', p.x, p.y);
      await mouse('mouseReleased', p.x, p.y);
      await untilTree(page, 'Migrate the invoices', 'the sessions of another project');
      // focus back to the editor: no focus outline in the tree
      await mouse('mousePressed', 700, 520);
      await mouse('mouseReleased', 700, 520);
      await sleep(1500);
      await sideShot(page, 'all-projects.png', area.y);
    }

    // the Label submenu: right click on a session, then "Label"
    configure({});
    await untilTree(page, 'Speed up product search', 'one project again');
    await sleep(1500);
    const target2 = await box(page, '.monaco-list-row', 'Speed up product search');
    await page.evaluate(`(() => {
      const row = [...document.querySelectorAll('.part.sidebar .monaco-list-row')].find((e) => e.textContent.includes('Speed up product search'));
      const r = row.getBoundingClientRect();
      // at the end of the row: the menu opens to its right and leaves the title in view
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.x + r.width - 30, clientY: r.y + r.height / 2, button: 2 }));
    })()`);
    const item = await until(() => box(page, '.monaco-menu .action-item', 'Label'), 'the context menu', 10_000);
    for (let i = 0; i < 3; i++) await mouse('mouseMoved', item.x + 30 + i * 3, item.y + item.height / 2);
    await until(() => box(page, '.monaco-menu .action-item', 'Choose Label'), 'the Label submenu', 10_000);
    await sleep(700);
    {
      const menus = await page.evaluate(`(() => {
        ${DEEP}
        return deepAll('.monaco-menu').map((m) => m.getBoundingClientRect()).filter((r) => r.width > 0).map((r) => ({ x: r.x, y: r.y, width: r.width, height: r.height }));
      })()`);
      // with two rows above for context, cut at a row's edge
      const clip = pad(union(target2, ...menus), 10, win);
      const top = target2.y - target2.height * 2;
      await shoot(page, 'label-menu.png', { ...clip, y: top, height: clip.y + clip.height - top });
    }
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
