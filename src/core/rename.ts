/**
 * Renaming a session as Claude Code's /rename does: one line {"type":"custom-title",…} appended to
 * the end of its transcript — the same line, in the same key order, that Claude Code writes. Only for
 * a session no Claude Code process has open (the caller checks): a running one keeps its name in
 * memory and may write it again later. Nothing else in the file is touched, and no other file
 * (Claude Code's side file of the title is read only, see transcripts.ts sideTitleFile): the line at
 * the end wins over both. Pure Node, no VS Code imports, unit-tested.
 */
import * as fs from 'fs';

/**
 * What appending did: written; the transcript is gone, a link or not a file; it does not end with a
 * whole line or is empty (a Claude Code that just made it); it holds no message (a stub Claude Code
 * keeps beside the real transcript) — left as it is.
 */
export type AppendResult = 'ok' | 'missing' | 'unfinished' | 'stub';

/** The longest name Claude Code gives a session (it cuts a /rename name to this many characters). */
const MAX_NAME = 200;

/** The name as it is saved: one line, spaces collapsed, at most 200 characters as Claude Code keeps; '' when nothing is left. */
export function cleanSessionName(name: string): string {
  return [...name.replace(/\s+/g, ' ').trim()].slice(0, MAX_NAME).join('').trim();
}

/** Where a transcript's messages would show (Claude Code tells the real file from a stub the same way). */
const HEAD_BYTES = 64 * 1024;

/** The line Claude Code writes for a custom title (with its line break). */
export function customTitleLine(sessionId: string, title: string): string {
  return JSON.stringify({ type: 'custom-title', sessionId, customTitle: title }) + '\n';
}

/**
 * Appends the custom title to the transcript. Never creates the file (a transcript that went away
 * stays gone) and never writes after a line that is not finished (it would join the two lines).
 */
export function appendCustomTitle(file: string, sessionId: string, title: string): AppendResult {
  let fd: number;
  try {
    // no O_CREAT: a missing transcript is not made again; like Claude Code, a link is not followed
    // (and a FIFO does not block) — those flags exist off Windows only
    const c = fs.constants;
    fd = fs.openSync(file, c.O_RDWR | c.O_APPEND | (process.platform === 'win32' ? 0 : (c.O_NOFOLLOW ?? 0) | (c.O_NONBLOCK ?? 0)));
  } catch {
    return 'missing';
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return 'missing';
    if (st.size === 0) return 'unfinished';
    const last = Buffer.alloc(1);
    fs.readSync(fd, last, 0, 1, st.size - 1);
    if (last[0] !== 0x0a) return 'unfinished';
    const hasMessage = (from: number): boolean => {
      const chunk = Buffer.alloc(Math.min(HEAD_BYTES, st.size - from));
      const text = chunk.toString('utf8', 0, fs.readSync(fd, chunk, 0, chunk.length, from));
      return text.includes('"type":"user"') || text.includes('"type":"assistant"');
    };
    if (!hasMessage(0) && (st.size <= HEAD_BYTES || !hasMessage(st.size - HEAD_BYTES))) return 'stub';
    fs.writeSync(fd, customTitleLine(sessionId, title));
    return 'ok';
  } finally {
    fs.closeSync(fd);
  }
}
