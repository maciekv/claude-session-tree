/**
 * Bringing back the selection of a session row that VS Code dropped: the row got another id
 * when its first sub-agent came (see SessionTreeProvider.getTreeItem). Pure state, unit-tested;
 * the view calls it from its events.
 */

/** How long a visible view waits for VS Code to report the emptied selection. */
export const RESELECT_MS = 5000;
/**
 * A row the extension selected (⌥⌘J): how long a redraw already on its way may still drop it and
 * have it brought back — and once VS Code reported the row selected, how much longer.
 */
export const CHOSEN_MS = 1500;
export const REPORTED_MS = 1000;

export interface SelectedRow {
  kind: string;
  id?: string;
}

/** A session row of this window's project, or of another one (sessionTree.showAllProjects). */
const isSession = (row: SelectedRow): boolean => row.kind === 'session' || row.kind === 'xsession';

export class Reselect {
  private pending?: { id: string; until: number; chosen: boolean };

  /** Rows drawn again under another id: remember the session if it alone was selected. */
  redrawn(ids: readonly string[], selection: readonly SelectedRow[], visible: boolean, now: number): void {
    const sel = selection.length === 1 ? selection[0] : undefined;
    if (!sel || !isSession(sel) || !sel.id || !ids.includes(sel.id)) return;
    // the row the extension is selecting wins over the one still shown until its reveal lands
    const p = this.pending;
    if (p?.chosen && now <= p.until && p.id !== sel.id) return;
    // a hidden view reports the emptied selection only when it is shown again
    this.pending = { id: sel.id, until: visible ? now + RESELECT_MS : Infinity, chosen: false };
  }

  /**
   * The extension selected a session row on purpose (⌥⌘J): that row is the one to bring back, not
   * an earlier one, if a redraw fired just before drops it when VS Code draws it — for a moment only.
   */
  selected(id: string, now: number): void {
    this.pending = { id, until: now + CHOSEN_MS, chosen: true };
  }

  /** The extension selects a row that is not a session (a new folder): nothing to bring back over it. */
  cancel(): void {
    this.pending = undefined;
  }

  /** The view was shown: the restore waits a few seconds from now, not for ever. A jump's moment is over. */
  shown(now: number): void {
    if (this.pending?.chosen) this.pending = undefined;
    else if (this.pending) this.pending.until = now + RESELECT_MS;
  }

  /**
   * The selection changed. Returns the session to select again: only when the selection went
   * empty in a visible view, in time. Any other row picked meanwhile cancels the restore; the row
   * itself reported as selected keeps it a moment longer only (a redraw on its way can drop it).
   */
  selectionChanged(selection: readonly SelectedRow[], visible: boolean, now: number): string | undefined {
    const p = this.pending;
    if (!p) return undefined;
    if (selection.length) {
      const same = selection.length === 1 && isSession(selection[0]) && selection[0].id === p.id;
      if (same) p.until = Math.min(p.until, now + REPORTED_MS);
      else this.pending = undefined;
      return undefined;
    }
    if (!visible) return undefined;
    this.pending = undefined;
    return now <= p.until ? p.id : undefined;
  }

  get waiting(): boolean {
    return this.pending !== undefined;
  }
}
