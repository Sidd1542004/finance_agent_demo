// What the rehearsal saw: one entry per step (passed, failed or skipped, with its
// screenshot) and every console error, page error and HTTP 5xx with the step it
// happened in, how long each step took, and any screen that did not load on the first
// try. Written at the end as results/rehearsal-<date>.md (the Issues table, slow steps)
// and results/rehearsal-<date>.html (every screenshot, failures first).

/** A step slower than this is flagged in the report (Load demo month and AI reading excepted). */
export const SLOW_MS = 10000;

import fs from 'node:fs';
import path from 'node:path';

export function createRecord(dir) {
  const steps = []; // { n, role, step, status: 'pass' | 'fail' | 'skip', what: [], shot, ms, slowOk }
  const issues = []; // { role, step, what }
  const retries = []; // { role, step, what }: a screen that needed a second try
  let current = { role: 'setup', step: 'start', allow: null };
  fs.mkdirSync(path.join(dir, 'shots'), { recursive: true });

  return {
    steps,
    issues,
    retries,
    dir,
    get current() {
      return current;
    },
    begin(role, step, allow = null) {
      current = { role, step, allow };
    },
    /** A console error, page error or HTTP 5xx, filed under the step running now (unless the step expects it). */
    problem(role, what) {
      if (current.allow && current.allow.test(what)) return;
      issues.push({ role, step: current.step, what });
    },
    /** A screen that did not load on the first try (it was loaded again). */
    retry(role, what) {
      retries.push({ role, step: current.step, what });
    },
    add(entry) {
      const n = steps.length + 1;
      steps.push({ n, ...entry });
      return n;
    },
    shotPath(n, role, step) {
      const slug = `${role}-${step}`
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 70);
      return path.join('shots', `${String(n).padStart(2, '0')}-${slug}.png`);
    },
  };
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const secs = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : '');
const isSlow = (s) => Number.isFinite(s.ms) && s.ms > SLOW_MS && !s.slowOk;
const cell = (s) =>
  String(s ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\s+/g, ' ')
    .trim();

/** The two files: the Markdown Issues table and the one-page screenshot review. */
export function writeReports(record, { base, date, startedAt, ai }) {
  const { steps, issues, dir } = record;
  const minutes = ((Date.now() - startedAt) / 60000).toFixed(1);
  const failed = steps.filter((s) => s.status === 'fail');
  const skipped = steps.filter((s) => s.status === 'skip');
  const passed = steps.filter((s) => s.status === 'pass');
  const slow = steps.filter(isSlow);

  // The Issues table: each failed step's findings, then every console/page/HTTP problem.
  const rows = [];
  for (const s of failed) for (const what of s.what.length ? s.what : ['Failed']) rows.push({ role: s.role, where: s.step, what, shot: s.shot });
  for (const i of issues) {
    const s = steps.find((x) => x.role === i.role && x.step === i.step);
    rows.push({ role: i.role, where: i.step, what: i.what, shot: s?.shot });
  }
  const md = [
    `# Rehearsal ${date}`,
    '',
    `Site: ${base} · AI reader: ${ai} · ${steps.length} steps in ${minutes} min: ${passed.length} passed, ${failed.length} failed, ${skipped.length} skipped.`,
    '',
    '## Issues',
    '',
    '| # | Role | Screen and step | What happened | Severity | Screenshot |',
    '| --- | --- | --- | --- | --- | --- |',
    ...(rows.length
      ? rows.map((r, k) => `| ${k + 1} | ${cell(r.role)} | ${cell(r.where)} | ${cell(r.what)} |  | ${r.shot ? cell(r.shot.replace(/\\/g, '/')) : ''} |`)
      : ['| | | | No issues. | | |']),
    '',
    ...(skipped.length ? ['## Skipped', '', ...skipped.map((s) => `- ${s.role}: ${s.step} (${s.what.join(' ') || 'skipped'})`), ''] : []),
    `## Slow steps (over ${SLOW_MS / 1000} s, Load demo month and AI reading excepted)`,
    '',
    ...(slow.length ? slow.map((s) => `- ${s.role}: ${s.step}: ${secs(s.ms)} (${s.status})`) : ['None.']),
    '',
    '## Screens that needed a second try',
    '',
    ...(record.retries.length ? record.retries.map((r) => `- ${r.role}: ${r.step}: ${r.what}`) : ['None: every screen loaded on the first try.']),
    '',
    '## Passed',
    '',
    ...passed.map((s) => `- ${s.role}: ${s.step} (${secs(s.ms)})${s.what.length ? `: ${s.what.join(' ')}` : ''}`),
    '',
    '## Every step and its time',
    '',
    '| # | Role | Step | Result | Time |',
    '| --- | --- | --- | --- | --- |',
    ...steps.map((s) => `| ${s.n} | ${cell(s.role)} | ${cell(s.step)} | ${s.status.toUpperCase()} | ${secs(s.ms)}${isSlow(s) ? ' (slow)' : ''} |`),
    '',
  ].join('\n');
  const mdFile = path.join(dir, `rehearsal-${date}.md`);
  fs.writeFileSync(mdFile, md);

  const order = [...failed, ...skipped, ...passed];
  const card = (s) => `
    <figure class="${s.status}">
      <figcaption><b class="tag">${s.status.toUpperCase()}</b>${isSlow(s) ? ' <b class="tag slow">SLOW</b>' : ''} <span>#${s.n} · ${esc(s.role)} · ${esc(s.step)} · ${secs(s.ms)}</span>
        ${s.what.length ? `<ul>${s.what.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}</figcaption>
      ${s.shot ? `<a href="${esc(s.shot.replace(/\\/g, '/'))}"><img loading="lazy" src="${esc(s.shot.replace(/\\/g, '/'))}" alt="${esc(`${s.role}: ${s.step}`)}"></a>` : '<p class="none">No screenshot.</p>'}
    </figure>`;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Rehearsal ${esc(date)}</title>
<style>
  :root { color-scheme: light; --fail: #9b1c1c; --fail-bg: #fdecec; --pass: #1e6b3a; --pass-bg: #e7f5ec; --skip: #7a4b00; --skip-bg: #fff4db; }
  body { font: 15px/1.45 system-ui, sans-serif; margin: 0; padding: 24px 16px; background: #f4f6f8; color: #0b1f33; }
  main { max-width: 1100px; margin: 0 auto; }
  h1 { margin: 0 0 4px; } .lead { margin: 0 0 20px; color: #435466; }
  figure { margin: 0 0 24px; background: #fff; border: 1px solid #d5dde5; border-left: 6px solid var(--pass); border-radius: 8px; overflow: hidden; }
  figure.fail { border-left-color: var(--fail); } figure.skip { border-left-color: var(--skip); }
  figcaption { padding: 10px 14px; } figcaption ul { margin: 6px 0 0; padding-left: 20px; color: var(--fail); } .pass figcaption ul { color: #435466; }
  .tag { display: inline-block; padding: 1px 8px; border-radius: 10px; font-size: 12px; background: var(--pass-bg); color: var(--pass); }
  .fail .tag { background: var(--fail-bg); color: var(--fail); } .skip .tag { background: var(--skip-bg); color: var(--skip); } .tag.slow { background: var(--skip-bg); color: var(--skip); }
  img { display: block; width: 100%; height: auto; border-top: 1px solid #e3e8ee; } .none { padding: 0 14px 12px; color: #6b7a89; }
</style></head><body><main>
<h1>Rehearsal ${esc(date)}</h1>
<p class="lead">${esc(base)} · AI reader ${esc(ai)} · ${steps.length} steps in ${minutes} min: <b>${failed.length} failed</b>, ${skipped.length} skipped, ${passed.length} passed, ${slow.length} slow (over ${SLOW_MS / 1000} s). Failures first.</p>
${order.map(card).join('\n')}
</main></body></html>`;
  const htmlFile = path.join(dir, `rehearsal-${date}.html`);
  fs.writeFileSync(htmlFile, html);
  return { mdFile, htmlFile, failed: failed.length, issues: issues.length, slow: slow.length };
}
