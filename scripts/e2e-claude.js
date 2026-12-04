#!/usr/bin/env node
/*
 * The hooks in the real Claude Code, against a fake API: no key, no account, nothing goes to
 * Anthropic. Claude Code starts with ANTHROPIC_BASE_URL pointing at a local server that plays the
 * model — it asks to read a file, then ends its turn — and the server looks at the hook's state file
 * at each step:
 *
 *   - when the prompt reaches the "model", the session's last event is UserPromptSubmit;
 *   - when the result of the Read tool does, it is PostToolUse (the hooks around a tool call ran);
 *   - after the turn, Stop or SessionEnd.
 *
 * With --no-git-bash (Windows with Git for Windows taken away): Claude Code runs hooks in
 * PowerShell, where ours cannot run. They must not stop anything: the file is still read and the
 * turn ends normally. The same run with entries of the old shape (no onFailure) is only reported.
 *
 *   node scripts/e2e-claude.js <claude binary> [--no-git-bash]
 *
 * Needs `npm run compile` first. Exit code 1 when a check fails.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const hooks = require(path.join(ROOT, 'out', 'core', 'hooks.js'));
const { findGitBash } = require(path.join(ROOT, 'out', 'core', 'gitbash.js'));

const claude = process.argv[2];
const noGitBash = process.argv.includes('--no-git-bash');
if (!claude || !fs.existsSync(claude)) {
  console.error('usage: node scripts/e2e-claude.js <claude binary> [--no-git-bash]');
  process.exit(2);
}

const FILE_TEXT = 'session-tree e2e: the file was read';
let failed = 0;
const check = (ok, what, detail) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed++;
};

/** Content blocks of a request's messages, flattened. */
const blocks = (body) => (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : []));

/** One fake model turn: a tool call or a text, as a stream (SSE) or one JSON answer. */
function reply(res, body, content, stopReason) {
  const message = { id: `msg_${Math.random().toString(36).slice(2)}`, type: 'message', role: 'assistant', model: body.model ?? 'claude-test', stop_sequence: null };
  const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_e2e' });
    res.end(JSON.stringify({ ...message, content, stop_reason: stopReason, usage }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': 'req_e2e' });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', { message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } });
  content.forEach((block, index) => {
    if (block.type === 'tool_use') {
      send('content_block_start', { index, content_block: { ...block, input: {} } });
      send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    } else {
      send('content_block_start', { index, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index, delta: { type: 'text_delta', text: block.text } });
    }
    send('content_block_stop', { index });
  });
  send('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 5 } });
  send('message_stop', {});
  res.end();
}

/**
 * One run of Claude Code with the given hook entries. Returns what the fake model saw: the session's
 * last hook event when the prompt came and when the tool result came, and the tool result itself.
 */
async function run(label, entry) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-e2e-'));
  const config = path.join(root, 'config');
  const project = path.join(root, 'project');
  fs.mkdirSync(config);
  fs.mkdirSync(project);
  const file = path.join(project, 'hello.txt');
  fs.writeFileSync(file, FILE_TEXT + '\n');
  const settings = {};
  hooks.addOurHooks(settings);
  if (entry) for (const list of Object.values(settings.hooks)) for (const e of list) e.hooks = [entry];
  fs.writeFileSync(path.join(config, 'settings.json'), JSON.stringify(settings, null, 2));
  const state = path.join(config, 'session-tree', 'state');

  /** The session's last event (there is one session; sub-agent folders aside). */
  const lastEvent = () => {
    try {
      const f = fs.readdirSync(state).find((n) => n.endsWith('.json'));
      return f ? { sid: f.slice(0, -5), event: JSON.parse(fs.readFileSync(path.join(state, f), 'utf8')).hook_event_name } : undefined;
    } catch {
      return undefined;
    }
  };

  const seen = { atPrompt: undefined, atResult: undefined, result: undefined, requests: [] };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.requests.push(`${req.method} ${req.url}`);
      if (req.method !== 'POST' || !/^\/v1\/messages(\?|$)/.test(req.url)) {
        if (/count_tokens/.test(req.url)) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ input_tokens: 10 }));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not here' } }));
        return;
      }
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {
        /* an empty body: answered with text */
      }
      const result = blocks(body).find((b) => b.type === 'tool_result');
      const hasRead = (body.tools ?? []).some((t) => t.name === 'Read');
      if (result) {
        seen.result = result;
        seen.atResult = lastEvent();
        reply(res, body, [{ type: 'text', text: 'done' }], 'end_turn');
      } else if (hasRead && !seen.atPrompt) {
        seen.atPrompt = lastEvent();
        reply(res, body, [{ type: 'tool_use', id: 'toolu_e2e_1', name: 'Read', input: { file_path: file } }], 'tool_use');
      } else {
        reply(res, body, [{ type: 'text', text: 'ok' }], 'end_turn'); // titles, summaries and other side requests
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const env = {
    ...process.env,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    ANTHROPIC_API_KEY: 'sk-ant-e2e-not-a-real-key',
    CLAUDE_CONFIG_DIR: config,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
  };
  delete env.CLAUDE_CODE_GIT_BASH_PATH;
  const out = await new Promise((resolve) => {
    const p = spawn(claude, ['-p', 'Read hello.txt and say done.', '--output-format', 'json', '--allowedTools', 'Read'], { cwd: project, env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (c) => (stdout += c));
    p.stderr.on('data', (c) => (stderr += c));
    const timer = setTimeout(() => p.kill(), 180_000);
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
  server.close();
  let json;
  try {
    json = JSON.parse(out.stdout);
  } catch {
    /* reported below */
  }
  const final = lastEvent();
  console.log(`\n## ${label}`);
  console.log(`requests: ${seen.requests.join(', ') || 'none'}`);
  if (out.code !== 0 || !json) console.log(`exit ${out.code}\nstdout: ${out.stdout.slice(0, 2000)}\nstderr: ${out.stderr.slice(0, 4000)}`);
  return { out, json, seen, final, state };
}

const resultText = (r) => {
  const c = r?.content;
  return typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => b.text ?? '').join('') : '';
};

(async () => {
  const bash = findGitBash({ env: process.env, exists: (f) => fs.existsSync(f) });
  if (process.platform === 'win32') console.log(`Git Bash: ${bash.path ?? 'none'}${bash.via ? ` (${bash.via})` : ''}`);
  const version = await new Promise((resolve) => {
    const p = spawn(claude, ['--version'], { windowsHide: true });
    let s = '';
    p.stdout.on('data', (c) => (s += c));
    p.on('close', () => resolve(s.trim()));
  });
  console.log(`Claude Code ${version}`);

  if (!noGitBash) {
    const r = await run('hooks as installed by the extension', undefined);
    check(r.out.code === 0 && r.json?.is_error === false, 'the turn ends normally', `exit ${r.out.code}, result: ${JSON.stringify(r.json?.result)}`);
    check(resultText(r.seen.result).includes(FILE_TEXT) && !r.seen.result?.is_error, 'the Read tool ran', r.seen.result ? (resultText(r.seen.result).includes(FILE_TEXT) ? 'the file came back' : resultText(r.seen.result).slice(0, 300)) : 'no tool result');
    check(r.seen.atPrompt?.event === 'UserPromptSubmit', 'when the prompt reaches the model, the last event is UserPromptSubmit', r.seen.atPrompt?.event ?? 'no state file');
    check(r.seen.atResult?.event === 'PostToolUse', 'when the tool result reaches the model, the last event is PostToolUse', r.seen.atResult?.event ?? 'no state file');
    check(['Stop', 'SessionEnd'].includes(r.final?.event), 'after the turn: Stop or SessionEnd', r.final?.event ?? 'no state file');
    check(!!r.json?.session_id && r.final?.sid === r.json.session_id, "the state file is the session's", `${r.final?.sid} / ${r.json?.session_id}`);
    const leftovers = fs.existsSync(r.state) ? fs.readdirSync(r.state).filter((n) => n.endsWith('.tmp')) : [];
    check(leftovers.length === 0, 'no temp files left', leftovers.join(', '));
  } else {
    check(!bash.path, 'Git Bash is out of reach (as Claude Code looks for it)', bash.path);
    const r = await run('no Git Bash: hooks as installed by the extension (onFailure "continue")', undefined);
    check(r.out.code === 0 && r.json?.is_error === false, 'the turn ends normally', `exit ${r.out.code}, result: ${JSON.stringify(r.json?.result)}`);
    check(resultText(r.seen.result).includes(FILE_TEXT) && !r.seen.result?.is_error, 'the Read tool ran — the hooks stopped nothing', r.seen.result ? (resultText(r.seen.result).includes(FILE_TEXT) ? 'the file came back' : resultText(r.seen.result).slice(0, 300)) : 'no tool result');
    // what entries without onFailure do (hooks from 0.8 and earlier on such a machine): reported only
    const old = await run('no Git Bash: entries without onFailure (0.8 and earlier)', { type: 'command', command: hooks.HOOK_COMMAND, timeout: 5 });
    const text = resultText(old.seen.result);
    console.log(`entries without onFailure: the Read tool ${old.seen.result && !old.seen.result.is_error && text.includes(FILE_TEXT) ? 'ran' : `was stopped — ${text.split('\n')[0].slice(0, 120) || 'no tool result'}`}`);
  }
  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
