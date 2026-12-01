/**
 * Folders, placement of sessions and labels. Pure data + operations (mutate in place),
 * persisted by the extension in workspaceState. No VS Code imports, unit-tested.
 */
/** Colours a folder can have (icon filled in it, name in it); ids of contributed theme colours. */
export const FOLDER_COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'gray'] as const;
export type FolderColor = (typeof FOLDER_COLORS)[number];
export const FOLDER_COLOR_NAMES: Record<FolderColor, string> = {
  red: 'Red',
  orange: 'Orange',
  yellow: 'Yellow',
  green: 'Green',
  blue: 'Blue',
  purple: 'Purple',
  pink: 'Pink',
  gray: 'Grey',
};
export const isFolderColor = (x: unknown): x is FolderColor => (FOLDER_COLORS as readonly unknown[]).includes(x);

export interface FolderDef {
  name: string;
  parent: string | null;
  color?: FolderColor;
}

/** Key of the "Older" group in TreeState.collapsed (folder ids start with "f", so it cannot clash). */
export const OLDER_KEY = 'older';

export interface LabelDef {
  id: string;
  name: string;
  /** VS Code theme colour id used for the label (git decoration colours read well in every theme). */
  color: string;
}

export interface TreeState {
  v: 1;
  folders: Record<string, FolderDef>;
  /** sessionId → folderId */
  placement: Record<string, string>;
  /** sessionId → labelId */
  labels: Record<string, string>;
  /** sessionId → when the user last looked at it (ms) */
  seen: Record<string, number>;
  labelDefs: LabelDef[];
  /** folderId (or OLDER_KEY) → collapsed in the tree; missing = folders open, "Older" closed */
  collapsed: Record<string, boolean>;
}

export const LABEL_COLORS = [
  'gitDecoration.submoduleResourceForeground',
  'gitDecoration.modifiedResourceForeground',
  'gitDecoration.conflictingResourceForeground',
  'gitDecoration.addedResourceForeground',
  'gitDecoration.deletedResourceForeground',
  'gitDecoration.renamedResourceForeground',
  'gitDecoration.stageModifiedResourceForeground',
];

export const DEFAULT_LABELS: LabelDef[] = [
  { id: 'todo', name: 'TODO', color: LABEL_COLORS[0] },
  { id: 'progress', name: 'In progress', color: LABEL_COLORS[1] },
  { id: 'testing', name: 'Testing', color: LABEL_COLORS[2] },
  { id: 'done', name: 'Done', color: LABEL_COLORS[3] },
];

export function emptyState(): TreeState {
  return { v: 1, folders: {}, placement: {}, labels: {}, seen: {}, labelDefs: DEFAULT_LABELS.map((l) => ({ ...l })), collapsed: {} };
}

const isObj = (x: unknown): x is Record<string, any> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Defensive load of whatever was stored before. */
export function normalize(raw: unknown): TreeState {
  const s = emptyState();
  if (!isObj(raw)) return s;
  if (isObj(raw.folders)) {
    for (const [id, f] of Object.entries(raw.folders)) {
      if (isObj(f) && typeof f.name === 'string') {
        s.folders[id] = { name: f.name, parent: typeof f.parent === 'string' ? f.parent : null };
        if (isFolderColor(f.color)) s.folders[id].color = f.color;
      }
    }
    // parents that no longer exist, and cycles, go to the root
    for (const [id, f] of Object.entries(s.folders)) {
      if (f.parent !== null && (!s.folders[f.parent] || isDescendant(s, f.parent, id))) f.parent = null;
    }
  }
  for (const key of ['placement', 'labels'] as const) {
    if (isObj(raw[key])) {
      for (const [k, v] of Object.entries(raw[key])) if (typeof v === 'string') s[key][k] = v;
    }
  }
  if (isObj(raw.seen)) {
    for (const [k, v] of Object.entries(raw.seen)) if (typeof v === 'number') s.seen[k] = v;
  }
  if (Array.isArray(raw.labelDefs)) {
    const defs = raw.labelDefs.filter(
      (l: any) => isObj(l) && typeof l.id === 'string' && typeof l.name === 'string' && typeof l.color === 'string',
    ) as LabelDef[];
    if (defs.length) s.labelDefs = defs.map((l) => ({ id: l.id, name: l.name, color: l.color }));
  }
  if (isObj(raw.collapsed)) {
    for (const [k, v] of Object.entries(raw.collapsed)) if (typeof v === 'boolean' && (k === OLDER_KEY || s.folders[k])) s.collapsed[k] = v;
  }
  for (const [sid, fid] of Object.entries(s.placement)) if (!s.folders[fid]) delete s.placement[sid];
  for (const [sid, lid] of Object.entries(s.labels)) if (!s.labelDefs.some((l) => l.id === lid)) delete s.labels[sid];
  return s;
}

export function newId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Is `node` equal to `ancestor` or somewhere below it? */
export function isDescendant(s: TreeState, node: string, ancestor: string): boolean {
  let cur: string | null = node;
  const guard = new Set<string>();
  while (cur !== null && !guard.has(cur)) {
    if (cur === ancestor) return true;
    guard.add(cur);
    cur = s.folders[cur]?.parent ?? null;
  }
  return false;
}

export function addFolder(s: TreeState, name: string, parent: string | null): string {
  const id = newId('f');
  s.folders[id] = { name: name.trim() || 'New folder', parent: parent && s.folders[parent] ? parent : null };
  return id;
}

export function renameFolder(s: TreeState, id: string, name: string): void {
  if (s.folders[id] && name.trim()) s.folders[id].name = name.trim();
}

/** Deletes a folder; its sub-folders and sessions move to its parent. */
export function deleteFolder(s: TreeState, id: string): void {
  const f = s.folders[id];
  if (!f) return;
  for (const child of Object.values(s.folders)) if (child.parent === id) child.parent = f.parent;
  for (const [sid, fid] of Object.entries(s.placement)) {
    if (fid !== id) continue;
    if (f.parent) s.placement[sid] = f.parent;
    else delete s.placement[sid];
  }
  delete s.folders[id];
  delete s.collapsed[id];
}

export function setFolderColor(s: TreeState, id: string, color: FolderColor | null): void {
  const f = s.folders[id];
  if (!f) return;
  if (color && isFolderColor(color)) f.color = color;
  else delete f.color;
}

/** Is this folder (or OLDER_KEY) collapsed in the tree? Folders start open, "Older" closed. */
export function isCollapsed(s: TreeState, key: string): boolean {
  return s.collapsed[key] ?? key === OLDER_KEY;
}

/** Returns false (and changes nothing) when the move would put a folder inside itself. */
export function moveFolder(s: TreeState, id: string, parent: string | null): boolean {
  if (!s.folders[id]) return false;
  if (parent !== null && (!s.folders[parent] || isDescendant(s, parent, id))) return false;
  s.folders[id].parent = parent;
  return true;
}

export function placeSession(s: TreeState, sessionId: string, folderId: string | null): void {
  if (folderId && s.folders[folderId]) s.placement[sessionId] = folderId;
  else delete s.placement[sessionId];
}

export function setLabel(s: TreeState, sessionId: string, labelId: string | null): void {
  if (labelId && s.labelDefs.some((l) => l.id === labelId)) s.labels[sessionId] = labelId;
  else delete s.labels[sessionId];
}

export function addLabel(s: TreeState, name: string): LabelDef {
  const existing = s.labelDefs.find((l) => l.name.toLowerCase() === name.trim().toLowerCase());
  if (existing) return existing;
  const def: LabelDef = { id: newId('l'), name: name.trim(), color: LABEL_COLORS[s.labelDefs.length % LABEL_COLORS.length] };
  s.labelDefs.push(def);
  return def;
}

export function childFolders(s: TreeState, parent: string | null): string[] {
  return Object.entries(s.folders)
    .filter(([, f]) => f.parent === parent)
    .sort(([, a], [, b]) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
    .map(([id]) => id);
}

export function folderPath(s: TreeState, id: string): string {
  const parts: string[] = [];
  let cur: string | null = id;
  const guard = new Set<string>();
  while (cur && s.folders[cur] && !guard.has(cur)) {
    guard.add(cur);
    parts.unshift(s.folders[cur].name);
    cur = s.folders[cur].parent;
  }
  return parts.join(' / ');
}

/**
 * Does a Claude Code tab show this session? Claude Code shortens long tab titles with "…",
 * so the title matches exactly or by the part before the "…".
 */
export function tabShowsTitle(tabLabel: string, title: string): boolean {
  const label = tabLabel.replace(/\s+/g, ' ').trim();
  return label === title || (label.length > 1 && label.endsWith('…') && title.startsWith(label.slice(0, -1)));
}
