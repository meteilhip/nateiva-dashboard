// e2e/every-button.spec.mjs — Nateiva CI Standard, stage 5:
// End-to-end, step by step, EVERY SINGLE BUTTON.
// Crawls the locally served app, visits every route it can discover, and on
// each route clicks every clickable element one by one, each time in a fresh
// page state. After every click, something must happen (URL change, DOM
// change, dialog/menu opening, or a network request) and no error may appear.
// A button that does nothing is a DEAD BUTTON and fails the run (exit 1).
//
// Runs against the locally served BUILT app with test/demo data — never
// against production. Plain Node script:  node e2e/every-button.spec.mjs
import { chromium } from 'playwright';

// ============================ CONFIG — ADJUST ME ============================
const CONFIG = {
  // Base URL of the locally served app. Override with env E2E_BASE_URL.
  BASE_URL: process.env.E2E_BASE_URL || 'http://127.0.0.1:8080',
  // Routes to start the crawl from. Add the app's main screens here; the
  // crawler discovers the rest by following same-origin links.
  SEED_ROUTES: ["/", "/index.html"],
  // Safety bounds so the crawl always finishes.
  MAX_ROUTES: 40,
  MAX_CLICKS_PER_ROUTE: 150,
  // Clickable elements whose visible text matches one of these patterns are
  // listed but NOT clicked (e.g. truly destructive actions you do not want
  // fired even against demo data). Empty by default: the standard is that
  // every button is tested. Example: [/delete account/i]
  SKIP_CLICK_TEXT: [],
  // URL paths containing any of these fragments are not crawled.
  EXCLUDE_PATH_PARTS: ['/logout', '/sign-out', '/signout'],
};
// ===========================================================================

const base = new URL(CONFIG.BASE_URL);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
      await sleep(600);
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

const CLICKABLE_SELECTOR =
  'button, a[href], [role="button"], input[type="submit"], input[type="button"], select, summary, [onclick], [tabindex="0"]';

async function listClickables(page) {
  return page.evaluate((sel) => {
    const out = [];
    const els = [...document.querySelectorAll(sel)];
    els.forEach((el, i) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      if (r.width === 0 || r.height === 0 || s.display === 'none' || s.visibility === 'hidden') return;
      const text = (el.innerText || el.value || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 60);
      out.push({ index: i, tag: el.tagName, text });
    });
    return out;
  }, CLICKABLE_SELECTOR);
}

async function snapshot(page) {
  return page.evaluate(() => {
    const html = document.body ? document.body.innerHTML : '';
    let h = 0; for (let i = 0; i < html.length; i++) h = ((h * 31) + html.charCodeAt(i)) | 0;
    return { url: location.href, len: html.length, hash: h };
  }).catch(() => ({ url: '', len: -1, hash: 0 }));
}

const browser = await chromium.launch();
const context = await browser.newContext();
const page = await context.newPage();
const routes = await discoverRoutes(page);
console.log(`Discovered ${routes.length} route(s): ${routes.join(', ')}`);

const deadButtons = [];
const errorLog = [];
let totalClicks = 0;

for (const route of routes) {
  const probe = await context.newPage();
  const errors = [];
  probe.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  probe.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  probe.on('dialog', async (d) => { await d.accept().catch(() => {}); });
  try {
    await probe.goto(base.origin + route, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await sleep(700);
  } catch (e) {
    errorLog.push(`${route}: could not load (${e.message.split('\n')[0]})`);
    await probe.close(); continue;
  }
  if (errors.length) errorLog.push(`${route}: on load — ${errors[0]}`);
  const clickables = (await listClickables(probe)).slice(0, CONFIG.MAX_CLICKS_PER_ROUTE);
  console.log(`${route}: ${clickables.length} clickable element(s)`);
  await probe.close();

  for (const c of clickables) {
    if (CONFIG.SKIP_CLICK_TEXT.some((re) => re.test(c.text))) {
      console.log(`  SKIP (configured) ${c.tag}<${c.text}>`);
      continue;
    }
    const p = await context.newPage();
    const clickErrors = [];
    let networkFired = false;
    let dialogFired = false;
    p.on('pageerror', (e) => clickErrors.push(`pageerror: ${e.message}`));
    p.on('console', (m) => { if (m.type() === 'error') clickErrors.push(`console: ${m.text()}`); });
    p.on('request', () => { networkFired = true; });
    p.on('dialog', async (d) => { dialogFired = true; await d.accept().catch(() => {}); });
    try {
      await p.goto(base.origin + route, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await sleep(500);
      const before = await snapshot(p);
      networkFired = false;
      const els = p.locator(CLICKABLE_SELECTOR);
      const el = els.nth(c.index);
      await el.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
      await el.click({ timeout: 5000 });
      await sleep(700);
      const after = await snapshot(p);
      totalClicks++;
      const effect = dialogFired || networkFired ||
        after.url !== before.url || after.hash !== before.hash || after.len !== before.len;
      if (clickErrors.length) {
        errorLog.push(`${route} :: ${c.tag}<${c.text}> — ${clickErrors[0]}`);
      } else if (!effect) {
        deadButtons.push(`${route} :: ${c.tag}<${c.text}>`);
        console.log(`  DEAD BUTTON ${c.tag}<${c.text}>`);
      }
    } catch (e) {
      errorLog.push(`${route} :: ${c.tag}<${c.text}> — click failed: ${e.message.split('\n')[0]}`);
    }
    await p.close().catch(() => {});
  }
}

await browser.close();
console.log(`\nClicked ${totalClicks} element(s) across ${routes.length} route(s).`);
if (deadButtons.length) console.log(`DEAD BUTTONS (${deadButtons.length}):\n - ` + deadButtons.join('\n - '));
if (errorLog.length) console.log(`ERRORS (${errorLog.length}):\n - ` + errorLog.join('\n - '));
if (deadButtons.length || errorLog.length) process.exit(1);
console.log('Every-button e2e: PASS — every clickable did something, no errors.');
