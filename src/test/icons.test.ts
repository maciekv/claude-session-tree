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
      ...Object.values(palette.colors[t] as Record<string, string>),
      '#000',
      '#fff',
    ]);
    for (const dir of ['working', 'status', 'agent', 'folder', 'label', 'pinned']) {
      for (const f of fs.readdirSync(path.join(root, 'media', dir)).filter((n) => n.endsWith(`-${t}.svg`))) {
        const svg = fs.readFileSync(path.join(root, 'media', dir, f), 'utf8');
        for (const c of svg.match(/#[0-9a-fA-F]{3,6}\b/g) ?? []) assert.ok(allowed.has(c.toLowerCase()), `${dir}/${f}: ${c} is not in the palette`);
      }
    }
  }
});

test('pinned sessions: every session icon has a twin with the pin (media/pinned), the same drawing plus the pin, in both themes', () => {
  const tree = fs.readFileSync(path.join(root, 'src', 'tree.ts'), 'utf8');
  const variants = Number(/const WORKING_VARIANTS = (\d+)/.exec(tree)?.[1]);
  const pin = /const PIN = '([^']+)'/.exec(fs.readFileSync(path.join(root, 'scripts', 'icons.js'), 'utf8'))?.[1];
  assert.ok(pin, 'the pin in scripts/icons.js');
  for (const t of THEMES) {
    const twins: [string, string | undefined][] = [
      ...Array.from({ length: variants }, (_, n): [string, string] => [`w${n}`, `working/w${n}`]),
      ['waiting', 'status/waiting'],
      ['done', 'status/done'],
      ['stale', 'status/stale'],
      ['idle', undefined],
      ['idle-dim', undefined],
      ['dot', undefined],
      ['none', undefined],
      ['still', undefined],
    ];
    for (const [name, source] of twins) {
      const f = path.join(root, 'media', 'pinned', `${name}-${t}.svg`);
      assert.ok(fs.existsSync(f), `media/pinned/${name}-${t}.svg is missing (npm run icons)`);
      const svg = fs.readFileSync(f, 'utf8');
      assert.ok(svg.includes(`d="${pin}"`), `${name}-${t}: the pin`);
      if (!source) continue;
      // the front bubble of the plain icon as it is (colour, glyph, dashes, blinking); the pin where the back bubble was
      const front = (x: string) =>
        x
          .replace(/<mask[\s\S]*?<\/mask>/g, '')
          .match(/<path d="M3 5\.5H[^"]+"[^>]*?(\/>|>[\s\S]*?<\/path>)/)?.[0]
          .replace(/ mask="[^"]*"/, '');
      const plain = fs.readFileSync(path.join(root, 'media', `${source}-${t}.svg`), 'utf8');
      assert.ok(front(plain), `${source}-${t}: its front bubble`);
      assert.equal(front(svg), front(plain), `${name}-${t}: the front bubble of ${source}`);
      assert.ok(!svg.includes('d="M7 1.5H13'), `${name}-${t}: no back bubble`);
    }
  }
});

test('sub-agent icons: one per working colour (AGENT_VARIANTS in tree.ts) plus waiting and stale, in both themes', () => {
  const tree = fs.readFileSync(path.join(root, 'src', 'tree.ts'), 'utf8');
  const variants = Number(/const AGENT_VARIANTS = (\d+)/.exec(tree)?.[1]);
  for (const t of THEMES) {
    assert.equal(variants, (palette.working[t] as string[]).length, `${t}: AGENT_VARIANTS vs working colours`);
    const want = [...Array.from({ length: variants }, (_, n) => `r${n}-${t}.svg`), `waiting-${t}.svg`, `stale-${t}.svg`];
    for (const f of want) assert.ok(fs.existsSync(path.join(root, 'media', 'agent', f)), `media/agent/${f} is missing (npm run icons)`);
    // a sub-agent is ONE bubble: it must not reuse the two-bubble session drawing
    for (const f of want) {
      const svg = fs.readFileSync(path.join(root, 'media', 'agent', f), 'utf8');
      assert.ok(svg.includes('d="M3 2.5H13'), `${f}: not the single sub-agent bubble`);
      assert.ok(!svg.includes('M7 1.5H13') && !svg.includes('M3 5.5H9'), `${f}: uses a session bubble`);
    }
  }
});

test('folder and label colours: they colour names (text) — at least 4.5:1 with the sidebar (WCAG 1.4.3)', () => {
  for (const t of THEMES) {
    for (const [name, c] of Object.entries(palette.colors[t] as Record<string, string>)) {
      for (const bg of palette.sidebar[t] as string[]) {
        assert.ok(contrast(c, bg) >= 4.5, `${t}: ${name} ${c} on ${bg} is ${contrast(c, bg).toFixed(2)}:1`);
      }
    }
  }
});

test('folder and label colours: icons, theme colours in package.json and the model list agree', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const contributed = new Map<string, any>(pkg.contributes.colors.map((c: any) => [c.id, c.defaults]));
  const { COLORS } = require('../core/model');
  assert.deepEqual(Object.keys(palette.colors.dark), [...COLORS]);
  assert.deepEqual(Object.keys(palette.colors.light), [...COLORS]);
  for (const name of COLORS as string[]) {
    const d = contributed.get(`sessionTree.color.${name}`);
    assert.ok(d, `package.json: no colour sessionTree.color.${name}`);
    assert.equal(d.dark, palette.colors.dark[name]);
    assert.equal(d.light, palette.colors.light[name]);
    for (const t of THEMES) {
      const files = [`folder/${name}-closed-${t}.svg`, `folder/${name}-opened-${t}.svg`, `label/${name}-${t}.svg`];
      for (const f of files) {
        const svg = fs.readFileSync(path.join(root, 'media', f), 'utf8');
        assert.ok(svg.includes(palette.colors[t][name]), `${f} does not use ${palette.colors[t][name]}`);
      }
    }
  }
});

test('default labels: every two of them stay apart, also with red-green colour blindness', () => {
  const { DEFAULT_LABELS } = require('../core/model');
  const visions: [string, number[][] | null][] = [['normal vision', null], ...Object.entries(CVD)];
  for (const t of THEMES) {
    // null = the normal text colour of the theme
    const cols = DEFAULT_LABELS.map((l: any) => [l.name, l.color ? palette.colors[t][l.color] : palette.status[t].fg]);
    for (const [vision, m] of visions) {
      for (let i = 0; i < cols.length; i++) {
        for (let j = i + 1; j < cols.length; j++) {
          const d = deltaE(m ? simulate(cols[i][1], m) : rgb(cols[i][1]), m ? simulate(cols[j][1], m) : rgb(cols[j][1]));
          assert.ok(d >= 15, `${t}, ${vision}: ${cols[i][0]} vs ${cols[j][0]} ΔE ${d.toFixed(0)} < 15`);
        }
      }
    }
  }
});

test('marketplace icon: media/icon.png is a 256×256 PNG drawn from scripts/marketplace-icon.svg with the status colours', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.icon, 'media/icon.png');
  const png = fs.readFileSync(path.join(root, 'media', 'icon.png'));
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature (the Marketplace refuses SVG icons)');
  assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [256, 256], 'at least 128×128; 256 stays sharp on high-density screens');
  const svg = fs.readFileSync(path.join(root, 'scripts', 'marketplace-icon.svg'), 'utf8').toLowerCase();
  for (const c of [palette.status.dark.orange, palette.status.dark.green, ...palette.working.dark.slice(0, 3)]) {
    assert.ok(svg.includes(c.toLowerCase()), `${c} (same status colours as the tree)`);
  }
  assert.ok(!svg.includes('#d97757'), 'no Claude brand orange');
  const src = fs.statSync(path.join(root, 'scripts', 'marketplace-icon.svg')).mtimeMs;
  // a fresh checkout gives both files the same time; an edited SVG without npm run icon:png is newer
  assert.ok(fs.statSync(path.join(root, 'media', 'icon.png')).mtimeMs >= src - 1000, 'run npm run icon:png after editing the SVG');
});
