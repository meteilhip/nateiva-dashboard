// e2e/phone-250.spec.mjs — Nateiva CI Standard, stage 6 / section 3:
// The phone test at 250px. For every discovered route, at a 250px-wide
// viewport: NO horizontal overflow and NO overlap between visible text
// blocks, buttons, inputs and images. A failing screen is screenshotted
// into ./phone-250-failures/ (named by route) and the run exits 1.
// Plain Node script:  node e2e/phone-250.spec.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

// ============================ CONFIG — ADJUST ME ============================
const CONFIG = {
  // Base URL of the locally served app. Override with env E2E_BASE_URL.
  BASE_URL: process.env.E2E_BASE_URL || 'http://127.0.0.1:8080',
  // Routes to start from; the rest are discovered by following links.
  SEED_ROUTES: ["/", "/index.html"],
  MAX_ROUTES: 40,
  // Widths to test. 250 is the mandatory one; add 360 / 390 when the
  // project can afford the extra minutes.
  WIDTHS: [250],
  HEIGHT: 800,
  EXCLUDE_PATH_PARTS: ['/logout', '/sign-out', '/signout'],
};
// ===========================================================================

const base = new URL(CONFIG.BASE_URL);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync('phone-250-failures', { recursive: true });

function normalize(href) {
  try {
    const u = new URL(href, base);
    if (u.origin !== base.origin) return null;
    u.hash = '';
    const p = u.pathname + u.search;
    if (CONFIG.EXCLUDE_PATH_PARTS.some((x) => p.includes(x))) return null;
    return p;
  } catch { return null; }
}

async function discoverRoutes(page) {
  const seen = new Set();
  const queue = [];
  for (const r of CONFIG.SEED_ROUTES) { if (!seen.has(r)) { seen.add(r); queue.push(r); } }
  while (queue.length && seen.size <= CONFIG.MAX_ROUTES) {
    const route = queue.shift();
    try {
      await page.goto(base.origin + route, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await sleep(500);
    } catch { continue; }
    const hrefs = await page.evaluate(() =>
      [...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')));
    for (const h of hrefs) {
      const n = h && normalize(h);
      if (n && !seen.has(n) && seen.size <= CONFIG.MAX_ROUTES) { seen.add(n); queue.push(n); }
    }
  }
  return [...seen];
}

const browser = await chromium.launch();
const disc = await browser.newPage();
const routes = await discoverRoutes(disc);
await disc.close();
console.log(`Testing ${routes.length} route(s) at ${CONFIG.WIDTHS.join('/')}px: ${routes.join(', ')}`);

let failures = 0;
for (const width of CONFIG.WIDTHS) {
  const page = await browser.newPage({ viewport: { width, height: CONFIG.HEIGHT } });
  for (const route of routes) {
    try {
      await page.goto(base.origin + route, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await sleep(600);
    } catch (e) {
      console.error(`${route} @${width}px: could not load (${e.message.split('\n')[0]})`);
      failures++;
      continue;
    }
    // 1. No horizontal overflow
    const overflow = await page.evaluate(() =>
      document.documentElement.scrollWidth - document.documentElement.clientWidth);
    // 2. No overlap between visible text blocks, buttons, inputs, images
    const overlaps = await page.evaluate(() => {
      const els = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6,p,button,a,input,select,textarea,img,label,li,td,th')]
        .filter((e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e);
          return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; });
      const bad = [];
      for (let i = 0; i < els.length; i++) for (let j = i + 1; j < els.length; j++) {
        const a = els[i].getBoundingClientRect(), b = els[j].getBoundingClientRect();
        const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (x > 2 && y > 2 && !els[i].contains(els[j]) && !els[j].contains(els[i]))
          bad.push(`${els[i].tagName}<${(els[i].innerText || '').trim().slice(0, 20)}> overlaps ${els[j].tagName}<${(els[j].innerText || '').trim().slice(0, 20)}>`);
      }
      return bad;
    });
    // Warnings only (reported, not failing): tiny text / small tap targets
    const warnings = await page.evaluate(() => {
      const out = [];
      const els = [...document.querySelectorAll('p,li,span,a,button,input,label')];
      for (const e of els) {
        const s = getComputedStyle(e); const r = e.getBoundingClientRect();
        if (r.width === 0 || s.display === 'none') continue;
        const fs = parseFloat(s.fontSize);
        if (fs && fs < 12 && (e.innerText || '').trim()) out.push(`text ${fs}px in ${e.tagName}`);
        if ((e.tagName === 'BUTTON' || e.tagName === 'A') && (r.height < 32 || r.width < 32))
          out.push(`small tap target ${Math.round(r.width)}x${Math.round(r.height)} in ${e.tagName}`);
        if (out.length >= 5) break;
      }
      return out;
    });
    let failed = false;
    if (overflow > 1) { console.error(`${route} @${width}px: horizontal overflow ${overflow}px`); failures++; failed = true; }
    if (overlaps.length) { console.error(`${route} @${width}px: ${overlaps.slice(0, 5).join('; ')}`); failures++; failed = true; }
    if (warnings.length) console.log(`${route} @${width}px: warnings — ${warnings.join('; ')}`);
    if (failed) {
      const name = `phone-250-failures/phone-${width}-fail${route.replace(/[^a-z0-9]+/gi, '_') || '_root'}.png`;
      await page.screenshot({ path: name, fullPage: true }).catch(() => {});
      console.error(`  screenshot: ${name}`);
    }
  }
  await page.close();
}
await browser.close();
if (failures) { console.error(`Phone test: FAIL (${failures} problem(s))`); process.exit(1); }
console.log('Phone test: PASS — no overflow, no overlap at 250px.');
