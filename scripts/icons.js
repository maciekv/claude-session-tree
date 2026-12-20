#!/usr/bin/env node
/*
 * Generates every session icon from one drawing: the two speech bubbles of the idle conversation
 * icon (codicon comment-discussion), so all states look like one set.
 *
 * media/working/w<N>-<dark|light>.svg — working: both bubbles blink alternately in changing colours.
 *   SVG images cannot run scripts, so "random" = each bubble has its own period (the rhythm never
 *   repeats exactly) and every session gets one of VARIANTS variants picked by its id.
 * media/status/<state>-<dark|light>.svg — the same bubbles; the state lights up the front bubble:
 *   waiting = filled orange with "?" cut out (Claude asks you), done = filled green with a check cut
 *   out, stale = dashed amber outline (the connection broke off).
 */
const fs = require('fs');
const path = require('path');

const VARIANTS = 8;
// Colours live in scripts/icon-palette.json; src/test/icons.test.ts checks them (contrast with the
// sidebar, working colours never a status hue, finished vs waiting apart for colour blindness).
const COLORS = require('./icon-palette.json');
const PALETTE = COLORS.working; // cool hues only: green / orange / amber are status colours, red is errors
// back bubble (upper right) and front bubble (lower left), 1 px strokes on half pixels
const BACK = 'M7 1.5H13A1.5 1.5 0 0 1 14.5 3V7A1.5 1.5 0 0 1 13 8.5V10.5L11 8.5H7A1.5 1.5 0 0 1 5.5 7V3A1.5 1.5 0 0 1 7 1.5Z';
const FRONT = 'M3 5.5H9A1.5 1.5 0 0 1 10.5 7V11A1.5 1.5 0 0 1 9 12.5H5L3 14.5V12.5A1.5 1.5 0 0 1 1.5 11V7A1.5 1.5 0 0 1 3 5.5Z';

// small seeded PRNG so the files are the same on every build
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}
const shuffled = (arr, r) => {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
const fmt = (n) => Number(n.toFixed(2));

/** One bubble: bright → dims → colour switches while dim → bright again. */
function bubble(d, colors, period, begin, mask) {
  const switchAt = fmt(begin - period * 0.25); // colour changes at the dimmest moment (75% of each blink)
  return (
    `  <path d="${d}" fill="none" stroke="${colors[0]}" stroke-width="1" stroke-linejoin="round"${mask ? ' mask="url(#m)"' : ''}>\n` +
    `    <animate attributeName="opacity" values="1;1;.2;1" keyTimes="0;.5;.75;1" dur="${fmt(period)}s" begin="${fmt(begin)}s" repeatCount="indefinite"/>\n` +
    `    <animate attributeName="stroke" values="${colors.join(';')}" calcMode="discrete" dur="${fmt(period * colors.length)}s" begin="${switchAt}s" repeatCount="indefinite"/>\n` +
    `  </path>\n`
  );
}

const out = path.join(__dirname, '..', 'media', 'working');
fs.mkdirSync(out, { recursive: true });
for (let v = 0; v < VARIANTS; v++) {
  const r = rng(1000 + v * 7919);
  const pFront = 1.2 + r() * 0.8; // 1.2–2.0 s
  let pBack = 1.4 + r() * 0.9; // 1.4–2.3 s
  if (Math.abs(pBack - pFront) < 0.3) pBack += 0.35; // different tempo = alternating, never in sync
  const order = shuffled(PALETTE.dark.map((_, i) => i), r);
  const frontIdx = order;
  const backIdx = shuffled(order, r);
  const offFront = -r() * pFront;
  const offBack = offFront - pBack / 2; // start half a blink apart: one dims while the other shines
  for (const theme of ['dark', 'light']) {
    const pal = PALETTE[theme];
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">\n` +
      `  <mask id="m"><rect width="16" height="16" fill="#fff"/><path d="${FRONT}" fill="#000" stroke="#000" stroke-width="2.4" stroke-linejoin="round"/></mask>\n` +
      bubble(BACK, backIdx.map((i) => pal[i]), pBack, offBack, true) +
      bubble(FRONT, frontIdx.map((i) => pal[i]), pFront, offFront, false) +
      `</svg>\n`;
    fs.writeFileSync(path.join(out, `w${v}-${theme}.svg`), svg);
  }
}
console.log(`${VARIANTS * 2} icons in ${out}`);

// ---- status icons -------------------------------------------------------------------------------
// fg = VS Code's icon colour (Dark / Light Modern); orange = waiting, green = finished, yellow = no signal.
const STATUS_COLORS = COLORS.status;

// Glyphs cut out of the filled front bubble (the background shows through, like codicon pass-filled).
const GLYPH = {
  done: '<path d="M3.6 9.15L5.35 10.9L8.45 7.4" fill="none" stroke="#000" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
  waiting:
    '<path d="M4.65 7.75C4.65 6.95 5.25 6.45 6 6.45C6.75 6.45 7.35 6.95 7.35 7.65C7.35 8.5 6 8.6 6 9.55" fill="none" stroke="#000" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<circle cx="6" cy="11.05" r=".8" fill="#000"/>',
};

function statusSvg(state, c) {
  const head =
    `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">\n` +
    `  <mask id="b"><rect width="16" height="16" fill="#fff"/><path d="${FRONT}" fill="#000" stroke="#000" stroke-width="2.4" stroke-linejoin="round"/></mask>\n`;
  if (state === 'stale') {
    // dashed amber outline: the connection broke off
    const dash = ' stroke-dasharray="2 1.5"';
    return (
      head +
      `  <path d="${BACK}" fill="none" stroke="${c.yellow}" stroke-width="1" stroke-linejoin="round"${dash} mask="url(#b)"/>\n` +
      `  <path d="${FRONT}" fill="none" stroke="${c.yellow}" stroke-width="1" stroke-linejoin="round"${dash}/>\n` +
      `</svg>\n`
    );
  }
  // waiting / done: the front bubble lights up (filled), with a glyph cut out of it
  const color = state === 'done' ? c.green : c.orange;
  return (
    head +
    `  <mask id="g"><rect width="16" height="16" fill="#fff"/>${GLYPH[state]}</mask>\n` +
    `  <path d="${BACK}" fill="none" stroke="${c.fg}" stroke-width="1" stroke-linejoin="round" mask="url(#b)"/>\n` +
    `  <path d="${FRONT}" fill="${color}" stroke="${color}" stroke-width="1" stroke-linejoin="round" mask="url(#g)"/>\n` +
    `</svg>\n`
  );
}

const statusOut = path.join(__dirname, '..', 'media', 'status');
fs.mkdirSync(statusOut, { recursive: true });
for (const state of ['waiting', 'done', 'stale']) {
  for (const theme of ['dark', 'light']) fs.writeFileSync(path.join(statusOut, `${state}-${theme}.svg`), statusSvg(state, STATUS_COLORS[theme]));
}
console.log(`6 icons in ${statusOut}`);

// ---- sub-agent icons ----------------------------------------------------------------------------
// A sub-agent is one helper inside the conversation: ONE bubble (sessions have two), so a working
// agent never looks like a working session. media/agent/r<N>-<theme>.svg — working: the bubble in
// one working colour (picked by the agent's id) with three dots lighting up in turn, like "typing…".
// waiting / stale: the same single bubble filled orange with "?" / dashed amber. Finished agents use
// a dimmed check (a codicon) — they fold away a few minutes later.
const AGENT = 'M3 2.5H13A1.5 1.5 0 0 1 14.5 4V10A1.5 1.5 0 0 1 13 11.5H6.5L4 14V11.5H3A1.5 1.5 0 0 1 1.5 10V4A1.5 1.5 0 0 1 3 2.5Z';
const DOTS = [5, 8, 11]; // x of the dots, y = 7 (the middle of the bubble)
const TYPING = 1.2; // s — one round of the three dots

function agentWorkingSvg(color) {
  const dots = DOTS.map(
    (x, i) =>
      `  <circle cx="${x}" cy="7" r="1.05" fill="${color}" opacity=".25">\n` +
      `    <animate attributeName="opacity" values=".25;1;.25;.25" keyTimes="0;.25;.5;1" dur="${TYPING}s" begin="${fmt(i * 0.2)}s" repeatCount="indefinite"/>\n` +
      `  </circle>\n`,
  );
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">\n` +
    `  <path d="${AGENT}" fill="none" stroke="${color}" stroke-width="1" stroke-linejoin="round"/>\n` +
    dots.join('') +
    `</svg>\n`
  );
}

function agentStatusSvg(state, c) {
  const head = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">\n`;
  if (state === 'stale') {
    return head + `  <path d="${AGENT}" fill="none" stroke="${c.yellow}" stroke-width="1" stroke-linejoin="round" stroke-dasharray="2 1.5"/>\n</svg>\n`;
  }
  // waiting: filled orange, "?" cut out — the session glyph moved to the middle of this bubble
  return (
    head +
    `  <mask id="g"><rect width="16" height="16" fill="#fff"/><g transform="translate(2 -2)">${GLYPH.waiting}</g></mask>\n` +
    `  <path d="${AGENT}" fill="${c.orange}" stroke="${c.orange}" stroke-width="1" stroke-linejoin="round" mask="url(#g)"/>\n` +
    `</svg>\n`
  );
}

const agentOut = path.join(__dirname, '..', 'media', 'agent');
fs.rmSync(agentOut, { recursive: true, force: true });
fs.mkdirSync(agentOut, { recursive: true });
for (const theme of ['dark', 'light']) {
  PALETTE[theme].forEach((color, n) => fs.writeFileSync(path.join(agentOut, `r${n}-${theme}.svg`), agentWorkingSvg(color)));
  for (const state of ['waiting', 'stale']) fs.writeFileSync(path.join(agentOut, `${state}-${theme}.svg`), agentStatusSvg(state, STATUS_COLORS[theme]));
}
console.log(`${(PALETTE.dark.length + 2) * 2} icons in ${agentOut}`);

// ---- folder icons -------------------------------------------------------------------------------
// Every folder row has an SVG icon — closed or opened, plain (outline like codicon folder) or in the
// colour picked for it (filled) — and a collapsed folder shows the status of what is inside instead:
// VS Code indents sessions differently when only some folders have an icon, so all of them must.
const FOLDER_COLORS = COLORS.colors; // shared with labels
const CLOSED = 'M1.5 12.5V3.5A1 1 0 0 1 2.5 2.5H5.79L7.29 4H13.5A1 1 0 0 1 14.5 5V12.5A1 1 0 0 1 13.5 13.5H2.5A1 1 0 0 1 1.5 12.5Z';
const CLOSED_LINE = 'M1.5 6.5H14.5'; // where the tab meets the body
const OPENED_BACK = 'M1.5 12.5V3.5A1 1 0 0 1 2.5 2.5H5.79L7.29 4H12.5A1 1 0 0 1 13.5 5V6.5';
const OPENED_FRONT = 'M1.5 12.5L3.4 7.2A1 1 0 0 1 4.34 6.5H14.6A.6.6 0 0 1 15.17 7.29L13.23 12.82A1 1 0 0 1 12.29 13.5H2.5A1 1 0 0 1 1.5 12.5Z';

function folderSvg(kind, color, filled) {
  const line = (d, fill) => `  <path d="${d}" fill="${fill}" stroke="${color}" stroke-width="1" stroke-linejoin="round" stroke-linecap="round"/>\n`;
  let body;
  if (kind === 'closed' && filled) {
    // solid folder; the tab line is cut out of the fill (the background shows through), the edges stay whole
    body =
      `  <mask id="t"><rect width="16" height="16" fill="#fff"/><path d="M2 6.5H14" stroke="#000" stroke-width="1"/></mask>\n` +
      `  <path d="${CLOSED}" fill="${color}" stroke="${color}" stroke-width="1" stroke-linejoin="round" mask="url(#t)"/>\n`;
  } else if (kind === 'closed') {
    body = line(`${CLOSED} ${CLOSED_LINE}`, 'none');
  } else {
    body = line(OPENED_BACK, 'none') + line(OPENED_FRONT, filled ? color : 'none');
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">\n${body}</svg>\n`;
}

const folderOut = path.join(__dirname, '..', 'media', 'folder');
fs.rmSync(folderOut, { recursive: true, force: true });
fs.mkdirSync(folderOut, { recursive: true });
let folderIcons = 0;
for (const kind of ['closed', 'opened']) {
  for (const theme of ['dark', 'light']) {
    fs.writeFileSync(path.join(folderOut, `${kind}-${theme}.svg`), folderSvg(kind, STATUS_COLORS[theme].fg, false));
    folderIcons++;
    for (const [name, c] of Object.entries(FOLDER_COLORS[theme])) {
      fs.writeFileSync(path.join(folderOut, `${name}-${kind}-${theme}.svg`), folderSvg(kind, c, true));
      folderIcons++;
    }
  }
}
console.log(`${folderIcons} icons in ${folderOut}`);

// ---- label colours ------------------------------------------------------------------------------
// A dot per palette colour for the label and colour pickers (the label itself colours the session name).
const labelOut = path.join(__dirname, '..', 'media', 'label');
fs.rmSync(labelOut, { recursive: true, force: true });
fs.mkdirSync(labelOut, { recursive: true });
for (const theme of ['dark', 'light']) {
  for (const [name, c] of Object.entries(FOLDER_COLORS[theme])) {
    fs.writeFileSync(
      path.join(labelOut, `${name}-${theme}.svg`),
      `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">\n  <circle cx="8" cy="8" r="4.5" fill="${c}"/>\n</svg>\n`,
    );
  }
}
console.log(`${Object.keys(FOLDER_COLORS.dark).length * 2} icons in ${labelOut}`);

// ---- pinned sessions ----------------------------------------------------------------------------
// A session placed in an order of your own (pinned) keeps its icon, with a small tilted pin (like
// codicon "pin") in the empty top-left corner, in the icon colour — cut out of the bubbles with a
// gap, as the two bubbles are cut from each other. VS Code draws one icon left of a title, so the
// pin is part of it. media/pinned/<name>-<theme>.svg: w<N> working, waiting / done / stale, idle
// (open in a tab), idle-dim (not open), dot and none (sessionTree.idleIcon), still (working with
// workbench.reduceMotion).
const PIN = 'M1.25 0.2H4.75V1.1H4.1V2.45L5.25 3.3V3.8H3.4V5.6H2.6V3.8H0.75V3.3L1.9 2.45V1.1H1.25Z';
const pinGlyph = (attrs) => `<g transform="rotate(45 3 3)"><path d="${PIN}" ${attrs}/></g>`;
const PIN_CUT = pinGlyph('fill="#000" stroke="#000" stroke-width="1.1" stroke-linejoin="round"');

/** The same icon with the pin: every mask also cuts the pin out, every unmasked shape gets that cut, the pin on top. */
function pinned(svg, fg) {
  const masked = svg
    .replace(/(<mask id="[^"]+"><rect width="16" height="16" fill="#fff"\/>)/g, `$1${PIN_CUT}`)
    .replace(/<(path|circle)(?![^>]*\bmask=)([^>]*?)(\/?)>/g, (m, tag, attrs, close) => (/fill="#(000|fff)"/.test(attrs) ? m : `<${tag}${attrs} mask="url(#pin)"${close}>`));
  // shapes inside a mask keep no mask of their own
  const clean = masked.replace(/(<mask id="[^"]+">[\s\S]*?<\/mask>)/g, (m) => m.replace(/ mask="url\(#pin\)"/g, ''));
  return clean
    .replace(/(<svg [^>]*>\n)/, `$1  <mask id="pin"><rect width="16" height="16" fill="#fff"/>${PIN_CUT}</mask>\n`)
    .replace(/<\/svg>\n$/, `  ${pinGlyph(`fill="${fg}"`)}\n</svg>\n`);
}

/** The two bubbles as an outline in one colour (codicon comment-discussion), optionally faded (not open in a tab). */
function bubblesSvg(color, faded) {
  const g = faded ? ' opacity=".5"' : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">\n` +
    `  <mask id="m"><rect width="16" height="16" fill="#fff"/><path d="${FRONT}" fill="#000" stroke="#000" stroke-width="2.4" stroke-linejoin="round"/></mask>\n` +
    `  <g${g}>\n` +
    `  <path d="${BACK}" fill="none" stroke="${color}" stroke-width="1" stroke-linejoin="round" mask="url(#m)"/>\n` +
    `  <path d="${FRONT}" fill="none" stroke="${color}" stroke-width="1" stroke-linejoin="round"/>\n` +
    `  </g>\n` +
    `</svg>\n`
  );
}

const pinnedOut = path.join(__dirname, '..', 'media', 'pinned');
fs.rmSync(pinnedOut, { recursive: true, force: true });
fs.mkdirSync(pinnedOut, { recursive: true });
let pinnedIcons = 0;
for (const theme of ['dark', 'light']) {
  const fg = STATUS_COLORS[theme].fg;
  const write = (name, svg) => {
    fs.writeFileSync(path.join(pinnedOut, `${name}-${theme}.svg`), pinned(svg, fg));
    pinnedIcons++;
  };
  for (let v = 0; v < VARIANTS; v++) write(`w${v}`, fs.readFileSync(path.join(out, `w${v}-${theme}.svg`), 'utf8'));
  for (const state of ['waiting', 'done', 'stale']) write(state, statusSvg(state, STATUS_COLORS[theme]));
  write('idle', bubblesSvg(fg, false));
  // the faded one: the whole row is dimmed (disabledForeground), its pin too
  fs.writeFileSync(path.join(pinnedOut, `idle-dim-${theme}.svg`), pinned(bubblesSvg(fg, true), fg).replace(`<g transform="rotate(45 3 3)"><path d="${PIN}" fill="${fg}"/></g>`, `<g transform="rotate(45 3 3)" opacity=".5"><path d="${PIN}" fill="${fg}"/></g>`));
  pinnedIcons++;
  write('dot', `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">\n  <circle cx="8" cy="8" r="5.5" fill="none" stroke="${fg}" stroke-width="1"/>\n</svg>\n`);
  write('none', `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">\n</svg>\n`);
  write('still', bubblesSvg(PALETTE[theme][0], false));
}
console.log(`${pinnedIcons} icons in ${pinnedOut}`);
