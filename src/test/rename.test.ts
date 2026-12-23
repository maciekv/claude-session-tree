/** Rename… as Claude Code's /rename (core/rename) and the titles from Claude Code's side file (core/transcripts). */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { appendCustomTitle, cleanSessionName, customTitleLine } from '../core/rename';
import { extractTitle, readSideTitle, sideTitleFile, TranscriptCache } from '../core/transcripts';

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
  const empty = path.join(dir, 'empty.jsonl');
  fs.writeFileSync(empty, '');
  assert.equal(appendCustomTitle(empty, ID, 'X'), 'ok');
  assert.equal(cleanSessionName('  a \n b\tc  '), 'a b c');
  assert.equal(cleanSessionName(' \n '), '');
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
