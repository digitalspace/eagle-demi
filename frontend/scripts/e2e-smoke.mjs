#!/usr/bin/env node
// Smoke test for a served build: every screen and redirect, then the per-view checks main() lists.
// Serve it first with `yarn build && yarn preview --host 127.0.0.1`; /api/** comes from parity/fixtures/, no disk writes.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  FIXTURE_DIR,
  isLocalBase,
  loadChromium,
  READY_SELECTOR,
  routeApi,
  routeDataBc,
  routeEnv,
  routeTiles
} from '../parity/capture.mjs';
import { routeSignIn, signedInEnv } from './e2e-signed-in.mjs';
import { checkActs, checkFilterBand, checkJump, checkResize } from './e2e-workplans.mjs';

// One entry per screen in src/routes.tsx. /projects/901 is the fixture project.
export const SCREENS = [
  { path: '/workspace', h1: 'My account' },
  { path: '/sessions', h1: 'Active sessions' },
  { path: '/map', h1: 'Map Explorer' },
  { path: '/search', h1: 'Search' },
  { path: '/summary', h1: 'AI Search Summary' },
  { path: '/projects', h1: 'AI Project Summary' },
  { path: '/projects/901', h1: 'Sample Alpha Transmission Line' },
  { path: '/project-details', h1: 'Project details', text: '1996 Act (1)' },
  // `text` comes only from a panel's own fixture, so a panel reading the wrong id fails here.
  { path: '/project-details/901', h1: 'Sample Alpha Transmission Line', text: '1996 Act (1)' },
  { path: '/workplans', h1: 'Workplans', text: 'Sample Beta Quarry' },
  { path: '/workplans/901', h1: 'Sample Alpha Transmission Line' },
  { path: '/workplans?view=pipeline', h1: 'Workplans', text: 'Proponent time' },
  { path: '/workplans?view=lookahead', h1: 'Workplans', text: '90 days' },
  { path: '/notify', h1: 'eagle-notify' },
  { path: '/links', h1: 'Short URLs' },
  { path: '/rbac', h1: 'Access model' },
  { path: '/developers', h1: 'API documentation' },
  { path: '/keys', h1: 'API keys' }
];

// Old URLs and where they must land. `h1` is omitted where the target is not a screen.
export const REDIRECTS = [
  { path: '/', to: '/map', h1: 'Map Explorer' },
  { path: '/index', to: '/search', h1: 'Search' },
  { path: '/index?q=wind%20farm', to: '/search?keywords=wind%20farm', h1: 'Search' },
  { path: '/content', to: '/search?record=documents&scope=inside', h1: 'Search' },
  { path: '/content?q=permit', to: '/search?record=documents&scope=inside&keywords=permit', h1: 'Search' },
  { path: '/profile', to: '/workspace', h1: 'My account' },
  { path: '/api-docs', to: '/api/api-docs' },
  { path: '/no-such-screen', to: '/map', h1: 'Map Explorer' }
];

// Screens that must not scroll sideways at these widths. `api` swaps the screen's read for an edited
// fixture (a long unbreakable code on the project page); `panel` must not scroll from `panelFrom` px up.
export const FIT_WIDTHS = [390, 768, 1280, 1440];
const LONG_CODE = 'sample_project_code_with_no_hyphen_to_break_at_all_sixty_four_ch';
export const FITS = [
  {
    path: '/projects/901',
    h1: 'Sample Alpha Transmission Line',
    api: {
      file: 'projects-901.json',
      edit: (facts) => ({
        ...facts,
        shortCode: LONG_CODE,
        shortUrl: `https://example.invalid/s/${LONG_CODE}`,
        legacyShortCodes: ['sample_old_code_that_is_also_long_with_no_hyphen_in_it'],
        shortLinkUrl: 'https://example.invalid/projects/sample-alpha/a_long_path_segment_with_no_hyphen_at_all',
        shortLinkCustom: true
      })
    }
  },
  {
    path: '/links',
    h1: 'Short URLs',
    // Project-held rows carry the pill and the "Edit on the project page" link, the widest cells.
    api: {
      file: 'links.json',
      edit: (rows) => [
        ...rows,
        { ...rows[0], id: LONG_CODE, shortUrl: `https://example.invalid/s/${LONG_CODE}`, projectId: '901', projectRole: 'current' },
        { ...rows[0], id: 'sample-old', shortUrl: 'https://example.invalid/s/sample-old', projectId: '901', projectRole: 'legacy' }
      ]
    },
    panel: '.panel--scroll',
    panelFrom: 1280
  },
  // The Act timelines, the record chart and the pipeline columns scroll inside their own views, so only the page and <main> are measured.
  { path: '/workplans', h1: 'Workplans' },
  { path: '/workplans/901?act=1996', h1: 'Sample Alpha Transmission Line' },
  { path: '/workplans?view=pipeline', h1: 'Workplans' },
  { path: '/workplans?view=lookahead', h1: 'Workplans' }
];

function parseArgs(argv) {
  const args = { base: 'http://127.0.0.1:4173', timeout: 15000, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') args.base = argv[++i];
    else if (a === '--timeout') args.timeout = Number(argv[++i]);
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

function usage() {
  console.log(`Usage: node scripts/e2e-smoke.mjs [options]

  --base <url>     Served build (default http://127.0.0.1:4173, the vite preview port)
  --timeout <ms>   Wait per page for its h1 (default 15000)
  --help           Show this help

Needs Playwright 1.45 or newer where Node can resolve it, or PLAYWRIGHT_MODULE set to its index.mjs.
Exits non-zero if any screen or redirect fails.`);
}

async function h1Texts(page) {
  return (await page.locator('h1').allTextContents()).map((t) => t.trim());
}

async function check(context, base, entry, timeout) {
  const reasons = [];
  const errors = [];
  const page = await context.newPage();
  page.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
  page.on('pageerror', (err) => errors.push(String(err.message ?? err)));

  try {
    const resp = await page.goto(new URL(entry.path, base).toString(), { waitUntil: 'domcontentloaded' });
    if (resp?.status() !== 200) reasons.push(`status ${resp?.status()}`);

    if (entry.to) {
      const want = new URL(entry.to, base);
      await page
        .waitForURL((url) => url.pathname === want.pathname && url.search === want.search, { timeout })
        .catch(() => {});
      const got = new URL(page.url());
      if (got.pathname + got.search !== entry.to) reasons.push(`landed on ${got.pathname}${got.search}`);
    }

    if (entry.h1) {
      await page.waitForSelector(READY_SELECTOR, { timeout }).catch(() => reasons.push('shell never rendered'));
      await page
        .waitForFunction((want) => [...document.querySelectorAll('h1')].some((h) => h.textContent.trim() === want), entry.h1, { timeout })
        .catch(async () => reasons.push(`h1 ${JSON.stringify(await h1Texts(page))} lacks "${entry.h1}"`));
    }
    if (entry.text) {
      await page
        .getByText(entry.text, { exact: true })
        .first()
        .waitFor({ timeout })
        .catch(() => reasons.push(`"${entry.text}" never rendered`));
    }

    // Late errors (a failed lazy chunk, a query that throws on render) land after the h1.
    await page.waitForLoadState('networkidle', { timeout }).catch(() => {});
  } catch (e) {
    reasons.push(String(e.message ?? e));
  } finally {
    await page.close();
  }
  if (errors.length) reasons.push(`console errors: ${errors.slice(0, 3).join(' | ')}`);
  return reasons;
}

/** Open a FITS entry with its edited fixture and let it settle. Reasons its h1 never rendered. */
async function openFit(page, base, entry, timeout) {
  const reasons = [];
  if (entry.api) {
    const body = entry.api.edit(JSON.parse(readFileSync(path.join(FIXTURE_DIR, entry.api.file), 'utf-8')));
    await page.route((url) => new URL(url).pathname === `/api${entry.path}`, (route) => route.fulfill({ json: body }));
  }
  await page.goto(new URL(entry.path, base).toString(), { waitUntil: 'domcontentloaded' });
  await page
    .waitForFunction((want) => [...document.querySelectorAll('h1')].some((h) => h.textContent.trim() === want), entry.h1, { timeout })
    .catch(() => reasons.push(`h1 "${entry.h1}" never rendered`));
  await page.waitForLoadState('networkidle', { timeout }).catch(() => {});
  return reasons;
}

/** What scrolls sideways: the document, the app's own scrolling <main>, or `panel`. */
const sideways = (page, panel) =>
  page.evaluate((panel) =>
    [document.documentElement, document.querySelector('main'), ...(panel ? document.querySelectorAll(panel) : [])]
      .filter((el) => el && el.scrollWidth > el.clientWidth)
      .map((el) => `${el.tagName.toLowerCase()}${el.className ? `.${el.className.split(' ').join('.')}` : ''} ${el.scrollWidth}px in ${el.clientWidth}px`),
    panel
  );

/** Reasons the page scrolls sideways at `width`. */
async function checkFit(context, base, entry, width, timeout) {
  const reasons = [];
  const page = await context.newPage();
  try {
    await page.setViewportSize({ width, height: 900 });
    reasons.push(...(await openFit(page, base, entry, timeout)));
    const panel = entry.panel && width >= entry.panelFrom ? entry.panel : null;
    if (panel && !(await page.$(`${panel} tbody tr`))) reasons.push(`${panel} has no rows to measure`);
    reasons.push(...(await sideways(page, panel)));
  } catch (e) {
    reasons.push(String(e.message ?? e));
  } finally {
    await page.close();
  }
  return reasons;
}

/** Reasons a signed-in sysadmin cannot open the project's short URL form, or it scrolls the page sideways. Saves nothing. */
async function checkEditor(context, base, signIn, timeout) {
  const entry = FITS.find((fit) => fit.path === '/projects/901');
  const reasons = [];
  const logged = [];
  const page = await context.newPage();
  page.on('console', (msg) => (msg.type() === 'error' || /\[keycloak\]/i.test(msg.text())) && logged.push(msg.text()));
  page.on('pageerror', (err) => logged.push(String(err.message ?? err)));
  const bearers = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === `/api${entry.path}`) bearers.push(request.headers().authorization);
  });
  try {
    reasons.push(...(await openFit(page, base, entry, timeout)));
    if (!bearers.length || bearers.some((bearer) => bearer !== `Bearer ${signIn.accessToken}`)) {
      reasons.push('the project read did not carry the signed-in bearer token');
    }

    await page.getByRole('button', { name: 'Edit short URL' }).click({ timeout });
    const code = page.getByRole('textbox', { name: 'Short URL', exact: true });
    await code.waitFor({ timeout });
    await page.getByRole('textbox', { name: 'Points to', exact: true }).waitFor({ timeout });
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      reasons.push(...(await sideways(page)).map((wide) => `at ${width}px: ${wide}`));
    }

    const save = page.getByRole('button', { name: 'Save', exact: true });
    if (!(await save.isDisabled())) reasons.push('Save is on before anything changes');
    await code.fill('sample-new-code');
    if (!(await save.isEnabled())) reasons.push('Save stays off after the code changes');
  } catch (e) {
    reasons.push(String(e.message ?? e));
  } finally {
    await page.close();
  }
  if (logged.length) reasons.push(`console: ${logged.slice(0, 3).join(' | ')}`);
  return [...reasons, ...signIn.problems()];
}

/** A browser context whose env.js, API, map tiles and outside reads are all answered here. `env` overrides env.js keys. */
async function newSmokeContext(browser, setupFailures, misses, env) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await routeEnv(context, setupFailures, 'app', env);
  await routeApi(context, misses);
  await routeTiles(context);
  await routeDataBc(context, misses);
  // NrptiPanel reads NRPTI's prod API straight from the browser; the smoke must not depend on it.
  await context.route((url) => url.hostname.startsWith('nrpti-api-'), (route) => route.fulfill({ json: [{ searchResults: [] }] }));
  return context;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return usage();
  // The script rewrites env.js in flight; that is only safe against a build on this machine.
  if (!isLocalBase(args.base)) {
    console.error(`--base must be localhost, 127.0.0.1 or [::1], got ${args.base}`);
    process.exit(1);
  }
  if (!Number.isFinite(args.timeout) || args.timeout <= 0) {
    console.error(`--timeout must be a positive number of milliseconds, got ${args.timeout}`);
    process.exit(1);
  }

  const chromium = await loadChromium();
  if (!chromium) process.exit(1);
  const browser = await chromium.launch({ headless: true });

  const setupFailures = [];
  const misses = new Set();
  const context = await newSmokeContext(browser, setupFailures, misses);

  let ok = 0;
  let fail = 0;
  const report = (label, reasons) => {
    if (reasons.length) fail++;
    else ok++;
    console.log(reasons.length ? `FAIL ${label}: ${reasons.join('; ')}` : `OK   ${label}`);
  };
  for (const entry of [...SCREENS, ...REDIRECTS]) {
    const reasons = [...(await check(context, args.base, entry, args.timeout)), ...setupFailures.splice(0)];
    report(entry.to ? `${entry.path} -> ${entry.to}` : entry.path, reasons);
  }
  for (const entry of FITS) {
    for (const width of FIT_WIDTHS) {
      report(`${entry.path} fits ${width}px`, await checkFit(context, args.base, entry, width, args.timeout));
    }
  }
  report('/workplans?view=lookahead week bar jumps to its week', await checkJump(context, args.base, args.timeout));
  report('/workplans one Overview section per Act', await checkActs(context, args.base, args.timeout));
  report('/workplans resize with the 2018 Act minimized', await checkResize(context, args.base, args.timeout));
  report('/workplans Team filter keeps the filter band still', await checkFilterBand(context, args.base, args.timeout));

  // Its own context: every check above runs with Keycloak off.
  const signedIn = await newSmokeContext(browser, setupFailures, misses, signedInEnv(args.base));
  const editor = await checkEditor(signedIn, args.base, await routeSignIn(signedIn), args.timeout);
  report('/projects/901 signed in, short URL form opens', [...editor, ...setupFailures.splice(0)]);

  await browser.close();
  if (misses.size) console.log(`no fixture (answered {}): ${[...misses].sort().join(', ')}`);
  console.log(
    `smoke: screens=${SCREENS.length} redirects=${REDIRECTS.length} fits=${FITS.length * FIT_WIDTHS.length} jump=1 acts=1 resize=1 filterband=1 editor=1 ok=${ok} fail=${fail}`
  );
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('unhandled:', e);
  process.exit(1);
});
