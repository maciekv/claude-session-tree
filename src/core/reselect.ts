/**
 * Bringing back the selection of a session row that VS Code dropped: the row got another id
 * when its first sub-agent came (see SessionTreeProvider.getTreeItem). Pure state, unit-tested;
 * the view calls it from its events.
 */

/** How long a visible view waits for VS Code to report the emptied selection. */
export const RESELECT_MS = 5000;

export interface SelectedRow {
  kind: string;
  id?: string;
}

export class Reselect {
  private pending?: { id: string; until: number };

  /** Rows drawn again under another id: remember the session if it alone was selected. */
  redrawn(ids: readonly string[], selection: readonly SelectedRow[], visible: boolean, now: number): void {
    const sel = selection.length === 1 ? selection[0] : undefined;
    // a hidden view reports the emptied selection only when it is shown again
    // a session of this window's project, or of another one (sessionTree.showAllProjects)
    const session = sel && (sel.kind === 'session' || sel.kind === 'xsession');
    if (sel && session && sel.id && ids.includes(sel.id)) this.pending = { id: sel.id, until: visible ? now + RESELECT_MS : Infinity };
  }

  /** The view was shown: the restore waits a few seconds from now, not for ever. */
  shown(now: number): void {
    if (this.pending) this.pending.until = now + RESELECT_MS;
  }

  /**
   * The selection changed. Returns the session to select again: only when the selection went
   * empty in a visible view, in time. Any row picked meanwhile cancels the restore.
   */
  selectionChanged(count: number, visible: boolean, now: number): string | undefined {
    const p = this.pending;
    if (!p) return undefined;
    if (count) {
      this.pending = undefined;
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
