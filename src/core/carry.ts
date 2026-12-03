/**
 * Carries folders and labels over when the extension's id changes: before the Marketplace it was
 * installed from a .vsix as local-dev.session-tree-for-claude-code. VS Code keeps workspaceState
 * per extension id, so a new id would start with an empty tree.
 *
 * Every version keeps a copy of the tree state in its own folder of the workspace's storage
 * (ExtensionContext.storageUri, named after the extension id). A new id with no state of its own
 * reads the copy an earlier id left in the folder next to it. No VS Code imports, unit-tested.
 */
import * as fs from 'fs';
import * as path from 'path';

/** Ids this extension had before, newest first. */
export const PREVIOUS_IDS: readonly string[] = ['local-dev.session-tree-for-claude-code'];
export const COPY_FILE = 'tree.json';
/** A tree state is a few KB; anything far larger is not ours. */
const MAX_COPY_BYTES = 4 * 1024 * 1024;

/** Writes the copy (a temp file renamed over the old one, readable only by the user). */
export function writeCopy(storageDir: string, state: unknown): void {
  fs.mkdirSync(storageDir, { recursive: true });
  const file = path.join(storageDir, COPY_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** The copy an earlier id of this extension left for this workspace, if there is one. */
export function readEarlierCopy(
  storageDir: string,
  ownId: string,
  ids: readonly string[] = PREVIOUS_IDS,
): { id: string; raw: unknown } | undefined {
  const parent = path.dirname(storageDir);
  for (const id of ids) {
    if (id.toLowerCase() === ownId.toLowerCase()) continue;
    const file = path.join(parent, id, COPY_FILE);
    try {
      if (fs.statSync(file).size > MAX_COPY_BYTES) continue;
      return { id, raw: JSON.parse(fs.readFileSync(file, 'utf8')) };
    } catch {
      /* none, or unreadable: try the next one */
    }
  }
  return undefined;
}
