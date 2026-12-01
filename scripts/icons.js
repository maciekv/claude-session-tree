#!/usr/bin/env node
/*
 * Generates every session icon from one drawing: the two speech bubbles of the idle conversation
 * icon (codicon comment-discussion), so all states look like one set.
 *
 * media/working/w<N>-<dark|light>.svg — working: both bubbles blink alternately in changing colours.
 *   SVG images cannot run scripts, so "random" = each bubble has its own period (the rhythm never
 *   repeats exactly) and every session gets one of VARIANTS variants picked by its id.
 * media/status/<state>-<dark|light>.svg — the same bubbles in the theme's icon colour plus one sign:
 *   waiting = orange dot in the corner (like a notification), done = green check badge in the same
 *   corner, stale = dashed amber outline (the connection broke off).
 */
const fs = require('fs');
const path = require('path');

const VARIANTS = 8;
const PALETTE = {
  dark: ['#3794ff', '#d97757', '#73c991', '#c586c0', '#e2c08d'],
  light: ['#0066b8', '#c25e3f', '#2e7d32', '#8f45a8', '#a46b00'],
};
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
  const order = shuffled([0, 1, 2, 3, 4], r);
  const frontIdx = order.slice(0, 4);
  const backIdx = shuffled(order, r).slice(0, 4);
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
// VS Code's default icon colour and its chart colours (charts.orange / green / yellow) per theme.
const STATUS_COLORS = {
  dark: { fg: '#c5c5c5', orange: '#d18616', green: '#89d185', yellow: '#cca700', onGreen: '#1e1e1e' },
  light: { fg: '#424242', orange: '#d18616', green: '#388a34', yellow: '#bf8803', onGreen: '#ffffff' },
};
const BADGE = { cx: 13, cy: 3, r: 3, gap: 3.6 }; // top-right corner, clear of the front bubble

function statusSvg(state, c) {
  const badge = state === 'waiting' || state === 'done';
  const stroke = state === 'stale' ? c.yellow : c.fg;
  const dash = state === 'stale' ? ' stroke-dasharray="2 1.5"' : '';
  const gap = badge ? `<circle cx="${BADGE.cx}" cy="${BADGE.cy}" r="${BADGE.gap}" fill="#000"/>` : '';
  let s =
    `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">\n` +
    `  <mask id="b"><rect width="16" height="16" fill="#fff"/><path d="${FRONT}" fill="#000" stroke="#000" stroke-width="2.4" stroke-linejoin="round"/>${gap}</mask>\n` +
    (badge ? `  <mask id="f"><rect width="16" height="16" fill="#fff"/>${gap}</mask>\n` : '') +
    `  <path d="${BACK}" fill="none" stroke="${stroke}" stroke-width="1" stroke-linejoin="round"${dash} mask="url(#b)"/>\n` +
    `  <path d="${FRONT}" fill="none" stroke="${stroke}" stroke-width="1" stroke-linejoin="round"${dash}${badge ? ' mask="url(#f)"' : ''}/>\n`;
  if (state === 'waiting') s += `  <circle cx="${BADGE.cx}" cy="${BADGE.cy}" r="${BADGE.r}" fill="${c.orange}"/>\n`;
  if (state === 'done') {
    s += `  <circle cx="${BADGE.cx}" cy="${BADGE.cy}" r="${BADGE.r}" fill="${c.green}"/>\n`;
    s += `  <path d="M11.6 3.05L12.6 4.05L14.4 2.15" fill="none" stroke="${c.onGreen}" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"/>\n`;
  }
  return s + `</svg>\n`;
}

const statusOut = path.join(__dirname, '..', 'media', 'status');
fs.mkdirSync(statusOut, { recursive: true });
for (const state of ['waiting', 'done', 'stale']) {
  for (const theme of ['dark', 'light']) fs.writeFileSync(path.join(statusOut, `${state}-${theme}.svg`), statusSvg(state, STATUS_COLORS[theme]));
}
console.log(`6 icons in ${statusOut}`);
