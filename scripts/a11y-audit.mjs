// Accessibility audit: runs axe-core against every built page in _site/ at WCAG 2.2 AA.
//
//   npm run audit:a11y            (builds first, then audits)
//   node scripts/a11y-audit.mjs   (audits the existing _site/)
//
// Writes a11y-report/report.json and a11y-report/report.md, prints a summary,
// and exits 1 if any violation is found. Pages are also scanned in "opened"
// states (see STATES) because axe skips content hidden with display:none,
// such as closed dialogs and collapsed accordions.
//
// axe catches roughly a third of WCAG issues. A keyboard-only pass and a
// screen-reader pass are still needed for a full audit. Each scan also checks
// for sideways scrolling (WCAG 1.4.10 Reflow), which axe does not test.

import { createServer } from 'node:http';
import { readFile, readdir, mkdir, writeFile, stat } from 'node:fs/promises';
import { join, extname, relative, sep } from 'node:path';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';

const ROOT = '_site';
const OUT = 'a11y-report';
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const VIEWPORTS = { desktop: { width: 1280, height: 900 }, mobile: { width: 390, height: 844 } };

// Extra scans of interactive states. Each runs after the page loads, at desktop width.
const STATES = [
  { page: '/assessment/', name: 'wizard open', run: p => p.click('#add-assessment-btn') },
  { page: '/assessment/', name: 'wizard on an archetype step', run: async p => {
      await p.click('#add-assessment-btn');
      await p.fill('#wizard-name', 'Audit Person');
      await p.click('#wizard-next');
    } },
  { page: '/assessment/', name: 'completion screen (second person)', run: async p => {
      for (const name of ['Audit One', 'Audit Two']) {
        await p.click('#add-assessment-btn');
        await p.fill('#wizard-name', name);
        for (let i = 0; i < 9; i++) await p.click('#wizard-next');
        if (name === 'Audit One') await p.click('text=See the team');
      }
    } },
  { page: '/assessment/', name: 'two people on a phone', viewport: 'mobile', run: async p => {
      for (const name of ['Audit One', 'Audit Two']) {
        await p.click('#add-assessment-btn');
        await p.fill('#wizard-name', name);
        for (let i = 0; i < 9; i++) await p.click('#wizard-next');
        await p.click('text=See the team');
        await p.waitForTimeout(300);
      }
    } },
  { page: '/assessment/', name: 'member menu open', run: async p => {
      await p.click('#add-assessment-btn');
      await p.fill('#wizard-name', 'Audit One');
      for (let i = 0; i < 9; i++) await p.click('#wizard-next');
      await p.click('text=See the team');
      await p.waitForTimeout(300);
      await p.click('#mc-btn-0');
    } },
  { page: '/assessment/', name: 'clear team dialog open', run: async p => {
      await p.click('#add-assessment-btn');
      await p.fill('#wizard-name', 'Audit One');
      for (let i = 0; i < 9; i++) await p.click('#wizard-next');
      await p.click('text=See the team');
      await p.waitForTimeout(300);
      await p.click('#clear-team-btn');
    } },
  { page: '/assessment/', name: 'report dialog open', run: p => p.click('text=Generate Report') },
  { page: '/assessment/', name: 'how-to dialog open', run: p => p.click('[aria-label="How to use this tool"]') },
  { page: '/framework/', name: 'first archetype expanded', run: p => p.click('#arch-1 .arch-card-trigger') },
  { page: '/', name: 'mobile menu open', viewport: 'mobile', run: p => p.click('.nav-toggle') },
  { page: '/blog/automations/teams-bot/two-stage-message/initial-message.html', name: 'mobile blog contents open',
    viewport: 'mobile', run: p => p.click('.blog-nav-toggle') },
];

const MIME = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json', '.ico': 'image/x-icon',
};

async function listPages(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await listPages(full));
    else if (entry.name.endsWith('.html')) {
      const url = '/' + relative(ROOT, full).split(sep).join('/');
      out.push(url.endsWith('/index.html') ? url.slice(0, -'index.html'.length) : url);
    }
  }
  return out.sort();
}

function serve() {
  const server = createServer(async (req, res) => {
    let path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    let file = join(ROOT, path);
    try { if ((await stat(file)).isDirectory()) file = join(file, 'index.html'); } catch {}
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch { res.writeHead(404); res.end('Not found'); }
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

async function scan(browser, base, url, viewport, state) {
  const context = await browser.newContext({ viewport: VIEWPORTS[viewport] });
  const page = await context.newPage();
  // Block third-party requests (embeds, analytics) so results are about our markup and stay fast.
  // Google Fonts are allowed: fallback fonts are wider and would fake reflow failures.
  const FONTS = /^https:\/\/fonts\.(googleapis|gstatic)\.com\//;
  await page.route('**/*', r => { const u = r.request().url(); return u.startsWith(base) || FONTS.test(u) ? r.continue() : r.abort(); });
  try {
    await page.goto(base + url, { waitUntil: 'load' });
    if (state) { await state.run(page); await page.waitForTimeout(400); }
    const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    // axe has no reflow rule: flag sideways scrolling ourselves (WCAG 1.4.10)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const reflow = overflow > 1 ? [{ page: url, viewport, state: state?.name || null, id: 'reflow', impact: 'serious',
      help: `Page scrolls sideways by ${overflow}px`, helpUrl: 'https://www.w3.org/WAI/WCAG22/Understanding/reflow.html',
      wcag: ['1.4.10'], nodes: [{ target: 'html', summary: `scrollWidth exceeds viewport by ${overflow}px` }] }] : [];
    return reflow.concat(violations.map(v => ({
      page: url, viewport, state: state?.name || null, id: v.id, impact: v.impact,
      help: v.help, helpUrl: v.helpUrl, wcag: v.tags.filter(t => /^wcag\d{3,}$/.test(t)),
      nodes: v.nodes.map(n => ({ target: n.target.join(' '), summary: n.failureSummary })),
    })));
  } catch (err) {
    return [{ page: url, viewport, state: state?.name || null, id: 'audit-error', impact: 'critical',
      help: `Scan failed: ${err.message.split('\n')[0]}`, helpUrl: '', wcag: [], nodes: [] }];
  } finally { await context.close(); }
}

const fmtSc = t => t.replace(/^wcag(\d)(\d)(\d+)$/, '$1.$2.$3');
const RANK = { critical: 0, serious: 1, moderate: 2, minor: 3 };

function toMarkdown(results, pages) {
  const byRule = new Map();
  for (const r of results) {
    if (!byRule.has(r.id)) byRule.set(r.id, { ...r, hits: [] });
    byRule.get(r.id).hits.push(r);
  }
  const rules = [...byRule.values()].sort((a, b) => RANK[a.impact] - RANK[b.impact]);
  let md = `# Accessibility audit (axe-core, WCAG 2.2 AA)\n\n`;
  md += `${new Date().toISOString().slice(0, 10)} · ${pages.length} pages · desktop + mobile + ${STATES.length} interactive states\n\n`;
  md += `**${rules.length} rules violated, ${results.reduce((n, r) => n + r.nodes.length, 0)} elements.**\n\n`;
  if (!rules.length) return md + 'No violations found by axe. Manual keyboard and screen-reader checks still apply.\n';
  md += `| Impact | Rule | WCAG | Elements | Where |\n|---|---|---|---|---|\n`;
  for (const r of rules) {
    const where = [...new Set(r.hits.map(h => h.page + (h.state ? ` (${h.state})` : '')))];
    const count = r.hits.reduce((n, h) => n + h.nodes.length, 0);
    md += `| ${r.impact} | [${r.id}](${r.helpUrl}) ${r.help} | ${r.wcag.map(fmtSc).join(', ') || '—'} | ${count} | ${where.slice(0, 4).join('<br>')}${where.length > 4 ? `<br>+${where.length - 4} more` : ''} |\n`;
  }
  md += `\n## Details\n`;
  for (const r of rules) {
    md += `\n### ${r.id} (${r.impact})\n\n${r.help}\n\n`;
    for (const h of r.hits) {
      md += `- **${h.page}** · ${h.viewport}${h.state ? ` · ${h.state}` : ''}\n`;
      for (const n of h.nodes.slice(0, 5)) md += `  - \`${n.target}\`\n`;
      if (h.nodes.length > 5) md += `  - …and ${h.nodes.length - 5} more\n`;
    }
  }
  return md;
}

const pages = await listPages(ROOT).catch(() => {
  console.error(`No ${ROOT}/ found. Run "npm run build" first, or use "npm run audit:a11y".`);
  process.exit(2);
});
const server = await serve();
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();

const results = [];
for (const url of pages) {
  for (const vp of Object.keys(VIEWPORTS)) results.push(...await scan(browser, base, url, vp));
}
for (const s of STATES) results.push(...await scan(browser, base, s.page, s.viewport || 'desktop', s));

await browser.close();
server.close();

// The same rule on the same element shows up at both widths; keep one copy
const seen = new Set();
const deduped = results.map(r => ({ ...r, nodes: r.nodes.filter(n => {
  const key = `${r.page}|${r.state}|${r.id}|${n.target}`;
  return seen.has(key) ? false : (seen.add(key), true);
}) })).filter(r => r.nodes.length || r.id === 'audit-error');

await mkdir(OUT, { recursive: true });
await writeFile(join(OUT, 'report.json'), JSON.stringify(deduped, null, 2));
await writeFile(join(OUT, 'report.md'), toMarkdown(deduped, pages));

const rules = new Set(deduped.map(r => r.id));
console.log(`Scanned ${pages.length} pages (desktop + mobile) and ${STATES.length} interactive states.`);
console.log(rules.size ? `${rules.size} rules violated. See ${OUT}/report.md` : 'No axe violations.');
process.exit(rules.size ? 1 : 0);
