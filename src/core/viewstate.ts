/**
 * What the view remembers about its rows that is not part of the tree itself — today which session
 * rows you collapsed. Kept under its own workspaceState key, apart from TreeState: it never goes
 * into the copy of the tree (core/carry) and is never mixed with folders and labels.
 * Pure module (the storage is passed in), unit-tested.
 *
 * Rows are keyed by kind: "s:<session id>", "p:<project>" (a project row, which may start
 * collapsed), "o:<session id>" (a session of another project). Each kind passes its own default:
 * only a state that differs from the default is kept.
 */

/** The part of vscode.Memento this needs. */
export interface MementoLike {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

export const VIEW_STATE_KEY = 'sessionTree.viewState.v1';

/** Remembered rows at most (oldest dropped first) — ids of sessions that are gone are pruned anyway. */
const MAX_ROWS = 5000;

export interface ViewState {
  v: 1;
  /** row key → collapsed (only rows whose state differs from their default) */
  collapsed: Record<string, boolean>;
}

/** Key of a session row. */
export const sessionRowKey = (id: string): string => `s:${id}`;
/** Key of a project row (sessionTree.showAllProjects), by the hash of the project's key. */
export const projectRowKey = (hash: string): string => `p:${hash}`;
/** Key of a session row of another project (pruned apart from this window's sessions). */
export const otherSessionRowKey = (id: string): string => `o:${id}`;

export function normalizeViewState(raw: unknown): ViewState {
  const s: ViewState = { v: 1, collapsed: {} };
  const c = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as { collapsed?: unknown }).collapsed : undefined;
  if (typeof c !== 'object' || c === null || Array.isArray(c)) return s;
  for (const [k, v] of Object.entries(c)) if (typeof v === 'boolean' && k) s.collapsed[k] = v;
  return s;
}

export class ViewStateStore {
  private state: ViewState;

  constructor(private readonly memento?: MementoLike) {
    this.state = normalizeViewState(memento?.get(VIEW_STATE_KEY));
  }

  isCollapsed(key: string, byDefault: boolean): boolean {
    return this.state.collapsed[key] ?? byDefault;
  }

  /** Remembers the row's state; returns whether anything changed. */
  setCollapsed(key: string, collapsed: boolean, byDefault: boolean): boolean {
    const c = this.state.collapsed;
    if (collapsed === byDefault) {
      if (!(key in c)) return false;
      delete c[key];
    } else {
      if (c[key] === collapsed) return false;
      delete c[key]; // re-added last: the newest stays when the list is cut
      c[key] = collapsed;
      const keys = Object.keys(c);
      for (const k of keys.slice(0, Math.max(0, keys.length - MAX_ROWS))) delete c[k];
    }
    this.save();
    return true;
  }

  /** Forgets rows of one kind (prefix) that are not in `keep`; returns how many went. */
  prune(prefix: string, keep: ReadonlySet<string>): number {
    let n = 0;
    for (const k of Object.keys(this.state.collapsed)) {
      if (k.startsWith(prefix) && !keep.has(k)) {
        delete this.state.collapsed[k];
        n++;
      }
    }
    if (n) this.save();
    return n;
  }

  /** Remembered row keys of one kind. */
  keys(prefix: string): string[] {
    return Object.keys(this.state.collapsed).filter((k) => k.startsWith(prefix));
  }

  private save(): void {
    void this.memento?.update(VIEW_STATE_KEY, this.state);
  }
}
