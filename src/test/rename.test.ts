/** Rename… as Claude Code's /rename (core/rename) and the titles from Claude Code's side file (core/transcripts). */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { appendCustomTitle, cleanSessionName, customTitleLine } from '../core/rename';
import { extractTitle, fullTitle, readSideTitle, sideTitleFile, TranscriptCache } from '../core/transcripts';

const ID = '44444444-0000-4000-8000-000000000001';
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'st-rename-'));
const line = (o: object): string => JSON.stringify(o) + '\n';
const START =
  line({ type: 'user', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'user', content: 'Work' } }) +
  line({ type: 'assistant', timestamp: '2026-12-01T10:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }] } }) +
  line({ type: 'ai-title', aiTitle: 'From the AI' });
const touch = (f: string, s: number): void => fs.utimesSync(f, s, s);

test('rename: the line Claude Code writes, appended at the end — never after a cut line, never a new file', () => {
  const dir = tmp();
  const file = path.join(dir, `${ID}.jsonl`);
  fs.writeFileSync(file, START);
  assert.equal(customTitleLine(ID, 'New name'), `{"type":"custom-title","sessionId":"${ID}","customTitle":"New name"}\n`, 'the keys in the order Claude Code writes them');
  assert.equal(appendCustomTitle(file, ID, 'New name'), 'ok');
  assert.equal(fs.readFileSync(file, 'utf8'), START + customTitleLine(ID, 'New name'), 'only appended');
  const cache = new TranscriptCache();
  assert.equal(cache.read(file)?.title, 'New name');
  assert.equal(cache.read(file)?.lastMessageAt, Date.parse('2026-12-01T10:00:05.000Z'), 'not a message: the last activity stays');
  assert.equal(appendCustomTitle(file, ID, 'Fix "quotes" \\ and ąę'), 'ok');
  assert.equal(new TranscriptCache().read(file)?.title, 'Fix "quotes" \\ and ąę', 'the last one counts; JSON-safe');
  // a transcript whose last line is not finished: left as it is
  const cut = path.join(dir, 'cut.jsonl');
  fs.writeFileSync(cut, START + '{"type":"assis');
  assert.equal(appendCustomTitle(cut, ID, 'X'), 'unfinished');
  assert.equal(fs.readFileSync(cut, 'utf8'), START + '{"type":"assis');
  // one that went away is not made again
  const gone = path.join(dir, 'gone.jsonl');
  assert.equal(appendCustomTitle(gone, ID, 'X'), 'missing');
  assert.equal(fs.existsSync(gone), false);
  // an empty one (a Claude Code that just made it), one without a message (a stub beside the real transcript)
  const empty = path.join(dir, 'empty.jsonl');
  fs.writeFileSync(empty, '');
  assert.equal(appendCustomTitle(empty, ID, 'X'), 'unfinished');
  assert.equal(fs.readFileSync(empty, 'utf8'), '');
  const stub = path.join(dir, 'stub.jsonl');
  fs.writeFileSync(stub, customTitleLine(ID, 'Only a title'));
  assert.equal(appendCustomTitle(stub, ID, 'X'), 'stub');
  assert.equal(fs.readFileSync(stub, 'utf8'), customTitleLine(ID, 'Only a title'));
  // a message only after a long start of other lines: still a transcript
  const late = path.join(dir, 'late.jsonl');
  fs.writeFileSync(late, line({ type: 'summary', summary: 'x'.repeat(70 * 1024) }) + START);
  assert.equal(appendCustomTitle(late, ID, 'Late'), 'ok');
  // not a file, a link: nothing written (a link is not followed off Windows)
  const folder = path.join(dir, 'folder.jsonl');
  fs.mkdirSync(folder);
  assert.equal(appendCustomTitle(folder, ID, 'X'), 'missing');
  if (process.platform !== 'win32') {
    const link = path.join(dir, 'link.jsonl');
    fs.symlinkSync(file, link);
    const before = fs.readFileSync(file, 'utf8');
    assert.equal(appendCustomTitle(link, ID, 'X'), 'missing');
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'its target untouched');
  }
  assert.equal(cleanSessionName('  a \n b\tc  '), 'a b c');
  assert.equal(cleanSessionName(' \n '), '');
  assert.equal([...cleanSessionName('ą'.repeat(250))].length, 200, 'cut as Claude Code cuts a name');
});

test('transcripts: a file of 64–256 KB is read from its end — its title and last message are not those of its start', () => {
  const dir = tmp();
  const file = path.join(dir, `${ID}.jsonl`);
  let body = line({ type: 'user', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'user', content: 'Start' } });
  while (Buffer.byteLength(body) < 150 * 1024) {
    body += line({ type: 'assistant', timestamp: '2026-12-01T10:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(1000) }] } });
  }
  body += line({ type: 'user', timestamp: '2026-12-01T11:00:00.000Z', message: { role: 'user', content: 'Late prompt' } });
  fs.writeFileSync(file, body);
  const cache = new TranscriptCache();
  assert.equal(cache.read(file)?.lastMessageAt, Date.parse('2026-12-01T11:00:00.000Z'), 'the last message, at the end');
  assert.equal(cache.read(file)?.lastPrompt, 'Late prompt');
  appendCustomTitle(file, ID, 'Renamed at the end');
  assert.equal(cache.read(file)?.title, 'Renamed at the end');
});

test('titles: a custom title far from both ends gives way to the side file; the full name for the box', () => {
  const dir = tmp();
  const file = path.join(dir, `${ID}.jsonl`);
  const filler = line({ type: 'assistant', timestamp: '2026-12-01T10:00:06.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(1000) }] } });
  // in the middle: past the first 64 KB, ~300 KB before the end (past the tail read)
  let body = START + filler.repeat(80) + line({ type: 'custom-title', sessionId: ID, customTitle: 'Far in the middle' });
  body += filler.repeat(300);
  fs.writeFileSync(file, body);
  assert.equal(new TranscriptCache().read(file)?.title, 'From the AI', 'not read: the AI title from the start, as before');
  const side = sideTitleFile(file);
  fs.mkdirSync(path.dirname(side));
  fs.writeFileSync(side, JSON.stringify({ customTitle: 'In the side file' }));
  assert.equal(new TranscriptCache().read(file)?.title, 'In the side file');
  // within the tail (wider than Claude Code's list reads): the tail's custom title, as a Claude tab shows it
  const near = path.join(dir, `${ID.replace(/1$/, '2')}.jsonl`);
  fs.writeFileSync(near, START + filler.repeat(80) + line({ type: 'custom-title', customTitle: 'Near the end' }) + filler.repeat(100));
  assert.equal(new TranscriptCache().read(near)?.title, 'Near the end');
  const long = 'L'.repeat(150);
  appendCustomTitle(file, ID, long);
  const title = new TranscriptCache().read(file)?.title ?? '';
  assert.equal(title.length, 120, 'the tree cuts it');
  assert.ok(title.endsWith('…'));
  assert.equal(fullTitle(file), long, 'the box gets it whole');
});

test("titles: Claude Code's side file counts after a custom title in the tail, before one in the head and the AI one; read again when it changes", () => {
  const head = [line({ type: 'custom-title', customTitle: 'In the head' }).trim()];
  const tail = [line({ type: 'custom-title', customTitle: 'In the tail' }).trim()];
  const ai = [line({ type: 'ai-title', aiTitle: 'AI' }).trim()];
  assert.equal(extractTitle(head, [], 'Side'), 'Side');
  assert.equal(extractTitle(head, tail, 'Side'), 'In the tail');
  assert.equal(extractTitle(ai, [], 'Side'), 'Side');
  assert.equal(extractTitle(ai, [], '  '), 'AI', 'an empty one does not count');
  assert.equal(extractTitle(ai, []), 'AI', 'without a side file as before');
  const dir = tmp();
  const file = path.join(dir, `${ID}.jsonl`);
  fs.writeFileSync(file, START);
  touch(file, 1_800_000_000);
  const side = sideTitleFile(file);
  assert.equal(side, path.join(dir, ID, 'custom-title.json'));
  const cache = new TranscriptCache();
  assert.equal(cache.read(file)?.title, 'From the AI');
  fs.mkdirSync(path.dirname(side));
  fs.writeFileSync(side, JSON.stringify({ customTitle: 'From the side file', by: 'host', at: '2026-12-20T10:00:00.000Z' }));
  touch(side, 1_800_000_100);
  assert.equal(cache.read(file)?.title, 'From the side file', 'read again: only the side file changed');
  fs.writeFileSync(side, '{"customTitle": 5}');
  touch(side, 1_800_000_200);
  assert.equal(cache.read(file)?.title, 'From the AI', 'not that shape: not used');
  fs.writeFileSync(side, 'not json');
  touch(side, 1_800_000_300);
  assert.equal(cache.read(file)?.title, 'From the AI');
  assert.equal(readSideTitle(path.join(dir, 'none.json')), undefined);
  fs.writeFileSync(side, JSON.stringify({ customTitle: 'Old name' }));
  touch(side, 1_800_000_400);
  appendCustomTitle(file, ID, 'Renamed here');
  assert.equal(cache.read(file)?.title, 'Renamed here', 'the line at the end wins over the side file');
});
