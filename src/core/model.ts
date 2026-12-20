/**
 * Folders, placement of sessions and labels. Pure data + operations (mutate in place),
 * persisted by the extension in workspaceState. No VS Code imports, unit-tested.
 */
/**
 * The colours of folders (icon filled in it, name in it) and labels (session name in it) — one
 * palette, contributed as theme colours "sessionTree.color.<name>" (see scripts/icon-palette.json).
 */
export const COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'gray'] as const;
export type ColorName = (typeof COLORS)[number];
export const COLOR_NAMES: Record<ColorName, string> = {
  red: 'Red',
  orange: 'Orange',
  yellow: 'Yellow',
  green: 'Green',
  blue: 'Blue',
  purple: 'Purple',
  pink: 'Pink',
  gray: 'Grey',
};
export const isColorName = (x: unknown): x is ColorName => (COLORS as readonly unknown[]).includes(x);

export interface FolderDef {
  name: string;
  parent: string | null;
  color?: ColorName;
}

/** Key of the "Older" group in TreeState.collapsed (folder ids start with "f", so it cannot clash). */
export const OLDER_KEY = 'older';
/** Key of the "Hidden" group in TreeState.collapsed (like OLDER_KEY). */
export const HIDDEN_KEY = 'hidden';

export interface LabelDef {
  id: string;
  name: string;
  /** Colour of the session name; null = the normal text colour. */
  color: ColorName | null;
}

export interface TreeState {
  /** 1 = labels with git decoration colours (0.1–0.4), 2 = palette colours */
  v: 2;
  folders: Record<string, FolderDef>;
  /** sessionId → folderId */
  placement: Record<string, string>;
  /** sessionId → labelId */
  labels: Record<string, string>;
  /** sessionId → when the user last looked at it (ms) */
  seen: Record<string, number>;
  /**
   * sessionId → when the user marked it as unread (ms): it shows as finished, not seen yet, until it
   * is seen or something happens in it (core/status.ts unreadMarkHolds).
   */
  unread: Record<string, number>;
  /**
   * sessionId → when the user hid it (ms): it is listed under "Hidden" — its folder and label kept —
   * until it is unhidden or something happens in it (core/status.ts wokeSinceHidden).
   */
  hidden: Record<string, number>;
  /**
   * sessionId → its place among the pinned sessions of its folder (or of the top level): 1, 2, 3…
   * Pinned sessions come first in their folder, in this order, and stay there; the others follow,
   * ordered by their activity. A session placed by hand is pinned, and so is every session above
   * the spot (placeAt). Moving it to another folder unpins it. (States written before 0.18 have none.)
   */
  pins: Record<string, number>;
  labelDefs: LabelDef[];
  /** folderId (or OLDER_KEY, HIDDEN_KEY) → collapsed in the tree; missing = folders open, "Older" and "Hidden" closed */
  collapsed: Record<string, boolean>;
  /**
   * The default labels this state had untouched and unused were removed (0.16, once — see
   * normalize). A state made since then starts without any.
   */
  defaultLabelsPruned: true;
}

/**
 * The board columns every tree started with before 0.16 (now it starts without labels): kept to
 * remove them where nobody used or changed them (normalize), and for the row menu's one-click items
 * of those a tree still has. Only the stages where something is happening got a colour: "To do"
 * keeps the normal text colour and "Done" is dimmed (like a struck-through card), so they do not
 * compete with the status icons — orange (waiting for you) and green (finished, not seen) are left
 * out on purpose. src/test/icons.test.ts checks that these colours stay apart, also for colour blindness.
 */
export const DEFAULT_LABELS: LabelDef[] = [
  { id: 'todo', name: 'To do', color: null },
  { id: 'progress', name: 'In progress', color: 'blue' },
  { id: 'review', name: 'In review', color: 'pink' },
  { id: 'testing', name: 'Testing', color: 'yellow' },
  { id: 'done', name: 'Done', color: 'gray' },
];

/**
 * The row menu's "Label" submenu (package.json, fixed when the extension is built): which default
 * labels it lists in one click — those a tree still has under their default name — and how it
 * offers the others: "Other Label…" below those items, "Choose Label…" (the whole list) when none
 * of them is there; neither when there is no label at all.
 */
export function labelMenu(defs: readonly LabelDef[]): { shown: Record<string, boolean>; other: boolean; choose: boolean } {
  const isDefault = (l: LabelDef) => DEFAULT_LABELS.some((d) => d.id === l.id && d.name === l.name);
  const shown = Object.fromEntries(DEFAULT_LABELS.map((d) => [d.id, defs.some((l) => l.id === d.id && l.name === d.name)]));
  const anyShown = Object.values(shown).some(Boolean);
  const others = defs.some((l) => !isDefault(l));
  return { shown, other: anyShown && others, choose: !anyShown && others };
}

/** A default label as every tree got it: its id, name and colour unchanged. */
function untouchedDefault(l: LabelDef): boolean {
  return DEFAULT_LABELS.some((d) => d.id === l.id && d.name === l.name && d.color === l.color);
}

/** New labels get the first free colour in this order — status hues (orange, green) last. */
const SUGGEST_ORDER: ColorName[] = ['red', 'purple', 'blue', 'pink', 'yellow', 'gray', 'orange', 'green'];

/** Version 1 stored git decoration theme colours. */
const V1_COLORS: Record<string, ColorName> = {
  'gitDecoration.submoduleResourceForeground': 'blue',
  'gitDecoration.modifiedResourceForeground': 'yellow',
  'gitDecoration.conflictingResourceForeground': 'red',
  'gitDecoration.addedResourceForeground': 'green',
  'gitDecoration.deletedResourceForeground': 'red',
  'gitDecoration.renamedResourceForeground': 'green',
  'gitDecoration.stageModifiedResourceForeground': 'yellow',
};
/** The default labels of version 1 as they were created (they could not be renamed or recoloured). */
const V1_DEFAULTS: Record<string, [string, string]> = {
  todo: ['TODO', 'gitDecoration.submoduleResourceForeground'],
  progress: ['In progress', 'gitDecoration.modifiedResourceForeground'],
  testing: ['Testing', 'gitDecoration.conflictingResourceForeground'],
  done: ['Done', 'gitDecoration.addedResourceForeground'],
};

export function emptyState(): TreeState {
  return { v: 2, folders: {}, placement: {}, labels: {}, seen: {}, unread: {}, hidden: {}, pins: {}, labelDefs: [], collapsed: {}, defaultLabelsPruned: true };
}

/**
 * Whether the user made anything here: folders, sessions placed, labelled, hidden or pinned, labels
 * ("seen", "unread" and collapsed rows do not count). A tree starts without labels, and normalize
 * removes the defaults of older versions that nobody used or changed: any label left was made,
 * changed or used here.
 */
export function hasContent(s: TreeState): boolean {
  return (
    Object.keys(s.folders).length > 0 ||
    Object.keys(s.placement).length > 0 ||
    Object.keys(s.labels).length > 0 ||
    Object.keys(s.hidden).length > 0 ||
    Object.keys(s.pins).length > 0 ||
    s.labelDefs.length > 0
  );
}

const isObj = (x: unknown): x is Record<string, any> => typeof x === 'object' && x !== null && !Array.isArray(x);

/**
 * Was this stored before 0.16, so normalize removes its untouched, unused default labels? The store
 * writes it back at once then: the removal happens once, not on each load — a default label kept
 * because a session had it stays when that session gets another label later.
 */
export function prunesDefaultLabels(raw: unknown): boolean {
  return isObj(raw) && raw.defaultLabelsPruned !== true;
}

/** Defensive load of whatever was stored before. */
export function normalize(raw: unknown): TreeState {
  const s = emptyState();
  if (!isObj(raw)) return s;
  if (isObj(raw.folders)) {
    for (const [id, f] of Object.entries(raw.folders)) {
      if (isObj(f) && typeof f.name === 'string') {
        s.folders[id] = { name: f.name, parent: typeof f.parent === 'string' ? f.parent : null };
        if (isColorName(f.color)) s.folders[id].color = f.color;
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
  // (states written before 0.14 have no "unread" and "hidden")
  for (const key of ['seen', 'unread', 'hidden'] as const) {
    if (isObj(raw[key])) {
      for (const [k, v] of Object.entries(raw[key])) if (typeof v === 'number') s[key][k] = v;
    }
  }
  if (isObj(raw.pins)) {
    for (const [k, v] of Object.entries(raw.pins)) if (typeof v === 'number' && Number.isFinite(v)) s.pins[k] = v;
  }
  if (Array.isArray(raw.labelDefs)) {
    const v1 = raw.v !== 2;
    const defs: LabelDef[] = [];
    for (const l of raw.labelDefs) {
      if (!isObj(l) || typeof l.id !== 'string' || typeof l.name !== 'string' || defs.some((d) => d.id === l.id)) continue;
      const old = V1_DEFAULTS[l.id];
      if (v1 && old && l.name === old[0] && l.color === old[1]) {
        defs.push({ ...DEFAULT_LABELS.find((d) => d.id === l.id)! }); // untouched default of 0.1–0.4 → today's default
        continue;
      }
      const color = isColorName(l.color) ? l.color : typeof l.color === 'string' ? V1_COLORS[l.color] ?? null : null;
      defs.push({ id: l.id, name: l.name, color });
    }
    // 0.1–0.4 had no "In review" column
    const progress = defs.findIndex((d) => d.id === 'progress');
    if (v1 && progress >= 0 && !defs.some((d) => d.id === 'review')) defs.splice(progress + 1, 0, { ...DEFAULT_LABELS.find((d) => d.id === 'review')! });
    s.labelDefs = defs;
  }
  // Before 0.16 a state without labels (none stored, or all deleted) got the defaults back on load:
  // its sessions may still have one of them.
  const pruning = prunesDefaultLabels(raw);
  if (pruning && !s.labelDefs.length) s.labelDefs = DEFAULT_LABELS.map((l) => ({ ...l }));
  if (isObj(raw.collapsed)) {
    for (const [k, v] of Object.entries(raw.collapsed)) if (typeof v === 'boolean' && (k === OLDER_KEY || k === HIDDEN_KEY || s.folders[k])) s.collapsed[k] = v;
  }
  for (const [sid, fid] of Object.entries(s.placement)) if (!s.folders[fid]) delete s.placement[sid];
  for (const [sid, lid] of Object.entries(s.labels)) if (!s.labelDefs.some((l) => l.id === lid)) delete s.labels[sid];
  // 0.16: a tree starts without labels. A state of an earlier version loses the default labels it has
  // untouched (id, name and colour as they came, also those converted from 0.1–0.4 above) and unused
  // (no session has one); one in use, renamed or recoloured stays. Once: the result is marked.
  //
  // A field of its own marks it, not v: 3. Versions before 0.16 take any v other than 2 for a state
  // of 0.1–0.4 (they would put "In review" back and read colours as git ones), while they drop a field
  // they do not know when they write a state back — in a downgrade, in the copy an earlier id keeps
  // for a later one (core/carry), in the state another window publishes (core/projects). Such a state
  // comes back here unmarked and is pruned again: what that version did is read as it is, and the
  // defaults it puts back into a list left empty (as it always did) go again unless used by then.
  if (pruning) {
    const used = new Set(Object.values(s.labels));
    s.labelDefs = s.labelDefs.filter((l) => used.has(l.id) || !untouchedDefault(l));
  }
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
    delete s.pins[sid]; // another folder: there it is ordered by activity
  }
  delete s.folders[id];
  delete s.collapsed[id];
}

export function setFolderColor(s: TreeState, id: string, color: ColorName | null): void {
  const f = s.folders[id];
  if (!f) return;
  if (color && isColorName(color)) f.color = color;
  else delete f.color;
}

/** Is this folder (or OLDER_KEY, HIDDEN_KEY) collapsed in the tree? Folders start open, "Older" and "Hidden" closed. */
export function isCollapsed(s: TreeState, key: string): boolean {
  return s.collapsed[key] ?? (key === OLDER_KEY || key === HIDDEN_KEY);
}

/** Returns false (and changes nothing) when the move would put a folder inside itself. */
export function moveFolder(s: TreeState, id: string, parent: string | null): boolean {
  if (!s.folders[id]) return false;
  if (parent !== null && (!s.folders[parent] || isDescendant(s, parent, id))) return false;
  s.folders[id].parent = parent;
  return true;
}

/** Puts the session in a folder (null: the top level); in another folder than before it is no longer pinned. */
export function placeSession(s: TreeState, sessionId: string, folderId: string | null): void {
  const before = s.placement[sessionId] ?? null;
  if (folderId && s.folders[folderId]) s.placement[sessionId] = folderId;
  else delete s.placement[sessionId];
  if ((s.placement[sessionId] ?? null) !== before) delete s.pins[sessionId];
}

/**
 * The sessions of one folder (or of the top level) in the tree's order: the pinned ones first, by
 * their place, then the others in `auto` order (their activity).
 */
export function orderSessions<T extends { id: string }>(pins: Record<string, number>, sessions: readonly T[], auto: (a: T, b: T) => number): T[] {
  return [...sessions].sort((a, b) => {
    const pa = pins[a.id];
    const pb = pins[b.id];
    if (pa !== undefined && pb !== undefined) return pa - pb || auto(a, b);
    if (pa !== undefined) return -1;
    if (pb !== undefined) return 1;
    return auto(a, b);
  });
}

/**
 * Places sessions by hand: `moving` goes right below or right above `target`, both among `order` —
 * the sessions of one folder as the tree shows them. The moved sessions and every session above the
 * spot are pinned, so the spot holds: what is above it stays as it is now. Sessions pinned further
 * down stay pinned after them. The folder's pins are numbered again 1, 2, 3… in the new order; a
 * pinned session of the folder that is not in `order` (a hidden one) keeps its place after the same
 * session as before.
 * Returns false (and changes nothing) when there is nothing to move: no moving session in `order`,
 * or the target is one of them or not there.
 */
export function placeAt(s: TreeState, order: readonly string[], moving: readonly string[], target: string, below: boolean): boolean {
  const set = new Set(moving.filter((id) => order.includes(id)));
  if (!set.size || set.has(target) || !order.includes(target)) return false;
  const moved = order.filter((id) => set.has(id)); // in the order they are shown
  const rest = order.filter((id) => !set.has(id));
  const at = rest.indexOf(target) + (below ? 1 : 0);
  const next = [...rest.slice(0, at), ...moved, ...rest.slice(at)];
  const last = at + moved.length - 1;
  const pinned = next.filter((id, i) => i <= last || s.pins[id] !== undefined);
  // Pinned sessions of the folder the tree does not show now (hidden ones) keep their place: right
  // after the same session as before (or first), so they come back where they were.
  const folder = s.placement[target] ?? null;
  const before = Object.keys(s.pins)
    .filter((id) => (s.placement[id] ?? null) === folder)
    .sort((a, b) => s.pins[a] - s.pins[b]);
  const after = new Map<string | null, string[]>();
  let anchor: string | null = null;
  for (const id of before) {
    if (order.includes(id)) anchor = id;
    else after.set(anchor, [...(after.get(anchor) ?? []), id]);
  }
  const all = [...(after.get(null) ?? [])];
  for (const id of pinned) all.push(id, ...(after.get(id) ?? []));
  for (const id of next) if (!pinned.includes(id)) delete s.pins[id];
  all.forEach((id, i) => (s.pins[id] = i + 1));
  return true;
}

/** Moves sessions one place up (-1) or down (1) among `order` (one folder as the tree shows it) — placed by hand, as placeAt. */
export function moveBy(s: TreeState, order: readonly string[], moving: readonly string[], step: -1 | 1): boolean {
  const at = order.flatMap((id, i) => (moving.includes(id) ? [i] : []));
  if (!at.length) return false;
  if (step < 0) return at[0] > 0 && placeAt(s, order, moving, order[at[0] - 1], false);
  const last = at[at.length - 1];
  return last < order.length - 1 && placeAt(s, order, moving, order[last + 1], true);
}

/** Unpins sessions: they go back to the order by activity. Returns how many were pinned. */
export function unpin(s: TreeState, ids: readonly string[]): number {
  let n = 0;
  for (const id of ids) {
    if (s.pins[id] === undefined) continue;
    delete s.pins[id];
    n++;
  }
  return n;
}

/** Unpins every session of a folder (null: the top level), hidden ones too. Returns how many. */
export function unpinFolder(s: TreeState, folderId: string | null): number {
  return unpin(s, Object.keys(s.pins).filter((id) => (s.placement[id] ?? null) === folderId));
}

export function setLabel(s: TreeState, sessionId: string, labelId: string | null): void {
  if (labelId && s.labelDefs.some((l) => l.id === labelId)) s.labels[sessionId] = labelId;
  else delete s.labels[sessionId];
}

export function findLabelByName(s: TreeState, name: string): LabelDef | undefined {
  return s.labelDefs.find((l) => l.name.toLowerCase() === name.trim().toLowerCase());
}

/** A colour no label uses yet (status hues last); all taken → round robin. */
export function suggestLabelColor(s: TreeState): ColorName {
  const used = new Set(s.labelDefs.map((l) => l.color));
  return SUGGEST_ORDER.find((c) => !used.has(c)) ?? SUGGEST_ORDER[s.labelDefs.length % SUGGEST_ORDER.length];
}

/** A label with this name (case-insensitive) is returned as it is. */
export function addLabel(s: TreeState, name: string, color?: ColorName | null): LabelDef {
  const existing = findLabelByName(s, name);
  if (existing) return existing;
  const def: LabelDef = { id: newId('l'), name: name.trim(), color: color === undefined ? suggestLabelColor(s) : isColorName(color) ? color : null };
  s.labelDefs.push(def);
  return def;
}

/** false: empty name or another label already has it. */
export function renameLabel(s: TreeState, id: string, name: string): boolean {
  const def = s.labelDefs.find((l) => l.id === id);
  const other = findLabelByName(s, name);
  if (!def || !name.trim() || (other && other.id !== id)) return false;
  def.name = name.trim();
  return true;
}

export function setLabelColor(s: TreeState, id: string, color: ColorName | null): void {
  const def = s.labelDefs.find((l) => l.id === id);
  if (def) def.color = isColorName(color) ? color : null;
}

/** Removes the label from the list and from every session; returns how many sessions had it. */
export function deleteLabel(s: TreeState, id: string): number {
  let n = 0;
  for (const [sid, lid] of Object.entries(s.labels)) {
    if (lid === id) {
      delete s.labels[sid];
      n++;
    }
  }
  s.labelDefs = s.labelDefs.filter((l) => l.id !== id);
  return n;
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

/**
 * The session a Claude Code tab shows, for the tree to select when you switch to the tab
 * (sessionTree.revealActiveSession): only the one session with that title, and not a hidden one.
 * Two sessions of one title — a hidden one among them — leave it open which one the tab shows: none.
 */
export function sessionShownInTab(tabLabel: string, sessions: readonly { id: string; title: string; hidden?: boolean }[]): string | undefined {
  const shown = sessions.filter((s) => tabShowsTitle(tabLabel, s.title));
  return shown.length === 1 && !shown[0].hidden ? shown[0].id : undefined;
}
