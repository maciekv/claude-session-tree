import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

/**
 * The icon colours (scripts/icon-palette.json → media/ via scripts/icons.js) must stay readable
 * and unambiguous: contrast with the sidebar, no status colour in the working animation, and
 * "finished" vs "waiting" apart for red-green colour blindness (their glyphs differ too).
 */
const root = path.resolve(__dirname, '..', '..');
const palette = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'icon-palette.json'), 'utf8'));
type Theme = 'dark' | 'light';
const THEMES: Theme[] = ['dark', 'light'];

const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const unlin = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const luminance = (h: string) => {
  const [r, g, b] = rgb(h).map(lin);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};
const hue = (h: string) => {
  const [r, g, b] = rgb(h);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (!d) return -1;
  const v = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (v * 60 + 360) % 360;
};
// Machado et al. 2009, severity 1, linear RGB
const CVD: Record<string, number[][]> = {
  deuteranopia: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
  protanopia: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
};
const simulate = (h: string, m: number[][]) => {
  const v = rgb(h).map(lin);
  return m.map((row) => unlin(Math.min(1, Math.max(0, row[0] * v[0] + row[1] * v[1] + row[2] * v[2]))));
};
const lab = (c: number[]) => {
  const [r, g, b] = c.map(lin);
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const x = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047);
  const y = f(0.2126 * r + 0.7152 * g + 0.0722 * b);
  const z = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
};
const deltaE = (a: number[], b: number[]) => Math.hypot(...lab(a).map((v, i) => v - lab(b)[i]));

test('icons: every colour has at least 3:1 contrast with the sidebar (WCAG 1.4.11)', () => {
  for (const t of THEMES) {
    const colours = [...Object.values(palette.status[t] as Record<string, string>), ...(palette.working[t] as string[])];
    for (const c of colours) {
      for (const bg of palette.sidebar[t] as string[]) {
        assert.ok(contrast(c, bg) >= 3, `${t}: ${c} on ${bg} is ${contrast(c, bg).toFixed(2)}:1`);
      }
    }
  }
});

test('icons: the working animation never uses a status hue (green, orange, yellow, red)', () => {
  for (const t of THEMES) {
    for (const c of palette.working[t] as string[]) {
      const h = hue(c);
      assert.ok(h >= 180 && h <= 330, `${t}: ${c} has hue ${h.toFixed(0)}° — keep working colours between cyan and magenta`);
    }
  }
});

test('icons: finished (green) and waiting (orange) stay apart for red-green colour blindness', () => {
  for (const t of THEMES) {
    const { green, orange } = palette.status[t];
    for (const [name, m] of Object.entries(CVD)) {
      const d = deltaE(simulate(green, m), simulate(orange, m));
      assert.ok(d >= 30, `${t}, ${name}: ΔE ${d.toFixed(0)} < 30`);
    }
  }
});

test('icons: files in media/ use exactly the palette (run npm run icons after editing it)', () => {
  for (const t of THEMES) {
    const allowed = new Set([
      ...Object.values(palette.status[t] as Record<string, string>),
      ...(palette.working[t] as string[]),
      ...Object.values(palette.folder[t] as Record<string, string>),
      '#000',
      '#fff',
    ]);
    for (const dir of ['working', 'status', 'folder']) {
      for (const f of fs.readdirSync(path.join(root, 'media', dir)).filter((n) => n.endsWith(`-${t}.svg`))) {
        const svg = fs.readFileSync(path.join(root, 'media', dir, f), 'utf8');
        for (const c of svg.match(/#[0-9a-fA-F]{3,6}\b/g) ?? []) assert.ok(allowed.has(c.toLowerCase()), `${dir}/${f}: ${c} is not in the palette`);
      }
    }
  }
});

test('folder colours: the name is text — at least 4.5:1 with the sidebar (WCAG 1.4.3)', () => {
  for (const t of THEMES) {
    for (const [name, c] of Object.entries(palette.folder[t] as Record<string, string>)) {
      for (const bg of palette.sidebar[t] as string[]) {
        assert.ok(contrast(c, bg) >= 4.5, `${t}: ${name} ${c} on ${bg} is ${contrast(c, bg).toFixed(2)}:1`);
      }
    }
  }
});

test('folder colours: icons, theme colours in package.json and the model list agree', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const contributed = new Map<string, any>(pkg.contributes.colors.map((c: any) => [c.id, c.defaults]));
  const { FOLDER_COLORS } = require('../core/model');
  assert.deepEqual(Object.keys(palette.folder.dark), [...FOLDER_COLORS]);
  assert.deepEqual(Object.keys(palette.folder.light), [...FOLDER_COLORS]);
  for (const name of FOLDER_COLORS as string[]) {
    const d = contributed.get(`sessionTree.folder.${name}`);
    assert.ok(d, `package.json: no colour sessionTree.folder.${name}`);
    assert.equal(d.dark, palette.folder.dark[name]);
    assert.equal(d.light, palette.folder.light[name]);
    for (const kind of ['closed', 'opened']) {
      for (const t of THEMES) {
        const svg = fs.readFileSync(path.join(root, 'media', 'folder', `${name}-${kind}-${t}.svg`), 'utf8');
        assert.ok(svg.includes(palette.folder[t][name]), `${name}-${kind}-${t}.svg does not use ${palette.folder[t][name]}`);
      }
    }
  }
});
