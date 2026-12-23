/**
 * Renaming a session as Claude Code's /rename does: one line {"type":"custom-title",…} appended to
 * the end of its transcript — the same line, in the same key order, that Claude Code writes. Only for
 * a session no Claude Code process has open (the caller checks): a running one keeps its name in
 * memory and may write it again later. Nothing else in the file is touched, and no other file
 * (Claude Code's side file of the title is read only, see transcripts.ts sideTitleFile): the line at
 * the end wins over both. Pure Node, no VS Code imports, unit-tested.
 */
import * as fs from 'fs';

/** What appending did: written, the transcript is gone, or it does not end with a whole line (left as it is). */
export type AppendResult = 'ok' | 'missing' | 'unfinished';

/** The name as it is saved: one line, spaces collapsed; '' when nothing is left. */
export function cleanSessionName(name: string): string {
  return name.replace(/\s+/g, ' ').trim();
}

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
    // no O_CREAT: a missing transcript is not made again
    fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_APPEND);
  } catch {
    return 'missing';
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size > 0) {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) return 'unfinished';
    }
    fs.writeSync(fd, customTitleLine(sessionId, title));
    return 'ok';
  } finally {
    fs.closeSync(fd);
  }
}
