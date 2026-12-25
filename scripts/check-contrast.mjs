// Contrast of every text colour in client/src/styles.css against the background it
// sits on: WCAG 2 ratio, 4.5:1 for normal text, 3:1 for large text (24px, or
// 18.66px bold). Colour variables are resolved; a rule that sets both a colour
// and a background is checked against that background, and a rule that sets only
// a colour is checked against the backgrounds its text can sit on: navy inside
// the top bar, the processing rail and the navy figure card; the error and
// success banners; the wizard's light step rail; otherwise white and the two
// light page greys.
//
//   node scripts/check-contrast.mjs           the failures, then a summary
//   node scripts/check-contrast.mjs --all     every pair
//
// Exit code 1 when any pair is below its minimum.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const css = fs.readFileSync(path.join(root, 'client/src/styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const showAll = process.argv.includes('--all');

// ----- rules: { selector, decls } (one level of @media nesting) -----
const rules = [];
(function parse(text) {
  const re = /([^{}]+)\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g;
  let m;
  while ((m = re.exec(text))) {
    const head = m[1].trim();
    if (head.startsWith('@')) {
      parse(m[2]);
      continue;
    }
    const decls = {};
    for (const d of m[2].split(';')) {
      const i = d.indexOf(':');
      if (i > 0) decls[d.slice(0, i).trim()] = d.slice(i + 1).trim();
    }
    rules.push({ selector: head.replace(/\s+/g, ' '), decls });
  }
})(css);

// ----- variables (:root, .app-simple, .wizard and other scopes; names do not clash) -----
const vars = {};
for (const r of rules) for (const [k, v] of Object.entries(r.decls)) if (k.startsWith('--')) vars[k] = vars[k] ?? v;
const resolve = (value, depth = 0) => {
  if (!value || depth > 10) return value;
  return value.replace(/var\((--[\w-]+)(?:,\s*([^)]+))?\)/g, (_, name, fallback) => resolve(vars[name] ?? fallback ?? '', depth + 1));
};

// ----- colours -----
const NAMED = { white: '#ffffff', black: '#000000', transparent: null, inherit: null, currentcolor: null, none: null };
function parseColour(raw) {
  if (!raw) return null;
  const v = resolve(raw).trim().toLowerCase();
  if (v in NAMED) return NAMED[v] ? parseColour(NAMED[v]) : null;
  let m = v.match(/^#([0-9a-f]{3,8})\b/);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a };
  }
  m = v.match(/^rgba?\(\s*(\d+)[ ,]+(\d+)[ ,]+(\d+)(?:[ ,/]+([\d.]+))?\s*\)/);
  if (m) return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
  return null;
}
const over = (fg, bg) => (fg.a >= 1 ? fg : { r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 });
const lum = ({ r, g, b }) => {
  const f = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const ratio = (a, b) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};
const hex = ({ r, g, b }) => `#${[r, g, b].map((c) => Math.round(c).toString(16).padStart(2, '0')).join('')}`;

// ----- large text: 24px+, or 18.66px+ and bold, when the rule says so -----
function isLarge(decls) {
  const font = resolve(decls.font || '');
  const size = resolve(decls['font-size'] || '') || (font.match(/(\d+(?:\.\d+)?)px/) || [])[0] || '';
  const px = parseFloat(size) || 0;
  const weight = parseInt(resolve(decls['font-weight'] || '') || (font.match(/^\s*(\d{3})\b/) || [])[1] || '400', 10);
  return px >= 24 || (px >= 18.66 && weight >= 700);
}

// ----- the backgrounds text can sit on -----
const NAVY = parseColour('var(--brand-navy)');
const LIGHT = [
  ['white', parseColour('#ffffff')],
  ['page grey', parseColour('var(--bg-alt)')],
  ['Simple page grey', parseColour('var(--cc-ground)')],
];
const RAIL = parseColour('var(--wizard-rail)');
const CONTEXTS = [
  [/topbar|mainnav|cc-nav|whoami|reader|brand|btn-on-navy|\.rail|station|marker|cc-figure-navy|login-hero/, [['navy', NAVY]]],
  // The navy surfaces of the app shell: the sidebar, Home's hero and the sign-in page's brand panel.
  [/shell-side|shell-collapse|cc-hello|cc-btn-hero|cc-also|cc-task|signin-(?:logo|kicker|headline|features|icon|foot)/, [['navy', NAVY]]],
  [
    /banner-close/,
    [
      ['error banner', parseColour('var(--err)')],
      ['success banner', parseColour('var(--ok)')],
    ],
  ],
  [
    /wizard-step|wizard-current|wizard-done/,
    [
      ['wizard rail', RAIL],
      ['navy (phone: the current step)', NAVY],
    ],
  ],
];
const groundsFor = (selector, decls) => {
  for (const [re, grounds] of CONTEXTS) if (re.test(selector)) return grounds;
  return LIGHT;
};

const pairs = [];
for (const { selector, decls } of rules) {
  if (!decls.color) continue;
  const fgRaw = parseColour(decls.color);
  if (!fgRaw) continue;
  const bgDecl = decls['background-color'] || decls.background;
  const own = bgDecl && !/^(none|transparent)$/.test(resolve(bgDecl).trim()) ? parseColour(bgDecl.split(/\s+(?![^(]*\))/)[0]) : null;
  const large = isLarge(decls);
  const min = large ? 3 : 4.5;
  let grounds = own && own.a >= 1 ? [['its own background', own]] : groundsFor(selector, decls);
  // On the wizard rail, only the current step on a phone is navy, and it sets its own background.
  if (!own && /wizard/.test(selector)) grounds = grounds.filter(([name]) => !name.startsWith('navy') || /wizard-current \.wizard-step-title/.test(selector));
  for (const [name, ground] of grounds) {
    const bg = own && own.a < 1 ? over(own, ground) : ground;
    const fg = over(fgRaw, bg);
    const r = ratio(fg, bg);
    pairs.push({ selector, fg: hex(fg), bg: hex(bg), on: own && own.a < 1 ? `${name} (tinted)` : name, ratio: r, min, large, ok: r >= min - 1e-9 });
  }
}

// The palette's own pairs and the status badges, as the brand guide and the dashboard use them.
const named = [
  ['white on navy', '#ffffff', 'var(--brand-navy)', 4.5],
  ['navy on orange (buttons)', 'var(--brand-navy)', 'var(--brand-orange)', 4.5],
  ['navy on orange hover', 'var(--brand-navy)', 'var(--accent-hover)', 4.5],
  ['orange on navy', 'var(--brand-orange)', 'var(--brand-navy)', 4.5],
  ['orange on white (large text only)', 'var(--brand-orange)', '#ffffff', 3],
  ['ready badge', 'var(--cc-ready-ink)', 'var(--cc-ready-bg)', 4.5],
  ['needs-a-check badge', 'var(--cc-check-ink)', 'var(--cc-check-bg)', 4.5],
  ['suspicious badge', 'var(--cc-bad-ink)', 'var(--cc-bad-bg)', 4.5],
  ['amber text on amber wash', 'var(--amber-ink)', 'var(--amber-wash)', 4.5],
  ['navy on the amber fill', 'var(--navy-deep)', 'var(--amber)', 4.5],
  ['error banner', '#ffffff', 'var(--err)', 4.5],
  ['success banner', '#ffffff', 'var(--ok)', 4.5],
  ['error text on error wash', 'var(--err)', 'var(--err-wash)', 4.5],
  ['success text on success wash', 'var(--ok)', 'var(--ok-wash)', 4.5],
];
for (const [what, f, b, min] of named) {
  const fg = parseColour(f);
  const bg = parseColour(b);
  const r = ratio(fg, bg);
  pairs.push({ selector: `[palette] ${what}`, fg: hex(fg), bg: hex(bg), on: 'as stated', ratio: r, min, large: min === 3, ok: r >= min - 1e-9 });
}

// Amber and the brand orange must be told apart: their hues, side by side.
const hue = ({ r, g, b }) => {
  [r, g, b] = [r / 255, g / 255, b / 255];
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (!d) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
};
const orange = parseColour('var(--brand-orange)');
const amberHues = ['var(--amber)', 'var(--cc-check-bg)', 'var(--amber-wash)'].map((v) => [v, Math.round(hue(parseColour(v)))]);

const bad = pairs.filter((p) => !p.ok);
const show = showAll ? pairs : bad;
for (const p of show) console.log(`${p.ok ? 'ok  ' : 'FAIL'} ${p.ratio.toFixed(2)}:1 (min ${p.min}${p.large ? ', large text' : ''})  ${p.fg} on ${p.bg} [${p.on}]  ${p.selector}`);
console.log(`\n${pairs.length} text/background pairs checked from ${rules.filter((r) => r.decls.color).length} rules with a text colour: ${bad.length} below the minimum.`);
console.log(`Hues: brand orange ${Math.round(hue(orange))}°; ${amberHues.map(([v, h]) => `${v.replace(/var\(|\)/g, '')} ${h}°`).join(', ')}.`);
process.exit(bad.length ? 1 : 0);
