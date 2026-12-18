/**
 * Claude Code's registry of its running processes: <config dir>/sessions/<pid>.json, one file per
 * process (pid, sessionId, startedAt, …), written when it starts and removed when it exits — a
 * process that was killed may leave its file behind, so the pid is checked too, and a file of a
 * process that started before the system did (its pid may be another program's now) is left out.
 * Claude Code rewrites a file in place: one read empty or cut for a moment keeps what was read. The background
 * tasks of a session (core/tasks.ts) die with its process, and nothing about that is written into
 * its transcript. Pure Node, no VS Code imports, unit-tested.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { claudeHome } from './paths';

export interface LiveProcess {
  pid: number;
  sessionId: string;
  /** When the process started (ms); a task started before it belongs to an earlier process of the session. */
  startedAt?: number;
}

/** Is a process with this id running? (signal 0 only asks: ESRCH = none, EPERM = one of another user) */
export function pidAlive(pid: number): boolean {
  // 0 and negative ids mean process groups; above 32 bits the id would wrap around to one
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const FILE = /^\d{1,10}\.json$/;
/** A process counts as started before the system when this much before the boot time (clock and rounding). */
const BOOT_MARGIN_MS = 2 * 60 * 1000;

/** When the system started (ms): now minus its uptime, which counts sleep too (macOS, Linux, Windows). */
export const bootTime = (): number => Date.now() - os.uptime() * 1000;

function parseEntry(file: string): LiveProcess | undefined {
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!o || typeof o !== 'object' || !Number.isInteger(o.pid) || o.pid <= 0 || typeof o.sessionId !== 'string' || !o.sessionId) return undefined;
    return { pid: o.pid, sessionId: o.sessionId, ...(typeof o.startedAt === 'number' && o.startedAt > 0 ? { startedAt: o.startedAt } : {}) };
  } catch {
    return undefined; // being written: read again when it changes
  }
}

/** The registry, read when asked (once a refresh): a file only when it changed, its pid every time. */
export class ProcessRegistry {
  private files = new Map<string, { mtime: number; size: number; entry: LiveProcess }>();

  constructor(
    private readonly dir: () => string = () => path.join(claudeHome(), 'sessions'),
    private readonly alive: (pid: number) => boolean = pidAlive,
    private readonly booted: () => number = bootTime,
  ) {}

  /** Session id → its processes that run; undefined: there is no registry (Claude Code before it had one). */
  read(): Map<string, LiveProcess[]> | undefined {
    const dir = this.dir();
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      this.files.clear();
      return undefined;
    }
    const out = new Map<string, LiveProcess[]>();
    const present = new Set<string>();
    const since = this.booted() - BOOT_MARGIN_MS;
    for (const name of names) {
      if (!FILE.test(name)) continue;
      const file = path.join(dir, name);
      present.add(file);
      let c = this.files.get(file);
      let st: fs.Stats | undefined;
      try {
        st = fs.statSync(file);
      } catch {
        /* listed, but being replaced right now: as read before */
      }
      if (st && (!c || c.mtime !== st.mtimeMs || c.size !== st.size)) {
        // being rewritten (empty or cut for a moment): the entry read before stays, and this one is
        // read again next time (its time and size are not taken as read)
        const entry = parseEntry(file);
        if (entry) this.files.set(file, (c = { mtime: st.mtimeMs, size: st.size, entry }));
      }
      const e = c?.entry;
      // left behind by a process of before the system started: its pid may be another program's
      if (!e || (e.startedAt !== undefined && e.startedAt < since) || !this.alive(e.pid)) continue;
      const list = out.get(e.sessionId);
      if (list) list.push(e);
      else out.set(e.sessionId, [e]);
    }
    for (const f of [...this.files.keys()]) if (!present.has(f)) this.files.delete(f);
    return out;
  }
}
