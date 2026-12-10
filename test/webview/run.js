// @ts-check
/**
 * Webview check outside VS Code: serves media/ + pdf.js through scripts/serve-webview.js
 * (the real HTML and CSP, a mocked acquireVsCodeApi) and drives it in headless Chromium.
 *
 *   npm run test:webview
 *
 * Needs playwright-core (a devDependency) and a Chromium: set CHROMIUM to its executable,
 * else Playwright's own download is used (`node node_modules/playwright-core/cli.js install
 * chromium-headless-shell` fetches the one this playwright-core expects). The check of
 * PyMuPDF-written annotations (underline, Text note) and links needs a Python with pymupdf:
 * VPDF_PYTHON, else that of pdf-reader-writer-mcp's installed edit service
 * (test/helpers/prw.js); without one it is skipped.
 */
"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { chromium } = require("playwright-core");
const { makePdf, samplePdf, sampleLines, threadPdf } = require("../helpers/pdf");
const { findPrw } = require("../helpers/prw");

const root = path.resolve(__dirname, "../..");
const python = findPrw().python;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpdf-webview-"));
/** @type {import("node:child_process").ChildProcess[]} */
const servers = [];
/** @type {import("playwright-core").Browser} */
let browser;

/** @param {string} pdf @returns {Promise<string>} */
function serve(pdf) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, "scripts/serve-webview.js"), pdf, "0"], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    servers.push(child);
    child.stdout.setEncoding("utf8");
    child.stdout.once("data", (line) => resolve(String(line).trim()));
    child.once("exit", (code) => reject(new Error(`harness exited ${code}`)));
  });
}

/**
 * @param {string} url @param {() => void} [init] runs in the page before its own scripts
 * @param {import("playwright-core").Browser} [b] another browser than the shared one
 */
async function open(url, init, b = browser) {
  const page = await b.newPage({ viewport: { width: 1000, height: 800 } });
  /** @type {string[]} */
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  if (init) await page.addInitScript(init);
  await page.goto(url);
  await page.waitForFunction(() => /** @type {any} */ (window).__posted.some((/** @type {any} */ m) => m.type === "loaded"));
  await page.waitForSelector(".page[data-page-number='1'] .textLayer span");
  return { page, errors };
}

/**
 * Wait until the viewer has posted a message (after the first `from`) whose fields equal
 * those of `match`; a field given as `"*"` must just be truthy.
 * @param {import("playwright-core").Page} page @param {Record<string, unknown>} match
 * @param {number} [from]
 */
async function posted(page, match, from = 0) {
  const handle = await page.waitForFunction(
    ([want, start]) => /** @type {any} */ (window).__posted.slice(start).find((/** @type {any} */ m) =>
      Object.entries(want).every(([k, v]) => (v === "*" ? !!m[k] : JSON.stringify(m[k]) === JSON.stringify(v)))) || null,
    /** @type {[Record<string, unknown>, number]} */ ([match, from]), { timeout: 10000 });
  return handle.jsonValue();
}

/** @param {import("playwright-core").Page} page */
const count = (page) => page.evaluate(() => /** @type {any} */ (window).__posted.length);

/**
 * Wait until the viewer has posted (after the first `from`) a selection whose text matches
 * `want`. A mouse drag may post a part of the selection first: the viewer reports the
 * selection once it has rested 150 ms, and a drag can pause that long when the browser is
 * busy (seen once, on the first drag of a run, as "Th").
 * @param {import("playwright-core").Page} page @param {RegExp} want @param {number} [from]
 */
async function postedSelection(page, want, from = 0) {
  const find = () => page.evaluate((start) => /** @type {any} */ (window).__posted.slice(start)
    .filter((/** @type {any} */ m) => m.type === "selection" && m.selection), from);
  try {
    const handle = await page.waitForFunction(([src, flags, start]) => /** @type {any} */ (window).__posted.slice(start)
      .find((/** @type {any} */ m) => m.type === "selection" && m.selection && new RegExp(src, flags).test(m.selection.text)) || null,
    /** @type {[string, string, number]} */ ([want.source, want.flags, from]), { timeout: 10000 });
    return handle.jsonValue();
  } catch (e) {
    throw new Error(`no selection matching ${want} was posted; posted: ${JSON.stringify(await find())}`, { cause: e });
  }
}

before(async () => {
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM || undefined });
});

after(async () => {
  await browser?.close();
  for (const s of servers) s.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("webview renders, selects, follows goto, reloads in place and finds", async () => {
  const pdf = path.join(tmp, "sample.pdf");
  fs.writeFileSync(pdf, samplePdf(5));
  const { page, errors } = await open(await serve(pdf));

  const loaded = await posted(page, { type: "loaded" });
  assert.deepEqual(loaded, { type: "loaded", pages: 5, page: 1, reload: false });
  assert.equal(await page.locator(".page").count(), 5);
  assert.equal(await page.inputValue("#pageNumber"), "1");
  assert.equal(await page.textContent("#numPages"), "/ 5");

  // goto from the extension
  let mark = await count(page);
  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "goto", page: 2, reqId: 7 }));
  assert.deepEqual(await posted(page, { type: "gotoDone" }, mark), { type: "gotoDone", reqId: 7, page: 2 });
  assert.deepEqual(await posted(page, { type: "page" }, mark), { type: "page", page: 2 });
  await page.waitForSelector(".page[data-page-number='2'] .textLayer span");

  // a real mouse selection across two lines of page 2 (text layer is selectable)
  mark = await count(page);
  const spans = page.locator(".page[data-page-number='2'] .textLayer span");
  const first = spans.filter({ hasText: "This sentence is hyphen-" }).first();
  const second = spans.filter({ hasText: "ated across two lines." }).first();
  const a = await first.boundingBox();
  const b = await second.boundingBox();
  assert.ok(a && b);
  await page.mouse.move(a.x + 1, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width - 1, b.y + b.height / 2, { steps: 8 });
  await page.mouse.up();
  const sel = /** @type {any} */ (await postedSelection(page, /^This sentence is hyphenated across two lines\.?$/, mark));
  assert.equal(sel.selection.page, 2);

  // clearing the selection posts null
  mark = await count(page);
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  assert.deepEqual(await posted(page, { type: "selection" }, mark), { type: "selection", selection: null });

  // reload in place: page 3, half-way down, zoomed in; rewrite the file; same view after
  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "goto", page: 3, reqId: 8 }));
  await page.click("#zoomIn");
  await page.waitForTimeout(100);
  const before = await page.evaluate(() => {
    const c = /** @type {HTMLElement} */ (document.getElementById("viewerContainer"));
    const p = /** @type {HTMLElement} */ (document.querySelector(".page[data-page-number='3']"));
    c.scrollTop += p.clientHeight * 0.3;
    return null;
  });
  void before;
  await page.waitForTimeout(200);
  const view = () => page.evaluate(() => {
    const c = /** @type {HTMLElement} */ (document.getElementById("viewerContainer"));
    const p = /** @type {HTMLElement} */ (document.querySelector(".page[data-page-number='3']"));
    return {
      page: Number(/** @type {HTMLInputElement} */ (document.getElementById("pageNumber")).value),
      zoom: document.getElementById("zoomValue")?.textContent,
      ratio: (c.getBoundingClientRect().top - p.getBoundingClientRect().top) / p.clientHeight,
    };
  });
  const v1 = await view();
  assert.equal(v1.page, 3);
  fs.writeFileSync(pdf, samplePdf(5, "v2"));
  mark = await count(page);
  await page.evaluate(() => /** @type {any} */ (window).__reload());
  assert.deepEqual(await posted(page, { type: "loaded" }, mark), { type: "loaded", pages: 5, page: 3, reload: true });
  await page.waitForFunction(() => document.querySelector(".page[data-page-number='3'] .textLayer")?.textContent?.includes("v2"));
  const v2 = await view();
  assert.equal(v2.page, 3);
  assert.equal(v2.zoom, v1.zoom);
  assert.ok(Math.abs(v2.ratio - v1.ratio) < 0.02, `in-page offset kept: ${v1.ratio} vs ${v2.ratio}`);

  // a half-written file keeps the old render and reports the failure
  fs.writeFileSync(pdf, samplePdf(5, "v3").subarray(0, 200));
  mark = await count(page);
  await page.evaluate(() => /** @type {any} */ (window).__reload());
  const err = /** @type {any} */ (await posted(page, { type: "loadError" }, mark));
  assert.equal(err.reload, true);
  assert.equal(await page.locator(".page").count(), 5);
  assert.ok((await page.textContent(".page[data-page-number='3'] .textLayer"))?.includes("v2"));
  assert.ok(await page.locator("#message").isHidden(), "no error banner over a good render");

  // Ctrl+F
  await page.locator("#viewerContainer").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Control+f");
  assert.ok(await page.locator("#findbar").isVisible());
  await page.fill("#findInput", "alpha4");
  await page.waitForFunction(() => document.getElementById("findResult")?.textContent === "1 of 1");
  await page.waitForFunction(() => /** @type {HTMLInputElement} */ (document.getElementById("pageNumber")).value === "4");
  // while typing, each key searches at once: keys 150 ms apart never let pdf.js's own
  // 250 ms delay for a new query run out, so only a search per key highlights a prefix
  await page.fill("#findInput", "");
  await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.__litWhileTyping = false;
    w.__findObserver = new MutationObserver(() => {
      for (const h of document.querySelectorAll(".textLayer .highlight"))
        if (["a", "al", "alp", "alph"].includes(h.textContent || "")) w.__litWhileTyping = true;
    });
    w.__findObserver.observe(document.getElementById("viewer"), { subtree: true, childList: true, attributes: true });
  });
  await page.locator("#findInput").pressSequentially("alpha", { delay: 150 });
  const litWhileTyping = await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.__findObserver.disconnect();
    return w.__litWhileTyping;
  });
  assert.ok(litWhileTyping, "matches were highlighted while typing");
  await page.keyboard.press("Escape");
  assert.ok(await page.locator("#findbar").isHidden());

  // toolbar page input
  await page.fill("#pageNumber", "5");
  await page.press("#pageNumber", "Enter");
  await posted(page, { type: "page", page: 5 });

  assert.deepEqual(errors.filter((e) => !/Warning/.test(e)), []);
  await page.close();
});

test("find: Match case and Use regular expression toggle by click and Alt+C / Alt+R, search again at once, keep the focus and are remembered", async () => {
  const pdf = path.join(tmp, "find-options.pdf");
  fs.writeFileSync(pdf, samplePdf(5));
  const { page, errors } = await open(await serve(pdf));
  // "* of N": any current match of N (a search starts from the page on show)
  const result = (/** @type {string} */ want) => page.waitForFunction((w) => {
    const got = document.getElementById("findResult")?.textContent || "";
    return w.startsWith("* of ") ? /^\d+ of /.test(got) && got.endsWith(w.slice(1)) : got === w;
  }, want);
  await page.locator("#viewerContainer").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Control+f");

  // both off at first: case-insensitive, literal
  assert.equal(await page.getAttribute("#findCase", "aria-checked"), "false");
  assert.equal(await page.getAttribute("#findRegex", "aria-checked"), "false");
  assert.equal(await page.getByRole("checkbox", { name: "Match case" }).getAttribute("id"), "findCase");
  assert.equal(await page.getByRole("checkbox", { name: "Use regular expression" }).getAttribute("id"), "findRegex");
  await page.fill("#findInput", "unique MARKER");
  await result("1 of 5");
  await page.fill("#findInput", "alpha[24]");
  await result("not found");

  // Match case: a click searches again at once and leaves the focus in the field
  await page.fill("#findInput", "unique MARKER");
  await result("1 of 5");
  await page.click("#findCase");
  assert.equal(await page.getAttribute("#findCase", "aria-checked"), "true");
  await result("not found");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "findInput");
  await page.keyboard.press("Alt+c");
  assert.equal(await page.getAttribute("#findCase", "aria-checked"), "false");
  await result("1 of 5");

  // Use regular expression, by its key
  await page.fill("#findInput", "alpha[24]");
  await result("not found");
  await page.keyboard.press("Alt+r");
  assert.equal(await page.getAttribute("#findRegex", "aria-checked"), "true");
  await result("1 of 2");
  await page.waitForFunction(() => /** @type {HTMLInputElement} */ (document.getElementById("pageNumber")).value === "2");
  await page.keyboard.press("Enter");
  await result("2 of 2");
  await page.waitForFunction(() => /** @type {HTMLInputElement} */ (document.getElementById("pageNumber")).value === "4");
  // the match is highlighted on its page (once pdf.js has drawn the text layer)
  await page.waitForFunction(() => [...document.querySelectorAll(".page[data-page-number='4'] .textLayer .highlight.selected")]
    .map((h) => h.textContent).join("") === "alpha4");
  await page.fill("#findInput", "Filler line \\d+ on page 3");
  await result("1 of 30");

  // regex and case together; an invalid pattern says so and marks the field
  await page.fill("#findInput", "UNIQUE marker alpha\\d");
  await result("* of 5");
  await page.click("#findCase");
  await result("not found");
  await page.click("#findCase");
  await page.fill("#findInput", "alpha(");
  await result("invalid regex");
  assert.equal(await page.getAttribute("#findInput", "aria-invalid"), "true");
  await page.fill("#findInput", "alpha(1|5)");
  await result("* of 2");
  assert.equal(await page.getAttribute("#findInput", "aria-invalid"), "false");
  // a pattern with only empty matches finds nothing and does not hang
  await page.fill("#findInput", "x*");
  await result("not found");

  // remembered in the webview state with the other preferences
  assert.deepEqual(await page.evaluate(() => {
    const s = /** @type {any} */ (window).__state;
    return [s.findCaseSensitive, s.findRegex];
  }), [false, true]);
  // off again: back to a literal search, where "(" is just a character
  await page.click("#findRegex");
  await page.fill("#findInput", "alpha(");
  await result("not found");
  assert.equal(await page.getAttribute("#findInput", "aria-invalid"), "false");

  assert.deepEqual(errors.filter((e) => !/Warning/.test(e)), []);
  await page.close();
});

test("find: a regex search over a long document is fast", async () => {
  const pdf = path.join(tmp, "find-long.pdf");
  fs.writeFileSync(pdf, samplePdf(200));
  const { page, errors } = await open(await serve(pdf));
  await page.locator("#viewerContainer").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Control+f");
  await page.click("#findRegex");
  // the first search extracts every page's text; time the ones after it
  await page.fill("#findInput", "alpha1\\d\\d");
  await page.waitForFunction(() => document.getElementById("findResult")?.textContent === "1 of 100", null, { timeout: 30000 });
  const ms = await page.evaluate(async () => {
    const input = /** @type {HTMLInputElement} */ (document.getElementById("findInput"));
    const t0 = performance.now();
    input.value = "Filler line 1\\d on page 1\\d\\d\\b";
    input.dispatchEvent(new Event("input"));
    const shown = () => document.getElementById("findResult")?.textContent;
    await new Promise((resolve) => {
      const check = () => (shown() === "1 of 1000" || performance.now() - t0 > 10000 ? resolve(null) : requestAnimationFrame(check));
      check();
    });
    return { ms: performance.now() - t0, shown: shown() };
  });
  assert.equal(ms.shown, "1 of 1000");
  assert.ok(ms.ms < 1000, `200 pages searched in ${Math.round(ms.ms)} ms`);
  assert.deepEqual(errors.filter((e) => !/Warning/.test(e)), []);
  await page.close();
});

test("find: a catastrophic regex runs in a worker: the viewer stays responsive, says 'regex too slow', and the next search works", async () => {
  const pdf = path.join(tmp, "find-catastrophic.pdf");
  fs.writeFileSync(pdf, makePdf([["a".repeat(40)], ["aaa bbb"]]));
  const { page, errors } = await open(await serve(pdf));
  await page.locator("#viewerContainer").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Control+f");
  await page.click("#findRegex");
  // (a+)+b over 40 a's backtracks about 2^40 steps: it would never end on the main thread
  const t0 = Date.now();
  await page.fill("#findInput", "(a+)+b");
  // the page answers at once while the worker grinds
  const busy = await page.evaluate(() => new Promise((resolve) => {
    const t = performance.now();
    requestAnimationFrame(() => resolve(performance.now() - t));
  }));
  assert.ok(/** @type {number} */ (busy) < 200, `a frame came after ${busy} ms`);
  await page.waitForFunction(() => document.getElementById("findResult")?.textContent === "regex too slow", null, { timeout: 5000 });
  assert.ok(Date.now() - t0 < 4000, `gave up after ${Date.now() - t0} ms`);
  assert.equal(await page.locator(".textLayer .highlight").count(), 0);
  // a sane pattern next: a new worker, found and highlighted
  await page.fill("#findInput", "b+");
  await page.waitForFunction(() => document.getElementById("findResult")?.textContent === "1 of 1");
  await page.fill("#findInput", "a{20}");
  await page.waitForFunction(() => /\d+ of 2$/.test(document.getElementById("findResult")?.textContent || ""));
  await page.waitForFunction(() => document.querySelectorAll(".page[data-page-number='1'] .textLayer .highlight").length > 0);
  assert.deepEqual(errors.filter((e) => !/Warning/.test(e)), []);
  await page.close();
});

test("Ctrl+wheel zooms around the pointer; a plain wheel scrolls", async () => {
  const pdf = path.join(tmp, "zoom.pdf");
  fs.writeFileSync(pdf, samplePdf(3));
  const { page, errors } = await open(await serve(pdf));
  const zoom = async () => parseInt((await page.textContent("#zoomValue")) || "", 10);
  const before = await zoom();

  // the text under the pointer stays under it while zooming in
  const span = page.locator(".page[data-page-number='1'] .textLayer span").first();
  const box = await span.boundingBox();
  assert.ok(box);
  const x = box.x + 5, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -200);
  await page.keyboard.up("Control");
  await page.waitForFunction((b) => parseInt(document.getElementById("zoomValue")?.textContent || "", 10) > b, before);
  assert.ok((await zoom()) > before);
  await page.waitForSelector(".page[data-page-number='1'] .textLayer span");
  const after = await span.boundingBox();
  assert.ok(after && Math.abs(after.x - box.x) < 40 && Math.abs(after.y + after.height / 2 - y) < 40,
    `pointer anchor moved: ${JSON.stringify(box)} -> ${JSON.stringify(after)}`);

  // zoom out again
  const zoomedIn = await zoom();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, 300);
  await page.keyboard.up("Control");
  await page.waitForFunction((b) => parseInt(document.getElementById("zoomValue")?.textContent || "", 10) < b, zoomedIn);

  // without Ctrl the wheel scrolls and leaves the zoom alone
  const z = await zoom();
  const top = await page.evaluate(() => document.getElementById("viewerContainer")?.scrollTop ?? -1);
  await page.mouse.wheel(0, 300);
  await page.waitForFunction((t) => (document.getElementById("viewerContainer")?.scrollTop ?? -1) > t, top);
  assert.equal(await zoom(), z);

  assert.deepEqual(errors.filter((e) => !/Warning/.test(e)), []);
  await page.close();
});

test("PyMuPDF-written underline and Text note render; links work", { skip: !python && "set VPDF_PYTHON to a python with pymupdf" }, async () => {
  const pdf = path.join(tmp, "annotated.pdf");
  execFileSync(python, ["-I", path.join(root, "scripts/make-annotated-pdf.py"), pdf]);
  const { page, errors } = await open(await serve(pdf));
  await page.waitForSelector(".page[data-page-number='1'] .annotationLayer section");
  assert.equal(await page.locator(".annotationLayer .underlineAnnotation").count(), 1);
  assert.equal(await page.locator(".annotationLayer .textAnnotation").count(), 1);
  assert.ok(await page.locator(".annotationLayer .textAnnotation img").evaluate((img) =>
    /** @type {HTMLImageElement} */ (img).complete && /** @type {HTMLImageElement} */ (img).naturalWidth > 0),
  "note icon loaded");

  // pdf.js's own popups are replaced by the viewer's popover (click) and tip (hover); the
  // annotation sections let the pointer through, so click where the icon is
  const icon = await page.locator(".annotationLayer .textAnnotation").boundingBox();
  assert.ok(icon);
  await page.mouse.click(icon.x + icon.width / 2, icon.y + icon.height / 2);
  const popup = page.locator(".popover:visible", { hasText: "A margin note written by PyMuPDF." });
  await popup.waitFor({ timeout: 5000 });
  assert.equal(await page.locator(".annotationLayer .popup:visible").count(), 0, "no pdf.js popup as well");

  // clicking off it closes it; hovering the underline shows the underline's note
  await page.mouse.click(600, 700);
  await popup.waitFor({ state: "hidden", timeout: 5000 });
  const ul = await page.locator(".annotationLayer .underlineAnnotation").boundingBox();
  assert.ok(ul);
  await page.mouse.move(ul.x + ul.width / 2, ul.y + ul.height / 2);
  await page.locator(".tip:visible", { hasText: "An underline written by PyMuPDF." }).waitFor({ timeout: 5000 });

  // external link -> extension; internal link -> page 3
  let mark = await count(page);
  await page.locator(".annotationLayer .linkAnnotation a[href^='https://example.org']").first().click();
  assert.deepEqual(await posted(page, { type: "openLink" }, mark), { type: "openLink", url: "https://example.org/" });
  mark = await count(page);
  await page.locator(".annotationLayer .linkAnnotation a[href^='#']").first().click();
  assert.deepEqual(await posted(page, { type: "page" }, mark), { type: "page", page: 3 });

  await page.screenshot({ path: path.join(tmp, "annotated.png") });
  assert.deepEqual(errors, []);
  await page.close();
});

// ---- marking -------------------------------------------------------------------------

/** @param {import("playwright-core").Page} page @param {Record<string, unknown>} [extra] */
async function enableMarking(page, extra = {}) {
  await page.evaluate((m) => /** @type {any} */ (window).__send({ type: "marking", enabled: true, reason: "", author: "david", keys: {}, ...m }), extra);
  await page.waitForSelector("#markTools .tool:not([disabled])");
}

/**
 * Drag-select the whole text-layer span containing `text` on `pageNo`.
 * @param {import("playwright-core").Page} page @param {number} pageNo @param {string} text
 */
async function selectSpan(page, pageNo, text) {
  const span = page.locator(`.page[data-page-number='${pageNo}'] .textLayer span`).filter({ hasText: text }).first();
  await span.scrollIntoViewIfNeeded();
  const b = await span.boundingBox();
  assert.ok(b);
  await page.mouse.move(b.x + 1, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width - 1, b.y + b.height / 2, { steps: 6 });
  await page.mouse.up();
  return b;
}

/** Answer the last request of `type` as the extension would. @param {import("playwright-core").Page} page @param {string} type @param {any} [result] */
async function answer(page, type, result = { xref: 1 }) {
  await page.evaluate(([t, r]) => {
    const w = /** @type {any} */ (window);
    const m = [...w.__posted].reverse().find((/** @type {any} */ x) => x.type === t);
    w.__send({ type: "editResult", reqId: m.reqId, op: t, ok: true, result: r });
  }, /** @type {[string, any]} */ ([type, result]));
}

/** Scale of page 1 (CSS px per PDF point) and its content-box origin. @param {import("playwright-core").Page} page */
const pageBox = (page) => page.evaluate(() => {
  const div = /** @type {HTMLElement} */ (document.querySelector(".page[data-page-number='1']"));
  const r = div.getBoundingClientRect();
  return { left: r.left + div.clientLeft, top: r.top + div.clientTop, scale: div.clientWidth / 612 };
});

test("mini-bar: a selection shows it; a style posts a mark with PDF-space rects and clears the selection", async () => {
  const pdf = path.join(tmp, "minibar.pdf");
  fs.writeFileSync(pdf, samplePdf(3));
  const { page, errors } = await open(await serve(pdf));
  assert.equal(await page.locator("#markTools .tool[disabled]").count(), 5, "tools off until the extension says marking works");
  await enableMarking(page);

  let mark = await count(page);
  const box = await selectSpan(page, 1, "Reachability of timed automata");
  const sel = /** @type {any} */ (await postedSelection(page, /^Reachability of timed automata is decidable via regions\.$/, mark));
  assert.deepEqual(sel.selection, { text: "Reachability of timed automata is decidable via regions.", page: 1 }, "selection publishing unchanged");
  await page.locator(".miniBar:visible").waitFor();
  assert.equal(await page.locator(".miniBar .styleButton").count(), 4);
  assert.equal(await page.locator(".miniBar .swatchButton").count(), 9);

  mark = await count(page);
  await page.click(".miniBar .styleButton[data-style='highlight']");
  const m = /** @type {any} */ (await posted(page, { type: "mark" }, mark));
  assert.equal(m.style, "highlight");
  assert.equal(m.color, "yellow", "the default colour");
  assert.equal(m.note, undefined);
  assert.equal(m.parts.length, 1);
  const [part] = m.parts;
  assert.equal(part.page, 1);
  assert.equal(part.text, "Reachability of timed automata is decidable via regions.");
  // The line's baseline is at y = 692 (12 pt Helvetica from x = 72): the rects must cover it, in PDF space.
  const { scale } = await pageBox(page);
  const x0 = Math.min(...part.rects.map((/** @type {number[]} */ r) => r[0]));
  const x1 = Math.max(...part.rects.map((/** @type {number[]} */ r) => r[2]));
  const y0 = Math.min(...part.rects.map((/** @type {number[]} */ r) => r[1]));
  const y1 = Math.max(...part.rects.map((/** @type {number[]} */ r) => r[3]));
  assert.ok(Math.abs(x0 - 72) < 2, `x0 ${x0}`);
  assert.ok(Math.abs(x1 - (72 + box.width / scale)) < 3, `x1 ${x1}`);
  assert.ok(y0 < 692 && y1 > 699 && y1 - y0 < 20, `y ${y0}..${y1}`);
  for (const [a, b, c, d] of part.rects) assert.ok(a < c && b < d, "normalised");

  // the selection is cleared and null is published, as with any click
  assert.deepEqual(await posted(page, { type: "selection", selection: null }, mark), { type: "selection", selection: null });
  await page.locator(".miniBar").waitFor({ state: "hidden" });
  await answer(page, "mark");

  // a swatch marks in that colour with the last style, and is remembered
  await selectSpan(page, 1, "Filler line 6 on page 1");
  mark = await count(page);
  await page.click(".miniBar .styleButton[data-style='underline']");
  assert.equal(/** @type {any} */ (await posted(page, { type: "mark" }, mark)).style, "underline");
  await selectSpan(page, 1, "Filler line 7 on page 1");
  mark = await count(page);
  await page.click(".miniBar .swatchButton[data-color='green']");
  const g = /** @type {any} */ (await posted(page, { type: "mark" }, mark));
  assert.deepEqual([g.style, g.color], ["underline", "green"]);
  assert.deepEqual(await posted(page, { type: "prefs" }, mark), { type: "prefs", style: "underline", color: "green" });

  // mark + note: an inline textbox; Enter marks with the note
  await selectSpan(page, 1, "Filler line 1 on page 1");
  mark = await count(page);
  await page.click(".miniBar .noteButton");
  await page.fill(".miniBar textarea", "a note on it");
  await page.press(".miniBar textarea", "Enter");
  const n = /** @type {any} */ (await posted(page, { type: "mark" }, mark));
  assert.deepEqual([n.style, n.color, n.note, n.parts[0].text], ["underline", "green", "a note on it", "Filler line 1 on page 1."]);

  // Escape closes the bar without marking
  await selectSpan(page, 1, "Filler line 2 on page 1");
  await page.locator(".miniBar:visible").waitFor();
  mark = await count(page);
  await page.keyboard.press("Escape");
  await page.locator(".miniBar").waitFor({ state: "hidden" });
  assert.equal(await page.evaluate((from) => /** @type {any} */ (window).__posted.slice(from).filter((/** @type {any} */ x) => x.type === "mark").length, mark), 0);

  // an error from the extension is shown
  await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    const m = [...w.__posted].reverse().find((/** @type {any} */ x) => x.type === "mark");
    w.__send({ type: "editResult", reqId: m.reqId, ok: false, error: "PDF is locked by another writer" });
  });
  await page.locator("#status.error", { hasText: "PDF is locked by another writer" }).waitFor();

  assert.deepEqual(errors, []);
  await page.close();
});

test("keys: H/U/S/X mark the selection, N and Escape switch tools, Ctrl+Z undoes; not from text fields", async () => {
  const pdf = path.join(tmp, "keys.pdf");
  fs.writeFileSync(pdf, samplePdf(2));
  const { page, errors } = await open(await serve(pdf));
  await enableMarking(page, { keys: { squiggly: "q" } });

  for (const [key, style] of [["h", "highlight"], ["u", "underline"], ["q", "squiggly"], ["x", "strikeout"]]) {
    await selectSpan(page, 1, "Reachability of timed automata");
    const mark = await count(page);
    await page.keyboard.press(key);
    const m = /** @type {any} */ (await posted(page, { type: "mark" }, mark));
    assert.equal(m.style, style, `key ${key}`);
  }
  // "s" is no longer squiggly (rebound to "q")
  await selectSpan(page, 1, "Reachability of timed automata");
  let mark = await count(page);
  await page.keyboard.press("s");
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate((from) => /** @type {any} */ (window).__posted.slice(from).filter((/** @type {any} */ x) => x.type === "mark").length, mark), 0);
  await page.keyboard.press("Escape");

  mark = await count(page);
  await page.keyboard.press("Control+z");
  await posted(page, { type: "undo" }, mark);
  await answer(page, "undo", null);
  await page.locator("#status", { hasText: "Nothing to undo" }).waitFor();
  mark = await count(page);
  await page.click("#undo");
  await posted(page, { type: "undo" }, mark);
  await answer(page, "undo", { label: "highlight" });
  await page.locator("#status", { hasText: "Undone: highlight" }).waitFor();

  await page.keyboard.press("n");
  assert.equal(await page.getAttribute("#markTools .tool[data-tool='note']", "aria-pressed"), "true");
  await page.keyboard.press("Escape");
  assert.equal(await page.getAttribute("#markTools .tool[data-tool='note']", "aria-pressed"), "false");

  // typing in a text field (the find bar) is typing
  await page.keyboard.press("Control+f");
  mark = await count(page);
  await page.keyboard.type("hun");
  await page.keyboard.press("Control+z");
  await page.waitForTimeout(150);
  assert.equal(await page.inputValue("#findInput"), "hu", "Ctrl+Z undid typing in the field");
  assert.deepEqual(await page.evaluate((from) => /** @type {any} */ (window).__posted.slice(from)
    .filter((/** @type {any} */ x) => ["mark", "undo"].includes(x.type)), mark), []);
  assert.equal(await page.getAttribute("#markTools .tool[data-tool='note']", "aria-pressed"), "false");

  assert.deepEqual(errors, []);
  await page.close();
});

test("toolbar: a sticky mark tool marks each selection at once; colour picker; margin-note tool", async () => {
  const pdf = path.join(tmp, "toolbar.pdf");
  fs.writeFileSync(pdf, samplePdf(2));
  const { page, errors } = await open(await serve(pdf));
  await enableMarking(page);

  await page.click("#colorButton");
  await page.click("#colorMenu .swatchButton[data-color='pink']");
  assert.ok(await page.locator("#colorMenu").isHidden());
  await page.click("#markTools .tool[data-tool='strikeout']");
  assert.equal(await page.getAttribute("#markTools .tool[data-tool='strikeout']", "aria-pressed"), "true");
  for (const line of ["Filler line 3 on page 1", "Filler line 4 on page 1"]) {
    const mark = await count(page);
    await selectSpan(page, 1, line);
    const m = /** @type {any} */ (await posted(page, { type: "mark" }, mark));
    assert.deepEqual([m.style, m.color, m.parts[0].text], ["strikeout", "pink", `${line}.`]);
    assert.ok(await page.locator(".miniBar").isHidden(), "no mini-bar in a mark mode");
  }
  await page.keyboard.press("Escape");
  assert.equal(await page.getAttribute("#markTools .tool[data-tool='strikeout']", "aria-pressed"), "false");

  // margin note: click a point, type, Enter
  await page.click("#markTools .tool[data-tool='note']");
  await page.locator(".page[data-page-number='1']").scrollIntoViewIfNeeded();
  const pb = await pageBox(page);
  const at = { x: pb.left + 30 * pb.scale, y: pb.top + 100 * pb.scale };
  await page.mouse.click(at.x, at.y);
  await page.locator(".noteEditor:visible textarea").fill("a margin note");
  const mark = await count(page);
  await page.keyboard.press("Enter");
  const n = /** @type {any} */ (await posted(page, { type: "note" }, mark));
  assert.equal(n.page, 1);
  assert.equal(n.note, "a margin note");
  assert.equal(n.color, "pink");
  assert.ok(Math.abs(n.point[0] - 30) < 1 && Math.abs(n.point[1] - (792 - 100)) < 1, `point ${n.point}`);
  assert.equal(await page.getAttribute("#markTools .tool[data-tool='note']", "aria-pressed"), "true", "sticky");

  assert.deepEqual(errors, []);
  await page.close();
});

test("toolbar: Annotations, then the minimap icon at the right end; no Open in Okular; the icon is a button named Minimap that toggles", async () => {
  const pdf = path.join(tmp, "toolbar-order.pdf");
  fs.writeFileSync(pdf, samplePdf(2));
  const { page, errors } = await open(await serve(pdf));
  await enableMarking(page);

  // the toolbar's buttons in order: the last two are #panelToggle and #minimapToggle
  const ids = await page.locator("#toolbar button").evaluateAll((els) => els.map((e) => e.id));
  assert.deepEqual(ids.slice(-2), ["panelToggle", "minimapToggle"]);
  assert.equal(await page.evaluate(() => document.getElementById("toolbar")?.lastElementChild?.id), "minimapToggle");
  assert.equal(await page.locator("#openExternal").count(), 0);
  assert.equal(await page.getByRole("button", { name: /okular/i }).count(), 0);

  // an icon with an accessible name and a tooltip, no visible text
  const toggle = page.getByRole("button", { name: "Minimap", exact: true });
  assert.equal(await toggle.count(), 1);
  assert.equal(await toggle.getAttribute("id"), "minimapToggle");
  assert.equal(await toggle.getAttribute("title"), "Show the minimap");
  assert.equal((await toggle.innerText()).trim(), "");
  const icon = page.locator("#minimapToggle svg.icon");
  assert.equal(await icon.count(), 1);
  assert.equal(await icon.getAttribute("aria-hidden"), "true");
  const ib = await icon.boundingBox();
  assert.ok(ib && ib.width === 16 && ib.height === 16, `icon box ${JSON.stringify(ib)}`);
  // as tall as the Annotations button next to it
  const heights = await page.locator("#panelToggle, #minimapToggle").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
  assert.ok(Math.abs(heights[0] - heights[1]) <= 1, `heights ${heights}`);

  // a click on the icon itself reaches the button: aria-pressed toggles, both ways
  assert.equal(await toggle.getAttribute("aria-pressed"), "true");
  await page.mouse.click(ib.x + ib.width / 2, ib.y + ib.height / 2);
  assert.equal(await toggle.getAttribute("aria-pressed"), "false");
  assert.ok(await page.locator("#minimap").isHidden());
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-pressed"), "true");
  assert.ok(await page.locator("#minimap").isVisible());

  assert.deepEqual(errors, []);
  await page.close();
});

test("toolbar and find bar: icon buttons in the codicon font, named and with tooltips; a toggled one framed like the find widget's options, not filled", async () => {
  const pdf = path.join(tmp, "toolbar-icons.pdf");
  fs.writeFileSync(pdf, samplePdf(2));
  const vars = {
    "--vscode-button-background": "rgb(1, 2, 3)",
    "--vscode-inputOption-activeBackground": "rgb(10, 20, 30)",
    "--vscode-inputOption-activeForeground": "rgb(40, 50, 60)",
    "--vscode-inputOption-activeBorder": "rgb(70, 80, 90)",
    "--vscode-icon-foreground": "rgb(100, 110, 120)",
  };
  const { page, errors } = await open(await serve(pdf));
  // the theme's colours, as VS Code sets them on the document
  await page.evaluate((v) => { for (const [k, x] of Object.entries(v)) document.documentElement.style.setProperty(k, x); }, vars);
  await enableMarking(page);
  await page.keyboard.press("Control+f");
  await page.locator("#findbar").waitFor();

  // each icon button: its codicon, an accessible name and a tooltip, no text of its own
  const want = {
    zoomOut: "zoom-out", zoomIn: "zoom-in", fitWidth: "arrow-both", undo: "discard", panelToggle: "list-flat",
    findPrev: "arrow-up", findNext: "arrow-down", findClose: "close",
  };
  for (const [id, icon] of Object.entries(want)) {
    const b = page.locator(`#${id}`);
    assert.equal(await b.locator(`.codicon.codicon-${icon}[aria-hidden='true']`).count(), 1, `${id}: codicon-${icon}`);
    assert.ok(await b.getAttribute("aria-label"), `${id}: aria-label`);
    assert.ok(await b.getAttribute("title"), `${id}: title`);
    assert.equal((await b.innerText()).trim(), "", `${id}: no visible text`);
  }
  const note = page.locator("#markTools .tool[data-tool='note']");
  assert.equal(await note.locator(".codicon.codicon-comment").count(), 1);
  assert.equal(await note.getAttribute("aria-label"), "Margin note tool");
  assert.equal(await page.getByRole("button", { name: "Annotations", exact: true }).getAttribute("id"), "panelToggle");

  // the codicon font is loaded (served next to its stylesheet, allowed by the CSP) and
  // draws the glyphs: a private-use character has no width in any fallback font
  await page.evaluate(() => document.fonts.ready);
  assert.ok(await page.evaluate(() => document.fonts.check("16px codicon")), "codicon font loaded");
  const glyph = await page.locator("#zoomIn .codicon").evaluate((e) => {
    const cs = getComputedStyle(e, "::before");
    const r = e.getBoundingClientRect();
    return { family: getComputedStyle(e).fontFamily, content: cs.content, width: r.width, height: r.height,
      loaded: [...document.fonts].some((f) => f.family.replace(/"/g, "") === "codicon" && f.status === "loaded") };
  });
  assert.equal(glyph.family, "codicon");
  assert.ok(glyph.loaded, "codicon FontFace loaded");
  assert.notEqual(glyph.content, "none");
  assert.ok(glyph.width >= 14 && glyph.height >= 14, `glyph box ${glyph.width}x${glyph.height}`);

  // 22 px icon buttons, transparent until hovered, in the theme's icon colour
  const look = (/** @type {string} */ sel) => page.locator(sel).evaluate((e) => {
    const cs = getComputedStyle(e);
    const r = e.getBoundingClientRect();
    return { bg: cs.backgroundColor, fg: cs.color, border: `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`, height: r.height, width: r.width };
  });
  for (const sel of ["#zoomIn", "#undo", "#findNext", "#markTools .tool[data-tool='highlight']"]) {
    const l = await look(sel);
    assert.equal(l.height, 22, `${sel}: height ${l.height}`);
    assert.ok(l.width >= 22, `${sel}: width ${l.width}`);
    assert.equal(l.bg, "rgba(0, 0, 0, 0)", `${sel}: background ${l.bg}`);
  }
  assert.equal((await look("#zoomIn")).fg, "rgb(100, 110, 120)");

  // a toggled tool: the find widget's option style, not the primary button's fill
  await page.click("#markTools .tool[data-tool='highlight']");
  await page.mouse.move(500, 400);
  const on = await look("#markTools .tool[data-tool='highlight']");
  assert.equal(on.bg, "rgb(10, 20, 30)");
  assert.equal(on.fg, "rgb(40, 50, 60)");
  assert.equal(on.border, "1px solid rgb(70, 80, 90)");
  assert.equal(on.height, 22);

  // the buttons of popovers keep the dialog look: the note editor's Add note is filled
  await page.click("#markTools .tool[data-tool='note']");
  await page.locator(".page[data-page-number='1']").scrollIntoViewIfNeeded();
  const pb = await pageBox(page);
  await page.mouse.click(pb.left + 30 * pb.scale, pb.top + 100 * pb.scale);
  const add = await look(".noteEditor:visible button.primary");
  assert.equal(add.bg, "rgb(1, 2, 3)");
  assert.notEqual(add.height, 22);
  await page.keyboard.press("Escape");
  await page.click("#markTools .tool[data-tool='note']");

  // the mini-bar marks the chosen style like a toggled option and the chosen colour with a
  // thin ring, never a thick focus-coloured outline; its textarea shows focus by its border
  await page.evaluate((v) => document.documentElement.style.setProperty("--vscode-focusBorder", v), "rgb(0, 0, 255)");
  await selectSpan(page, 1, "Filler line 5 on");
  await page.locator(".miniBar:visible").waitFor();
  const ring = (/** @type {string} */ sel) => page.locator(sel).evaluate((e) => {
    const cs = getComputedStyle(e);
    return { outline: `${cs.outlineWidth} ${cs.outlineStyle} ${cs.outlineColor}`, bg: cs.backgroundColor, border: cs.borderTopColor };
  });
  const style = await ring(".miniBar .styleButton[aria-pressed='true']");
  assert.equal(style.bg, "rgb(10, 20, 30)");
  assert.equal(style.border, "rgb(70, 80, 90)");
  assert.doesNotMatch(style.outline, /solid/, `style button outline ${style.outline}`);
  const swatch = await ring(".miniBar .swatchButton[aria-pressed='true']");
  assert.doesNotMatch(swatch.outline, /^2px|rgb\(0, 0, 255\)/, `swatch outline ${swatch.outline}`);
  await page.click(".miniBar .noteButton");
  await page.locator(".miniBar textarea").focus();
  const ta = await ring(".miniBar textarea");
  assert.equal(ta.border, "rgb(0, 0, 255)");
  assert.doesNotMatch(ta.outline, /solid/, `textarea outline ${ta.outline}`);

  assert.deepEqual(errors, []);
  await page.close();
});

test("toolbar: too narrow, it scrolls sideways with a plain wheel (not Ctrl+wheel) and keeps every button whole on one line; wide enough, the wheel leaves it alone", async (ctx) => {
  const pdf = path.join(tmp, "toolbar-narrow.pdf");
  fs.writeFileSync(pdf, samplePdf(2));
  // Playwright's headless Chromium hides all scrollbars; this one draws them, as VS Code does
  const scrollbars = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM || undefined, ignoreDefaultArgs: ["--hide-scrollbars"] });
  ctx.after(() => scrollbars.close());
  const { page, errors } = await open(await serve(pdf), undefined, scrollbars);
  await enableMarking(page);
  /** Each toolbar button's box and whether its content fits it. */
  const measure = () => page.locator("#toolbar button").evaluateAll((els) => els.map((e) => {
    const b = /** @type {HTMLElement} */ (e);
    const r = b.getBoundingClientRect();
    return { id: b.id || b.dataset.tool, width: r.width, height: r.height, scrollWidth: b.scrollWidth, clientWidth: b.clientWidth };
  }));
  await page.setViewportSize({ width: 1400, height: 800 });
  const wide = await measure();
  // icon buttons take little room: a narrow editor, as when split three ways
  await page.setViewportSize({ width: 320, height: 800 });
  const bar = () => page.evaluate(() => {
    const t = /** @type {HTMLElement} */ (document.getElementById("toolbar"));
    return { scrollLeft: t.scrollLeft, scrollWidth: t.scrollWidth, clientWidth: t.clientWidth, clientHeight: t.clientHeight,
      height: t.getBoundingClientRect().height, border: parseFloat(getComputedStyle(t).borderBottomWidth) };
  });
  await page.waitForFunction(() => {
    const t = /** @type {HTMLElement} */ (document.getElementById("toolbar"));
    return t.scrollWidth > t.clientWidth;
  });
  const narrow = await bar();
  // still 32 px, and no scrollbar takes any of it (only the bottom border)
  assert.equal(narrow.height, 32);
  assert.equal(narrow.clientHeight, narrow.height - narrow.border);

  // every button keeps the box it has with room to spare (no wrap onto a second line, no
  // squeeze) inside the bar's padding, and its whole icon or glyph shows (nothing cut)
  const buttons = await measure();
  assert.deepEqual(buttons.map((b) => b.id), wide.map((b) => b.id));
  buttons.forEach((b, i) => {
    assert.ok(Math.abs(b.width - wide[i].width) < 0.5 && Math.abs(b.height - wide[i].height) < 0.5,
      `${b.id}: ${b.width}x${b.height}, with room ${wide[i].width}x${wide[i].height}`);
    assert.ok(b.height <= 26, `${b.id}: ${b.height} px high`);
    assert.ok(b.scrollWidth <= b.clientWidth, `${b.id}: content cut (${b.scrollWidth} > ${b.clientWidth})`);
  });
  // the minimap toggle starts out of view
  const right = async () => {
    const t = await page.locator("#toolbar").boundingBox();
    const m = await page.locator("#minimapToggle").boundingBox();
    assert.ok(t && m);
    return m.x + m.width <= t.x + t.width;
  };
  assert.equal(await right(), false);

  // what the toolbar's handler did with each wheel event: seen after it, in the bubble phase
  await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.__wheels = [];
    window.addEventListener("wheel", (e) => w.__wheels.push({ ctrl: e.ctrlKey, prevented: e.defaultPrevented }), { passive: true });
  });
  const wheels = () => page.evaluate(() => /** @type {any} */ (window).__wheels);
  const t = await page.locator("#toolbar").boundingBox();
  assert.ok(t);
  await page.mouse.move(t.x + 200, t.y + t.height / 2);
  const zoom = await page.textContent("#zoomValue");

  // Ctrl+wheel over the toolbar: neither scrolls it nor zooms; the plain wheel after it
  // scrolls it by exactly its own delta
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, 40);
  await page.keyboard.up("Control");
  await page.mouse.wheel(0, 40);
  await page.waitForFunction(() => /** @type {any} */ (window).__wheels.length === 2);
  assert.deepEqual(await wheels(), [{ ctrl: true, prevented: false }, { ctrl: false, prevented: true }]);
  await page.waitForFunction(() => /** @type {HTMLElement} */ (document.getElementById("toolbar")).scrollLeft > 0);
  assert.equal((await bar()).scrollLeft, 40);
  assert.equal(await page.textContent("#zoomValue"), zoom);

  // further plain wheels reach the end, where the minimap toggle is in view and clickable
  await page.mouse.wheel(0, 2000);
  await page.waitForFunction(() => {
    const t = /** @type {HTMLElement} */ (document.getElementById("toolbar"));
    return t.scrollLeft >= t.scrollWidth - t.clientWidth - 1;
  });
  assert.equal(await right(), true);
  const m = await page.locator("#minimapToggle").boundingBox();
  assert.ok(m);
  await page.mouse.click(m.x + m.width / 2, m.y + m.height / 2);
  assert.equal(await page.getAttribute("#minimapToggle", "aria-pressed"), "false");
  // and back with the wheel the other way
  await page.mouse.move(t.x + 200, t.y + t.height / 2);
  await page.mouse.wheel(0, -2000);
  await page.waitForFunction(() => /** @type {HTMLElement} */ (document.getElementById("toolbar")).scrollLeft === 0);

  // wide enough: nothing to scroll, the wheel over the toolbar is left alone
  await page.setViewportSize({ width: 1400, height: 800 });
  await page.waitForFunction(() => {
    const t = /** @type {HTMLElement} */ (document.getElementById("toolbar"));
    return t.scrollWidth <= t.clientWidth;
  });
  await page.evaluate(() => { /** @type {any} */ (window).__wheels = []; });
  await page.mouse.wheel(0, 200);
  await page.waitForFunction(() => /** @type {any} */ (window).__wheels.length === 1);
  assert.deepEqual(await wheels(), [{ ctrl: false, prevented: false }]);
  assert.equal((await bar()).scrollLeft, 0);
  assert.equal(await right(), true);

  assert.deepEqual(errors, []);
  await page.close();
});

test("popover: hover shows the note; click shows the thread; reply; own marks edit, restyle, delete; foreign ones do not", async () => {
  const pdf = path.join(tmp, "thread.pdf");
  const { data, xref } = threadPdf();
  fs.writeFileSync(pdf, data);
  const { page, errors } = await open(await serve(pdf));
  await enableMarking(page);
  await page.waitForSelector(".page[data-page-number='1'] .annotationLayer section");
  const pb = await pageBox(page);
  /** PDF point -> client point on page 1. @param {number} x @param {number} y */
  const at = (x, y) => ({ x: pb.left + x * pb.scale, y: pb.top + (792 - y) * pb.scale });

  // hover the llm highlight: its note
  let p = at(200, 696);
  await page.mouse.move(p.x, p.y);
  await page.locator(".tip:visible", { hasText: "An llm note" }).waitFor();
  assert.match(await page.textContent(".tip") || "", /llm · Highlight/);

  // click it: the thread, A with B nested, no edit/delete on A (llm's), but on B (mine)
  await page.mouse.click(p.x, p.y);
  const pop = page.locator(".popover:visible");
  await pop.waitFor();
  const a = pop.locator(`.item[data-id='${xref.A}R']`);
  const b = a.locator(`.replies .item[data-id='${xref.B}R']`);
  assert.equal(await a.locator(":scope > .head .author").textContent(), "llm");
  assert.equal(await a.locator(":scope > .note").textContent(), "An llm note");
  assert.equal(await b.locator(":scope > .note").textContent(), "My answer");
  assert.equal(await a.locator(":scope > .actions .editButton, :scope > .actions .deleteButton, :scope > .restyle").count(), 0, "foreign: no edit");
  assert.equal(await b.locator(":scope > .actions .editButton").count(), 1);
  assert.equal(await b.locator(":scope > .actions .deleteButton").count(), 1);

  // reply to the llm mark from the reply box
  let mark = await count(page);
  await pop.locator(".replyBox textarea").fill("Thanks, agreed.");
  await pop.locator(".replyBox textarea").press("Enter");
  assert.deepEqual(await posted(page, { type: "reply" }, mark), { type: "reply", reqId: /** @type {any} */ (await posted(page, { type: "reply" }, mark)).reqId, xref: xref.A, note: "Thanks, agreed." });
  // reply to my own reply instead
  await b.locator(":scope > .actions .replyButton").click();
  assert.match(await pop.locator(".replyLabel").textContent() || "", /Reply to david/);
  mark = await count(page);
  await pop.locator(".replyBox textarea").fill("and more");
  await pop.locator(".replyBox .sendReply").click();
  assert.equal(/** @type {any} */ (await posted(page, { type: "reply" }, mark)).xref, xref.B);

  // edit and delete my reply
  mark = await count(page);
  await b.locator(":scope > .actions .editButton").click();
  await b.locator("textarea.editNote").fill("My better answer");
  // a write by someone else reloads the file while typing: the text being typed stays
  mark = await count(page);
  await page.evaluate(() => {
    /** @type {any} */ (document.querySelector(".popover textarea.editNote")).dataset.old = "1";
    /** @type {any} */ (window).__reload();
  });
  await posted(page, { type: "loaded", reload: true }, mark);
  await page.waitForFunction(() => {
    const ta = /** @type {HTMLTextAreaElement | null} */ (document.querySelector(".popover textarea.editNote"));
    return ta && !ta.dataset.old && ta.value === "My better answer";
  });
  mark = await count(page);
  await page.locator(".popover textarea.editNote").press("Enter");
  const u = /** @type {any} */ (await posted(page, { type: "update" }, mark));
  assert.deepEqual([u.xref, u.note], [xref.B, "My better answer"]);
  mark = await count(page);
  await pop.locator(`.item[data-id='${xref.B}R'] > .actions .deleteButton`).click();
  assert.equal(/** @type {any} */ (await posted(page, { type: "delete" }, mark)).xref, xref.B);

  // my underline: restyle and recolour
  await page.keyboard.press("Escape");
  await pop.waitFor({ state: "hidden" });
  p = at(100, 654);
  await page.mouse.click(p.x, p.y);
  const c = page.locator(`.popover:visible .item[data-id='${xref.C}R']`);
  await c.waitFor();
  assert.equal(await c.locator(":scope > .restyle .styleButton[aria-pressed='true']").getAttribute("data-style"), "underline");
  assert.equal(await c.locator(":scope > .restyle .swatchButton[aria-pressed='true']").getAttribute("data-color"), "green");
  assert.equal(await c.locator(`.replies .item[data-id='${xref.E}R'] > .head .author`).textContent(), "llm");
  assert.equal(await c.locator(`.replies .item[data-id='${xref.E}R'] .editButton`).count(), 0);
  mark = await count(page);
  await c.locator(":scope > .restyle .styleButton[data-style='squiggly']").click();
  const st = /** @type {any} */ (await posted(page, { type: "update" }, mark));
  assert.deepEqual([st.xref, st.style], [xref.C, "squiggly"]);
  mark = await count(page);
  await c.locator(":scope > .restyle .swatchButton[data-color='red']").click();
  const co = /** @type {any} */ (await posted(page, { type: "update" }, mark));
  assert.deepEqual([co.xref, co.color], [xref.C, "red"]);

  // the llm margin note: reply only
  await page.keyboard.press("Escape");
  p = at(38, 568);
  await page.mouse.click(p.x, p.y);
  const d = page.locator(`.popover:visible .item[data-id='${xref.D}R']`);
  await d.waitFor();
  assert.equal(await d.locator(".editButton, .deleteButton, .restyle").count(), 0);
  assert.equal(await d.locator(".replyButton").count(), 1);

  // marking off: threads still show, no reply box
  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "marking", enabled: false, reason: "pdf-reader-writer-edit not found", author: "david" }));
  await page.locator(".popover:visible .off", { hasText: "Marking is off: pdf-reader-writer-edit not found" }).waitFor();
  assert.equal(await page.locator(".popover .replyBox").count(), 0);
  assert.equal(await page.locator("#markTools .tool[disabled]").count(), 5);
  assert.match(await page.getAttribute("#markTools .tool[data-tool='highlight']", "title") || "", /pdf-reader-writer-edit not found/);

  assert.deepEqual(errors, []);
  await page.close();
});

test("side panel: every annotation by page with nested replies and marked text; click jumps and opens the popover", async () => {
  const pdf = path.join(tmp, "panel.pdf");
  const { data, xref } = threadPdf();
  fs.writeFileSync(pdf, data);
  const { page, errors } = await open(await serve(pdf));
  await enableMarking(page);
  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "goto", page: 2, reqId: 1 }));
  await page.click("#panelToggle");
  const panel = page.locator("#annotPanel:visible");
  await panel.locator(".panelHead", { hasText: "Annotations (5)" }).waitFor();
  const roots = await panel.locator(":scope > .panelItem").evaluateAll((els) => els.map((e) => /** @type {HTMLElement} */ (e).dataset.id));
  assert.deepEqual(roots, [`${xref.A}R`, `${xref.C}R`, `${xref.D}R`]);
  assert.equal(await panel.locator(`.panelItem[data-id='${xref.A}R'] .replies .panelItem[data-id='${xref.B}R'] .note`).textContent(), "My answer");
  assert.equal(await panel.locator(".pageHead").allTextContents().then((t) => t.join("|")), "Page 1");
  // yellow (1, 0.9, 0.3); pdf.js passes colours as 8-bit, so 76.5 may come out as 76
  assert.match(await panel.locator(`.panelItem[data-id='${xref.A}R'] > .head .chip`).evaluate((e) => getComputedStyle(e).backgroundColor),
    /^rgb\(255, 230, 7[67]\)$/);

  // the marked text comes from the service's list
  await page.evaluate((x) => /** @type {any} */ (window).__send({ type: "annotations", list: [{ xref: x, text: "Reachability of timed automata" }] }), xref.A);
  await panel.locator(`.panelItem[data-id='${xref.A}R'] > .quote`, { hasText: "Reachability of timed automata" }).waitFor();

  // click the underline: back on page 1, its popover open
  const mark = await count(page);
  await panel.locator(`.panelItem[data-id='${xref.C}R'] > .head`).click();
  await posted(page, { type: "page", page: 1 }, mark);
  await page.locator(`.popover:visible .item.current[data-id='${xref.C}R']`).waitFor();

  // reload (a write by anyone): the panel follows the file
  fs.writeFileSync(pdf, samplePdf(2));
  await page.evaluate(() => /** @type {any} */ (window).__reload());
  await panel.locator(".panelHead", { hasText: "Annotations (0)" }).waitFor();
  await page.locator(".popover").waitFor({ state: "hidden" });

  assert.deepEqual(errors, []);
  await page.close();
});

// ---- SyncTeX -------------------------------------------------------------------------

/** samplePdf line `k` (0-based) as a SyncTeX rect: Helvetica 12 from x = 72, baseline 720 - 14 k, page height 792. @param {number} k @param {number} [x1] */
const lineRect = (k, x1 = 380) => [72, 792 - (720 - 14 * k) - 9, x1, 792 - (720 - 14 * k) + 3];

/**
 * Answer the latest synctexHover as the extension would.
 * @param {import("playwright-core").Page} page @param {any} hit
 */
async function answerHover(page, hit) {
  await posted(page, { type: "synctexHover" });
  await page.evaluate((h) => {
    const w = /** @type {any} */ (window);
    const m = [...w.__posted].reverse().find((/** @type {any} */ x) => x.type === "synctexHover");
    w.__send({ type: "synctexHit", reqId: m.reqId, hit: h });
  }, hit);
}

test("SyncTeX: Ctrl+hover shows a grey underline and a file:line tip from the extension's answer; releasing Ctrl removes them", async () => {
  const pdf = path.join(tmp, "stx-hover.pdf");
  fs.writeFileSync(pdf, samplePdf(3));
  const { page, errors } = await open(await serve(pdf));
  const span = page.locator(".page[data-page-number='1'] .textLayer span").filter({ hasText: "Reachability of timed automata" }).first();
  const b = await span.boundingBox();
  assert.ok(b);
  const at = { x: b.x + 40, y: b.y + b.height / 2 };

  // without SyncTeX data, Ctrl+hover asks nothing
  let mark = await count(page);
  await page.mouse.move(at.x, at.y);
  await page.keyboard.down("Control");
  await page.mouse.move(at.x + 2, at.y);
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate((from) => /** @type {any} */ (window).__posted.slice(from).filter((/** @type {any} */ m) => m.type === "synctexHover").length, mark), 0);
  await page.keyboard.up("Control");

  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "synctex", available: true }));
  mark = await count(page);
  await page.keyboard.down("Control");
  await page.mouse.move(at.x + 4, at.y);
  const req = /** @type {any} */ (await posted(page, { type: "synctexHover" }, mark));
  assert.equal(req.page, 1);
  // with the word under the pointer and its context, for the extension to find in the source
  assert.deepEqual(req.anchor, { before: ["page", "1", "heading"], words: ["reachability"], after: ["of", "timed", "automata", "is", "decidable", "via"] });
  // SyncTeX space: big points from the page's top-left; the line's baseline is 100 bp down
  const { scale } = await pageBox(page);
  assert.ok(Math.abs(req.y - 97) < 6, `y ${req.y}`);
  assert.ok(Math.abs(req.x - (72 + 44 / scale)) < 3, `x ${req.x}`);
  await answerHover(page, { file: "/proj/main.tex", rel: "main.tex", line: 12, column: 0,
    text: "Reachability of timed automata is decidable via regions.", em: [0, 12], rects: [lineRect(2)] });
  const bar = page.locator(".synctexHover .bar");
  await bar.first().waitFor();
  assert.equal(await bar.count(), 1);
  const bb = await bar.first().boundingBox();
  assert.ok(bb && Math.abs(bb.x - b.x) < 3 && bb.y < at.y && bb.y + bb.height > at.y, `bar ${JSON.stringify(bb)} under the text ${JSON.stringify(b)}`);
  assert.match(await bar.first().evaluate((e) => getComputedStyle(e).borderBottomColor), /^rgba?\(96, 96, 96/, "grey");
  const tip = page.locator(".synctexTip:visible");
  await tip.waitFor();
  assert.equal(await tip.locator(".synctexWhere").textContent(), "main.tex:12");
  assert.equal(await tip.locator(".synctexLine").textContent(), "Reachability of timed automata is decidable via regions.");
  assert.equal(await tip.locator(".synctexLine .synctexWord").textContent(), "Reachability", "the matched word stands out");
  assert.equal(await bar.first().evaluate((e) => getComputedStyle(e).pointerEvents), "none", "the underline lets the pointer through");

  // releasing Ctrl removes both; a late answer to an old request shows nothing
  await page.keyboard.up("Control");
  await bar.first().waitFor({ state: "detached" });
  assert.ok(await page.locator(".synctexTip").isHidden());
  await page.evaluate((r) => {
    const w = /** @type {any} */ (window);
    const m = [...w.__posted].reverse().find((/** @type {any} */ x) => x.type === "synctexHover");
    w.__send({ type: "synctexHit", reqId: m.reqId, hit: { file: "/a.tex", rel: "a.tex", line: 1, column: null, text: "", rects: [r] } });
  }, lineRect(2));
  await page.waitForTimeout(100);
  assert.equal(await bar.count(), 0);

  // leaving the page hides too
  mark = await count(page);
  await page.keyboard.down("Control");
  await page.mouse.move(at.x + 6, at.y);
  await posted(page, { type: "synctexHover" }, mark);
  await answerHover(page, { file: "/proj/main.tex", rel: "main.tex", line: 12, column: null, text: "", rects: [lineRect(2)] });
  await bar.first().waitFor();
  await page.mouse.move(2, 2); // the toolbar, outside the viewer
  await bar.first().waitFor({ state: "detached" });
  await page.keyboard.up("Control");

  // the underline does not get in the way of a plain selection
  mark = await count(page);
  await selectSpan(page, 1, "Filler line 6 on page 1");
  const sel = /** @type {any} */ (await postedSelection(page, /^Filler line 6 on page 1\.$/, mark));
  assert.equal(sel.selection.text, "Filler line 6 on page 1.");
  // with SyncTeX data the selection carries its rects in SyncTeX space
  assert.equal(sel.selection.parts.length, 1);
  assert.equal(sel.selection.parts[0].page, 1);
  const [l, t, r, bt] = sel.selection.parts[0].rects[0];
  const base = 792 - (720 - 14 * 11);
  assert.ok(Math.abs(l - 72) < 2 && t < base && bt > base - 3 && r > l, `rect ${sel.selection.parts[0].rects[0]}`);

  assert.deepEqual(errors, []);
  await page.close();
});

test("SyncTeX: Ctrl after the pointer rests also shows it; with Ctrl held the underline follows the pointer, even when moves do not report Ctrl", async () => {
  const pdf = path.join(tmp, "stx-follow.pdf");
  fs.writeFileSync(pdf, samplePdf(3));
  const { page, errors } = await open(await serve(pdf));
  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "synctex", available: true }));
  const spanAt = async (/** @type {string} */ text) => {
    const b = await page.locator(".page[data-page-number='1'] .textLayer span").filter({ hasText: text }).first().boundingBox();
    assert.ok(b);
    return { x: b.x + 40, y: b.y + b.height / 2 };
  };
  const a = await spanAt("Reachability of timed automata");
  const c = await spanAt("Filler line 6 on page 1");
  const tip = page.locator(".synctexTip:visible .synctexWhere");

  // the pointer rests first, then Ctrl goes down: a lookup without moving
  await page.mouse.move(a.x, a.y);
  await page.waitForTimeout(100);
  let mark = await count(page);
  await page.keyboard.down("Control");
  const r1 = /** @type {any} */ (await posted(page, { type: "synctexHover" }, mark));
  assert.ok(Math.abs(r1.y - 97) < 6, `y ${r1.y}`);
  await answerHover(page, { file: "/proj/main.tex", rel: "main.tex", line: 12, column: null, text: "", rects: [lineRect(2)] });
  await page.locator(".synctexTip:visible .synctexWhere", { hasText: "main.tex:12" }).waitFor();

  // moving on with Ctrl held, in moves that report no Ctrl (Wayland): a new lookup there
  mark = await count(page);
  await page.evaluate(({ x, y }) => {
    const target = document.elementFromPoint(x, y) || document.body;
    target.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: x, clientY: y, ctrlKey: false }));
  }, c);
  const r2 = /** @type {any} */ (await posted(page, { type: "synctexHover" }, mark));
  assert.ok(r2.y > r1.y + 40, `followed down: ${r1.y} -> ${r2.y}`);
  await answerHover(page, { file: "/proj/main.tex", rel: "main.tex", line: 20, column: null, text: "", rects: [lineRect(6)] });
  await page.locator(".synctexTip:visible .synctexWhere", { hasText: "main.tex:20" }).waitFor();

  // a steady move keeps looking up on the way, not only once the pointer stops
  mark = await count(page);
  for (let i = 0; i < 12; i++) {
    await page.mouse.move(c.x + 3 * i, c.y - 4 * i);
    await page.waitForTimeout(25);
  }
  const during = await page.evaluate((from) => /** @type {any} */ (window).__posted.slice(from).filter((/** @type {any} */ m) => m.type === "synctexHover").length, mark);
  assert.ok(during >= 1, `lookups while moving: ${during}`);

  // answers come back after the pointer has moved on: an earlier one still shows, an
  // older one than the shown one does not
  await page.waitForTimeout(100);
  const reqs = [];
  for (const dy of [0, 14]) {
    mark = await count(page);
    await page.mouse.move(a.x, a.y + dy);
    reqs.push(/** @type {any} */ (await posted(page, { type: "synctexHover" }, mark)).reqId);
    await page.waitForTimeout(60);
  }
  const reply = (/** @type {number} */ reqId, /** @type {number} */ line) => page.evaluate(({ reqId, line, r }) =>
    /** @type {any} */ (window).__send({ type: "synctexHit", reqId, hit: { file: "/proj/main.tex", rel: "main.tex", line, column: null, text: "", rects: [r] } }),
  { reqId, line, r: lineRect(2) });
  await reply(reqs[0], 31);
  await page.locator(".synctexTip:visible .synctexWhere", { hasText: "main.tex:31" }).waitFor();
  await reply(reqs[1], 32);
  await page.locator(".synctexTip:visible .synctexWhere", { hasText: "main.tex:32" }).waitFor();
  await reply(reqs[0], 33);
  await page.waitForTimeout(100);
  assert.equal(await tip.textContent(), "main.tex:32");

  // releasing Ctrl ends it
  await page.keyboard.up("Control");
  await page.locator(".synctexTip").waitFor({ state: "hidden" });
  assert.equal(await tip.count(), 0);

  assert.deepEqual(errors, []);
  await page.close();
});

test("SyncTeX: Ctrl+click posts the inverse search, also on a link (which it does not follow); without data it does nothing special", async () => {
  const pdf = path.join(tmp, "stx-click.pdf");
  fs.writeFileSync(pdf, samplePdf(3));
  const { page, errors } = await open(await serve(pdf));
  await enableMarking(page);
  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "synctex", available: true }));
  const span = page.locator(".page[data-page-number='1'] .textLayer span").filter({ hasText: "Filler line 4 on page 1" }).first();
  const b = await span.boundingBox();
  assert.ok(b);
  let mark = await count(page);
  await page.keyboard.down("Control");
  await page.mouse.click(b.x + 10, b.y + b.height / 2);
  await page.keyboard.up("Control");
  const edit = /** @type {any} */ (await posted(page, { type: "synctexEdit" }, mark));
  assert.equal(edit.page, 1);
  // the clicked word and its context from the text layer
  assert.deepEqual(edit.anchor, { before: ["filler", "line", "3", "on", "page", "1"], words: ["filler"], after: ["line", "4", "on", "page", "1", "filler"] });
  assert.ok(Math.abs(edit.y - (792 - (720 - 14 * 9)) + 3) < 6, `y ${edit.y}`);
  await page.waitForTimeout(100);
  assert.ok(await page.locator(".miniBar").isHidden(), "no mini-bar, no selection");
  assert.equal(await page.evaluate(() => window.getSelection()?.toString() || ""), "");

  // the internal link on page 1 (to page 3): Ctrl+click is SyncTeX, not the link
  const link = await page.locator(".annotationLayer .linkAnnotation a").first().boundingBox();
  assert.ok(link);
  mark = await count(page);
  await page.keyboard.down("Control");
  await page.mouse.click(link.x + 5, link.y + link.height / 2);
  await page.keyboard.up("Control");
  await posted(page, { type: "synctexEdit" }, mark);
  await page.waitForTimeout(150);
  assert.equal(await page.inputValue("#pageNumber"), "1", "the link was not followed");
  // a plain click still follows it
  await page.mouse.click(link.x + 5, link.y + link.height / 2);
  await page.waitForFunction(() => /** @type {HTMLInputElement} */ (document.getElementById("pageNumber")).value === "3");

  // without SyncTeX data, Ctrl+click is a click
  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "synctex", available: false }));
  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "goto", page: 1, reqId: 2 }));
  await page.waitForFunction(() => /** @type {HTMLInputElement} */ (document.getElementById("pageNumber")).value === "1");
  const link2 = await page.locator(".annotationLayer .linkAnnotation a").first().boundingBox();
  assert.ok(link2);
  mark = await count(page);
  await page.keyboard.down("Control");
  await page.mouse.click(link2.x + 5, link2.y + link2.height / 2);
  await page.keyboard.up("Control");
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate((from) => /** @type {any} */ (window).__posted.slice(from).filter((/** @type {any} */ m) => m.type === "synctexEdit").length, mark), 0);

  assert.deepEqual(errors, []);
  await page.close();
});

test("SyncTeX: a forward search scrolls to the place, flashes it, then the flash clears", async () => {
  const pdf = path.join(tmp, "stx-flash.pdf");
  fs.writeFileSync(pdf, samplePdf(4));
  const { page, errors } = await open(await serve(pdf));
  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "synctex", available: true }));
  const mark = await count(page);
  await page.evaluate((r) => /** @type {any} */ (window).__send({ type: "synctexShow", page: 3, rects: [r], reqId: 9 }), lineRect(20));
  assert.deepEqual(await posted(page, { type: "gotoDone" }, mark), { type: "gotoDone", reqId: 9, page: 3 });
  const bar = page.locator(".synctexFlash .bar");
  await bar.first().waitFor();
  const bb = await bar.first().boundingBox();
  const vc = await page.locator("#viewerContainer").boundingBox();
  const span = await page.locator(".page[data-page-number='3'] .textLayer span").filter({ hasText: "Filler line 15 on page 3" }).first().boundingBox();
  assert.ok(bb && vc && span);
  assert.ok(bb.y >= vc.y && bb.y + bb.height <= vc.y + vc.height, "the flash is in view");
  assert.ok(Math.abs(bb.y + bb.height / 2 - (span.y + span.height / 2)) < span.height, `flash ${JSON.stringify(bb)} on the line ${JSON.stringify(span)}`);
  assert.equal(await page.inputValue("#pageNumber"), "3");
  await bar.first().waitFor({ state: "detached", timeout: 4000 });
  assert.deepEqual(errors, []);
  await page.close();
});

/**
 * The client box of the `nth` occurrence of `word` in the text layer of `pageNo`.
 * @param {import("playwright-core").Page} page @param {number} pageNo @param {string} text a span's text
 * @param {string} word @param {number} [nth]
 */
const wordBox = (page, pageNo, text, word, nth = 0) => page.evaluate(([pageNo, text, word, nth]) => {
  const span = [...document.querySelectorAll(`.page[data-page-number='${pageNo}'] .textLayer span`)]
    .find((s) => s.textContent === text);
  const node = span?.firstChild;
  if (!node) return null;
  let at = -1;
  for (let i = 0; i <= Number(nth); i++) at = String(node.textContent).indexOf(String(word), at + 1);
  const r = document.createRange();
  r.setStart(node, at);
  r.setEnd(node, at + String(word).length);
  const b = r.getBoundingClientRect();
  return { x: b.x, y: b.y, width: b.width, height: b.height };
}, /** @type {[number, string, string, number]} */ ([pageNo, text, word, nth]));

test("SyncTeX: a forward search with the word at the cursor flashes only that word (a repeated one by its context, a hyphenated one in two parts); no match flashes the line", async () => {
  const pdf = path.join(tmp, "stx-word.pdf");
  const repeated = "The model of the model checker is a model too.";
  fs.writeFileSync(pdf, makePdf([["Page 1 heading", "", repeated, ...sampleLines(1).slice(2)], sampleLines(2)]));
  const { page, errors } = await open(await serve(pdf));
  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "synctex", available: true }));
  const bars = page.locator(".synctexFlash .bar");
  const show = async (/** @type {any} */ msg) => {
    await page.evaluate(() => document.querySelector(".synctexFlash")?.replaceChildren());
    const mark = await count(page);
    await page.evaluate((m) => /** @type {any} */ (window).__send({ type: "synctexShow", reqId: 5, ...m }), msg);
    await posted(page, { type: "gotoDone", reqId: 5 }, mark);
    await bars.first().waitFor();
    return Promise.all((await bars.all()).map((b) => b.boundingBox()));
  };
  /** @param {any} a @param {any} b */
  const near = (a, b, tol = 2) => a && b && Math.abs(a.x - b.x) < tol && Math.abs(a.width - b.width) < tol
    && Math.abs(a.y + a.height / 2 - (b.y + b.height / 2)) < b.height / 2;

  // the second "model" of the line: its context ("of the" before, "checker" after) picks it
  let got = await show({ page: 1, rects: [lineRect(2)],
    anchor: { before: ["heading", "the", "model", "of", "the"], words: ["model"], after: ["checker", "is", "a", "model", "too"] } });
  let want = await wordBox(page, 1, repeated, "model", 1);
  assert.equal(got.length, 1);
  assert.ok(near(got[0], want), `flash ${JSON.stringify(got[0])} on the word ${JSON.stringify(want)}`);
  // the third one, and two words the cursor spans
  got = await show({ page: 1, rects: [lineRect(2)], anchor: { before: ["is", "a"], words: ["model"], after: ["too", "reachability"] } });
  assert.ok(near(got[0], await wordBox(page, 1, repeated, "model", 2)), "the third model");
  got = await show({ page: 1, rects: [lineRect(2)], anchor: { before: ["the", "model"], words: ["checker", "is"], after: ["a"] } });
  want = await wordBox(page, 1, repeated, "checker is");
  assert.ok(got.length === 1 && near(got[0], want), `flash ${JSON.stringify(got)} on "checker is" ${JSON.stringify(want)}`);

  // a word TeX hyphenated across two printed lines: both parts
  got = await show({ page: 1, rects: [lineRect(4), lineRect(5)], anchor: { before: ["this", "sentence", "is"], words: ["hyphenated"], after: ["across"] } });
  assert.equal(got.length, 2, JSON.stringify(got));
  assert.ok(near(got[0], await wordBox(page, 1, "This sentence is hyphen-", "hyphen-")), "first part");
  assert.ok(near(got[1], await wordBox(page, 1, "ated across two lines.", "ated")), "second part");

  // a word that is not there, two places alike, or no anchor: the line, as before
  const line = await show({ page: 1, rects: [lineRect(2)] });
  for (const anchor of [{ before: [], words: ["absent"], after: [] }, { before: [], words: ["model"], after: [] }]) {
    got = await show({ page: 1, rects: [lineRect(2)], anchor });
    assert.equal(got.length, 1);
    assert.ok(near(got[0], line[0]) && /** @type {any} */ (got[0]).width > 300, `the line ${JSON.stringify(got[0])}`);
  }

  // a word printed on lines just after the line's boxes (a macro argument): found there
  got = await show({ page: 1, rects: [lineRect(6)], near: [{ page: 1, rects: [lineRect(7), lineRect(8)] }],
    anchor: { before: ["filler", "line", "2", "on"], words: ["page"], after: ["1", "filler"] } });
  assert.ok(near(got[0], await wordBox(page, 1, "Filler line 2 on page 1.", "page")), `in the near lines: ${JSON.stringify(got)}`);

  // on a page whose text layer is not rendered yet: it waits for it
  got = await show({ page: 2, rects: [lineRect(33)], anchor: { before: ["filler", "line", "28", "on"], words: ["page"], after: ["2"] } });
  assert.ok(near(got[0], await wordBox(page, 2, "Filler line 28 on page 2.", "page")), `page 2: ${JSON.stringify(got)}`);
  assert.equal(await page.inputValue("#pageNumber"), "2");

  assert.deepEqual(errors, []);
  await page.close();
});

test("SyncTeX: Ctrl+wheel still zooms, and hides the underline during the gesture", async () => {
  const pdf = path.join(tmp, "stx-zoom.pdf");
  fs.writeFileSync(pdf, samplePdf(3));
  const { page, errors } = await open(await serve(pdf));
  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "synctex", available: true }));
  const zoom = async () => parseInt((await page.textContent("#zoomValue")) || "", 10);
  const span = page.locator(".page[data-page-number='1'] .textLayer span").filter({ hasText: "Reachability" }).first();
  const b = await span.boundingBox();
  assert.ok(b);
  const mark = await count(page);
  await page.mouse.move(b.x + 20, b.y + b.height / 2);
  await page.keyboard.down("Control");
  await page.mouse.move(b.x + 22, b.y + b.height / 2);
  await posted(page, { type: "synctexHover" }, mark);
  await answerHover(page, { file: "/p/a.tex", rel: "a.tex", line: 3, column: null, text: "", rects: [lineRect(2)] });
  await page.locator(".synctexHover .bar").first().waitFor();
  const before = await zoom();
  await page.mouse.wheel(0, -200);
  await page.locator(".synctexHover .bar").first().waitFor({ state: "detached" });
  await page.waitForFunction((z) => parseInt(document.getElementById("zoomValue")?.textContent || "", 10) > z, before);
  await page.keyboard.up("Control");
  assert.ok((await zoom()) > before);
  assert.deepEqual(errors, []);
  await page.close();
});

// ---- minimap -------------------------------------------------------------------------

/** Open the minimap (on by default) and wait for its thumbnails. @param {import("playwright-core").Page} page @param {number} pages */
async function openMinimap(page, pages) {
  if (await page.getAttribute("#minimapToggle", "aria-pressed") !== "true") await page.click("#minimapToggle");
  await page.waitForFunction((n) => document.querySelectorAll("#minimap .thumb").length === n, pages);
}

/** Does thumbnail `n`'s canvas show text (dark opaque pixels)? Runs in the page. @param {number} n */
function thumbInked(n) {
  const c = /** @type {HTMLCanvasElement | null} */ (document.querySelector(`#minimap .thumb[data-page-number='${n}'] canvas`));
  const ctx = c && c.width > 1 ? c.getContext("2d") : null;
  if (!c || !ctx) return false;
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  for (let i = 0; i < d.length; i += 4) if (d[i + 3] === 255 && d[i] < 160) return true;
  return false;
}

/** Thumbnail `n` and the viewport box, in minimap content coordinates. Runs in the page. @param {number} n */
function minimapGeom(n) {
  const m = /** @type {HTMLElement} */ (document.getElementById("minimap"));
  const t = /** @type {HTMLElement} */ (m.querySelector(`.thumb[data-page-number='${n}']`));
  const b = /** @type {HTMLElement} */ (m.querySelector(".viewportBox"));
  return {
    thumbTop: t.offsetTop, thumbBottom: t.offsetTop + t.offsetHeight, boxTop: b.offsetTop, boxHeight: b.offsetHeight,
    boxHidden: b.hidden, scrollTop: m.scrollTop, clientHeight: m.clientHeight, scrollHeight: m.scrollHeight,
  };
}

test("minimap: on by default with one thumbnail per page in the page's aspect ratio; visible thumbnails render; the toggle is remembered", async () => {
  const pdf = path.join(tmp, "minimap.pdf");
  fs.writeFileSync(pdf, samplePdf(5));
  const url = await serve(pdf);
  const { page, errors } = await open(url);
  assert.equal(await page.evaluate(() => /** @type {any} */ (window).__state.minimapOpen), undefined, "nothing saved yet");
  await page.waitForFunction(() => document.querySelectorAll("#minimap .thumb").length === 5);
  assert.equal(await page.getAttribute("#minimapToggle", "aria-pressed"), "true");
  assert.ok(await page.locator("#minimap").isVisible());
  assert.equal(await page.evaluate(() => document.body.classList.contains("minimap-open")), true);
  const ratios = await page.locator(".page").evaluateAll((els) => els.map((e) => e.clientHeight / e.clientWidth));
  const thumbs = await page.locator("#minimap .thumb").evaluateAll((els) => els.map((e) => ({ w: e.clientWidth, h: e.clientHeight, title: /** @type {HTMLElement} */ (e).title })));
  thumbs.forEach((t, i) => {
    assert.equal(t.w, 100);
    assert.ok(Math.abs(t.h - 100 * ratios[i]) <= 1, `thumb ${i + 1}: ${t.h} px for ratio ${ratios[i]}`);
    assert.equal(t.title, `Page ${i + 1}`);
  });
  await page.waitForFunction(thumbInked, 1);
  // page 5 is not drawn by the main view at this zoom: its thumbnail is the minimap's own render
  await page.waitForFunction(thumbInked, 5);

  // the toggle hides it and is remembered; annotate.mjs's preferences and the minimap's
  // share the state, in both directions
  await page.click("#minimapToggle");
  assert.ok(await page.locator("#minimap").isHidden());
  assert.equal(await page.getAttribute("#minimapToggle", "aria-pressed"), "false");
  assert.equal(await page.evaluate(() => document.body.classList.contains("minimap-open")), false);
  await page.click("#panelToggle");
  assert.deepEqual(await page.evaluate(() => {
    const s = /** @type {any} */ (window).__state;
    return [s.minimapOpen, s.panelOpen];
  }), [false, true]);
  await page.click("#minimapToggle");
  assert.deepEqual(await page.evaluate(() => {
    const s = /** @type {any} */ (window).__state;
    return [s.minimapOpen, s.panelOpen];
  }), [true, true]);
  assert.ok(await page.locator("#minimap").isVisible());

  // a saved "closed" starts it closed
  const closed = await open(url, () => {
    /** @type {any} */ (window).__state = { minimapOpen: false };
  });
  assert.ok(await closed.page.locator("#minimap").isHidden());
  assert.equal(await closed.page.getAttribute("#minimapToggle", "aria-pressed"), "false");
  assert.equal(await closed.page.evaluate(() => document.body.classList.contains("minimap-open")), false);
  await openMinimap(closed.page, 5);
  assert.equal(await closed.page.evaluate(() => /** @type {any} */ (window).__state.minimapOpen), true);

  assert.deepEqual(errors, []);
  assert.deepEqual(closed.errors, []);
  await closed.page.close();
  await page.close();
});

test("minimap: its width follows the panel's (a tenth, in 10 px steps); thumbnails are redrawn at the new size", async () => {
  const pdf = path.join(tmp, "minimap-width.pdf");
  fs.writeFileSync(pdf, samplePdf(3));
  const { page, errors } = await open(await serve(pdf));
  await openMinimap(page, 3);
  await page.waitForFunction(thumbInked, 1);
  const geom = () => page.evaluate(() => {
    const m = /** @type {HTMLElement} */ (document.getElementById("minimap"));
    const c = /** @type {HTMLElement} */ (document.getElementById("viewerContainer"));
    const t = /** @type {HTMLElement} */ (m.querySelector(".thumb[data-page-number='1']"));
    const canvas = /** @type {HTMLCanvasElement} */ (t.querySelector("canvas"));
    return {
      minimap: m.getBoundingClientRect().width, thumbW: t.clientWidth, thumbH: t.clientHeight,
      viewerRight: window.innerWidth - c.getBoundingClientRect().right, canvasW: canvas.width,
      dpr: Math.min(2, window.devicePixelRatio || 1),
    };
  });
  const ratio = await page.locator(".page[data-page-number='1']").evaluate((e) => e.clientHeight / e.clientWidth);
  const g1 = await geom();
  assert.deepEqual([g1.minimap, g1.thumbW, g1.viewerRight], [120, 100, 120], "1000 px: as before");

  await page.setViewportSize({ width: 1600, height: 800 });
  await page.waitForFunction(() => document.getElementById("minimap")?.getBoundingClientRect().width === 180);
  // the main view's pages are drawn again (fit width): the thumbnail is redrawn at 160 px
  await page.waitForFunction((w) => {
    const c = /** @type {HTMLCanvasElement | null} */ (document.querySelector("#minimap .thumb[data-page-number='1'] canvas"));
    return c?.width === w;
  }, Math.round(160 * g1.dpr));
  const g2 = await geom();
  assert.equal(g2.thumbW, 160);
  assert.ok(Math.abs(g2.thumbH - 160 * ratio) <= 1, `thumb height ${g2.thumbH} for ratio ${ratio}`);
  assert.equal(g2.viewerRight, 180, "the pages end where the minimap starts");
  await page.waitForFunction(thumbInked, 1);
  // the annotations panel sits to the minimap's left
  await page.click("#panelToggle");
  assert.equal(await page.evaluate(() => window.innerWidth - (document.getElementById("annotPanel")?.getBoundingClientRect().right ?? 0)), 180);
  assert.equal(await page.evaluate(() => window.innerWidth - (document.getElementById("viewerContainer")?.getBoundingClientRect().right ?? 0)), 500);
  await page.click("#panelToggle");

  // narrow: down to the 60 px floor
  await page.setViewportSize({ width: 400, height: 800 });
  await page.waitForFunction(() => document.getElementById("minimap")?.getBoundingClientRect().width === 80);
  assert.equal((await geom()).thumbW, 60);
  // a resize within the same 10 px step changes nothing
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.waitForFunction(() => document.getElementById("minimap")?.getBoundingClientRect().width === 120);
  await page.setViewportSize({ width: 1020, height: 800 });
  await page.waitForTimeout(100);
  assert.equal((await geom()).minimap, 120);

  assert.deepEqual(errors.filter((e) => !/Warning/.test(e)), []);
  await page.close();
});

test("minimap: the viewport box follows scrolling and zoom; click and drag scroll the pages", async () => {
  const pdf = path.join(tmp, "minimap-box.pdf");
  fs.writeFileSync(pdf, samplePdf(5));
  const { page, errors } = await open(await serve(pdf));
  await openMinimap(page, 5);

  let mark = await count(page);
  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "goto", page: 3, reqId: 3 }));
  await posted(page, { type: "gotoDone", reqId: 3 }, mark);
  await page.waitForFunction((n) => {
    const m = /** @type {HTMLElement} */ (document.getElementById("minimap"));
    const t = /** @type {HTMLElement} */ (m.querySelector(`.thumb[data-page-number='${n}']`));
    const b = /** @type {HTMLElement} */ (m.querySelector(".viewportBox"));
    return !b.hidden && b.offsetTop >= t.offsetTop && b.offsetTop < t.offsetTop + t.offsetHeight;
  }, 3);
  assert.ok(await page.locator("#minimap .thumb.current[data-page-number='3']").count(), "page 3 is marked current");

  // a click scrolls the pages there
  const t5 = await page.locator("#minimap .thumb[data-page-number='5']").boundingBox();
  const t2 = await page.locator("#minimap .thumb[data-page-number='2']").boundingBox();
  assert.ok(t5 && t2);
  mark = await count(page);
  await page.mouse.click(t5.x + t5.width / 2, t5.y + t5.height / 2);
  await posted(page, { type: "page", page: 5 }, mark);

  // a drag follows the pointer
  mark = await count(page);
  await page.mouse.move(t5.x + t5.width / 2, t5.y + t5.height / 2);
  await page.mouse.down();
  await page.mouse.move(t2.x + t2.width / 2, t2.y + t2.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForFunction((start) => {
    const pages = /** @type {any} */ (window).__posted.slice(start).filter((/** @type {any} */ m) => m.type === "page");
    return pages.length && pages[pages.length - 1].page <= 2;
  }, mark);

  // zooming in shows less of the document: a smaller box
  const before = await page.evaluate(minimapGeom, 2);
  await page.click("#zoomIn");
  await page.waitForFunction((h) => {
    const b = /** @type {HTMLElement} */ (document.querySelector("#minimap .viewportBox"));
    return b.offsetHeight < h;
  }, before.boxHeight);

  assert.deepEqual(errors, []);
  await page.close();
});

test("minimap: a reload keeps the thumbnails on screen and re-renders them", async () => {
  const pdf = path.join(tmp, "minimap-reload.pdf");
  fs.writeFileSync(pdf, samplePdf(5));
  const { page, errors } = await open(await serve(pdf));
  await openMinimap(page, 5);
  await page.waitForFunction(thumbInked, 1);
  const image = () => page.evaluate(() => /** @type {HTMLCanvasElement} */ (document.querySelector("#minimap .thumb[data-page-number='1'] canvas")).toDataURL());
  const old = await image();
  await page.evaluate(() => {
    /** @type {HTMLElement} */ (document.querySelector("#minimap .thumb[data-page-number='1']")).dataset.marker = "kept";
  });

  // the same pages with other text (the heading of each page gains "v2")
  fs.writeFileSync(pdf, samplePdf(5, "v2"));
  const mark = await count(page);
  await page.evaluate(() => /** @type {any} */ (window).__reload());
  await posted(page, { type: "loaded", reload: true }, mark);
  assert.equal(await page.locator("#minimap .thumb").count(), 5);
  assert.equal(await page.getAttribute("#minimap .thumb[data-page-number='1']", "data-marker"), "kept", "the same element");
  assert.ok(await page.evaluate(thumbInked, 1), "the old image stays until the new one is ready");
  await page.waitForFunction((o) => /** @type {HTMLCanvasElement} */ (document.querySelector("#minimap .thumb[data-page-number='1'] canvas")).toDataURL() !== o, old);
  assert.ok(await page.evaluate(thumbInked, 1));

  // other page sizes: made anew
  fs.writeFileSync(pdf, samplePdf(3));
  await page.evaluate(() => /** @type {any} */ (window).__reload());
  await page.waitForFunction(() => document.querySelectorAll("#minimap .thumb").length === 3);
  assert.equal(await page.getAttribute("#minimap .thumb[data-page-number='1']", "data-marker"), null);

  assert.deepEqual(errors, []);
  await page.close();
});

test("minimap: annotations show as coloured rects on their page", async () => {
  const pdf = path.join(tmp, "minimap-annots.pdf");
  fs.writeFileSync(pdf, threadPdf().data);
  const { page, errors } = await open(await serve(pdf));
  await openMinimap(page, 2);
  const marks = page.locator("#minimap .thumb[data-page-number='1'] .overlay > *");
  // highlight A, underline C, margin note D; the replies B and E are not drawn
  await page.waitForFunction(() => document.querySelectorAll("#minimap .thumb[data-page-number='1'] .overlay > *").length === 3);
  const got = await marks.evaluateAll((els) => els.map((e) => {
    const s = getComputedStyle(e);
    return { note: e.classList.contains("noteMark"), bg: s.backgroundColor, left: parseFloat(s.left), top: parseFloat(s.top), w: parseFloat(s.width), h: parseFloat(s.height) };
  }));
  for (const m of got) assert.notEqual(m.bg, "rgba(0, 0, 0, 0)");
  const yellow = got.find((m) => /^rgb\(255, 230, 7[67]\)$/.test(m.bg));
  assert.ok(yellow, `the yellow highlight: ${JSON.stringify(got)}`);
  // its quad: x 72..400, y 689..703 on a 612 x 792 page, in a 100 x 129 px thumbnail
  assert.ok(Math.abs(yellow.left - (72 / 612) * 100) < 1 && Math.abs(yellow.top - ((792 - 703) / 792) * 129) < 1, JSON.stringify(yellow));
  assert.ok(Math.abs(yellow.w - (328 / 612) * 100) < 1 && yellow.h >= 2, JSON.stringify(yellow));
  assert.equal(got.filter((m) => m.note).length, 1);
  assert.equal(await page.locator("#minimap .thumb[data-page-number='2'] .overlay > *").count(), 0);

  assert.deepEqual(errors, []);
  await page.close();
});

test("minimap: a long document's minimap scrolls so the box stays in view", async () => {
  const pdf = path.join(tmp, "minimap-long.pdf");
  fs.writeFileSync(pdf, samplePdf(60));
  const { page, errors } = await open(await serve(pdf));
  await openMinimap(page, 60);
  await page.waitForFunction(thumbInked, 1);
  await page.evaluate(() => {
    const c = /** @type {HTMLElement} */ (document.getElementById("viewerContainer"));
    c.scrollTop = c.scrollHeight;
  });
  await page.waitForFunction(() => {
    const m = /** @type {HTMLElement} */ (document.getElementById("minimap"));
    const b = /** @type {HTMLElement} */ (m.querySelector(".viewportBox"));
    return m.scrollTop > 0 && b.offsetTop >= m.scrollTop && b.offsetTop < m.scrollTop + m.clientHeight;
  });
  const g = await page.evaluate(minimapGeom, 60);
  assert.ok(g.boxTop + g.boxHeight <= g.thumbBottom + 1, `the box ends at the last page: ${JSON.stringify(g)}`);

  // lazily: the thumbnails in view render, those never near it do not
  await page.waitForFunction(thumbInked, 60);
  assert.equal(await page.evaluate(thumbInked, 30), false);
  // and the eviction sweep (a second after the minimap stops) leaves the ones in view alone
  await page.waitForTimeout(1300);
  assert.ok(await page.evaluate(thumbInked, 60));

  assert.deepEqual(errors, []);
  await page.close();
});

test("minimap: the pages the main view renders are copied into their thumbnails; without idle time nothing else renders", async () => {
  const pdf = path.join(tmp, "minimap-copy.pdf");
  fs.writeFileSync(pdf, samplePdf(5));
  // no idle callbacks ever: the minimap's own renders cannot start; it starts closed
  const { page, errors } = await open(await serve(pdf), () => {
    const w = /** @type {any} */ (window);
    w.requestIdleCallback = () => 0;
    w.cancelIdleCallback = () => {};
    w.__state = { minimapOpen: false };
  });
  await openMinimap(page, 5);
  // page 1 was drawn before the minimap opened: copied when it opens
  await page.waitForFunction(thumbInked, 1);
  // page 5 is not drawn by the main view at this zoom, so its thumbnail stays blank
  const drawn = (/** @type {number} */ n) => page.evaluate((k) => {
    const div = /** @type {HTMLElement} */ (document.querySelector(`.page[data-page-number='${k}']`));
    return div.hasAttribute("data-loaded") || !!div.querySelector("canvas");
  }, n);
  assert.equal(await drawn(5), false);
  await page.waitForTimeout(700);
  assert.equal(await page.evaluate(thumbInked, 5), false);

  // a reload: the main view draws page 1 again, and its thumbnail follows (on pagerendered)
  const image = () => page.evaluate(() => /** @type {HTMLCanvasElement} */ (document.querySelector("#minimap .thumb[data-page-number='1'] canvas")).toDataURL());
  const old = await image();
  fs.writeFileSync(pdf, samplePdf(5, "v2"));
  await page.evaluate(() => /** @type {any} */ (window).__reload());
  await page.waitForFunction((o) => /** @type {HTMLCanvasElement} */ (document.querySelector("#minimap .thumb[data-page-number='1'] canvas")).toDataURL() !== o, old);
  assert.ok(await page.evaluate(thumbInked, 1));
  assert.equal(await drawn(5), false);
  assert.equal(await page.evaluate(thumbInked, 5), false);

  assert.deepEqual(errors, []);
  await page.close();
});

test("minimap: thumbnails far from view are emptied, those near it kept", async () => {
  const pdf = path.join(tmp, "minimap-evict.pdf");
  fs.writeFileSync(pdf, samplePdf(60));
  const { page, errors } = await open(await serve(pdf));
  await openMinimap(page, 60);
  await page.waitForFunction(thumbInked, 1);
  const mark = await count(page);
  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "goto", page: 60, reqId: 60 }));
  await posted(page, { type: "gotoDone", reqId: 60 }, mark);
  await page.waitForFunction(thumbInked, 60);
  // page 1 is 59 pages from anything in view: emptied, its element and height kept
  await page.waitForFunction(() => {
    const c = /** @type {HTMLCanvasElement} */ (document.querySelector("#minimap .thumb[data-page-number='1'] canvas"));
    return c.width === 1 && c.height === 1;
  }, null, { timeout: 5000 });
  assert.equal(await page.locator("#minimap .thumb").count(), 60);
  assert.ok(Math.abs((await page.locator("#minimap .thumb[data-page-number='1']").evaluate((e) => e.clientHeight)) - 129) <= 1);
  for (let n = 55; n <= 60; n++) await page.waitForFunction(thumbInked, n);

  // back at the start, page 1 comes back (copied from the main view)
  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "goto", page: 1, reqId: 61 }));
  await page.waitForFunction(thumbInked, 1);

  assert.deepEqual(errors, []);
  await page.close();
});

test("minimap: a landscape page and a page with /Rotate 90 get landscape thumbnails, and their own renders are upright", async () => {
  const pdf = path.join(tmp, "minimap-rotate.pdf");
  // page 3 landscape by its size, page 4 by /Rotate 90; neither is drawn by the main view
  const boxes = [undefined, undefined, { size: /** @type {[number, number]} */ ([792, 612]) }, { rotate: 90 }];
  fs.writeFileSync(pdf, makePdf([1, 2, 3, 4, 5, 6].map((p) => sampleLines(p)), { boxes }));
  const { page, errors } = await open(await serve(pdf));
  await openMinimap(page, 6);
  for (const n of [3, 4]) {
    // every page's size is known after pagesloaded: the thumbnail is 100 x 77
    await page.waitForFunction((k) => {
      const t = /** @type {HTMLElement} */ (document.querySelector(`#minimap .thumb[data-page-number='${k}']`));
      return Math.abs(t.clientHeight - (100 * 612) / 792) <= 1;
    }, n);
    await page.waitForFunction(thumbInked, n);
    // the image has the thumbnail's shape (an own render of page 4 that left out its
    // /Rotate would be portrait, squeezed into the landscape box)
    await page.waitForFunction((k) => {
      const t = /** @type {HTMLElement} */ (document.querySelector(`#minimap .thumb[data-page-number='${k}']`));
      const c = /** @type {HTMLCanvasElement} */ (t.querySelector("canvas"));
      return Math.abs(c.height / c.width - t.clientHeight / t.clientWidth) < 0.03;
    }, n, { timeout: 5000 });
  }
  assert.equal(await page.evaluate(() => /** @type {HTMLElement} */ (document.querySelector(".page[data-page-number='4']")).querySelector("canvas")), null, "page 4 was the minimap's own render");

  assert.deepEqual(errors, []);
  await page.close();
});

test("minimap: a page request that never settles does not stop the thumbnails after a reload", async () => {
  const pdf = path.join(tmp, "minimap-stuck.pdf");
  fs.writeFileSync(pdf, samplePdf(10));
  // The reply to the first request for page 6 never arrives, as when the worker answers
  // after the old document of a reload has gone (its message handler is destroyed and
  // the request's promise is never settled).
  const { page, errors } = await open(await serve(pdf), () => {
    const w = /** @type {any} */ (window);
    w.__holdPage = 5;
    w.__held = 0;
    const Base = w.Worker;
    /** @type {Set<string>} */
    const held = new Set();
    w.Worker = class extends Base {
      /** @param {any} m @param {any} [t] */
      postMessage(m, t) {
        if (m && m.action === "GetPage" && m.data?.pageIndex === w.__holdPage) {
          w.__holdPage = null;
          w.__held++;
          held.add(`${m.sourceName}:${m.callbackId}`);
        }
        return super.postMessage(m, t);
      }
      /** @param {string} type @param {any} fn @param {any} [opts] */
      addEventListener(type, fn, opts) {
        if (type !== "message") return super.addEventListener(type, fn, opts);
        return super.addEventListener(type, (/** @type {MessageEvent} */ e) => {
          const d = e.data;
          if (d && d.callback && held.has(`${d.targetName}:${d.callbackId}`)) return;
          fn.call(this, e);
        }, opts);
      }
    };
  });
  await openMinimap(page, 10);
  // pages 3 to 5 are the minimap's own renders; page 6's waits for its page
  for (const n of [3, 4, 5]) await page.waitForFunction(thumbInked, n);
  assert.equal(await page.evaluate(() => /** @type {any} */ (window).__held), 1);
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate(thumbInked, 7), false, "page 7 waits behind page 6");

  const image = (/** @type {number} */ n) => page.evaluate((k) => /** @type {HTMLCanvasElement} */ (document.querySelector(`#minimap .thumb[data-page-number='${k}'] canvas`)).toDataURL(), n);
  const old = await image(4);
  fs.writeFileSync(pdf, samplePdf(10, "v2"));
  const mark = await count(page);
  await page.evaluate(() => /** @type {any} */ (window).__reload());
  await posted(page, { type: "loaded", reload: true }, mark);
  // the new document's page 4 is rendered into its thumbnail (the main view does not draw it)
  await page.waitForFunction((o) => /** @type {HTMLCanvasElement} */ (document.querySelector("#minimap .thumb[data-page-number='4'] canvas")).toDataURL() !== o, old, { timeout: 5000 });
  await page.waitForFunction(thumbInked, 7);

  assert.deepEqual(errors, []);
  await page.close();
});

/** Init script: idle callbacks run only when the test calls `window.__idle()`. */
function manualIdle() {
  const w = /** @type {any} */ (window);
  /** @type {(Function | null)[]} */
  const q = [];
  w.requestIdleCallback = (/** @type {Function} */ fn) => q.push(fn);
  w.cancelIdleCallback = (/** @type {number} */ id) => {
    q[id - 1] = null;
  };
  w.__idlePending = () => q.some(Boolean);
  w.__idle = () => {
    const fns = q.slice();
    q.fill(null);
    for (const f of fns) f?.({ didTimeout: false, timeRemaining: () => 50 });
  };
}

test("minimap: a hidden tab renders no thumbnails; shown again, it does", async () => {
  const pdf = path.join(tmp, "minimap-hidden.pdf");
  fs.writeFileSync(pdf, samplePdf(5));
  const { page, errors } = await open(await serve(pdf), manualIdle);
  await openMinimap(page, 5);
  await page.waitForFunction(thumbInked, 1);
  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "visibility", visible: false }));
  // well past the quiet period, with idle time on offer every frame
  const until = Date.now() + 800;
  while (Date.now() < until) {
    await page.evaluate(() => /** @type {any} */ (window).__idle());
    await page.waitForTimeout(50);
  }
  assert.equal(await page.evaluate(thumbInked, 5), false);

  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "visibility", visible: true }));
  const end = Date.now() + 5000;
  while (!(await page.evaluate(thumbInked, 5))) {
    assert.ok(Date.now() < end, "page 5 rendered once shown");
    await page.evaluate(() => /** @type {any} */ (window).__idle());
    await page.waitForTimeout(50);
  }

  assert.deepEqual(errors, []);
  await page.close();
});

test("minimap: a click puts that point of the page in the middle of the view; the box matches the view, also with the find bar and the side panel open; closed, the pages get its width", async () => {
  const pdf = path.join(tmp, "minimap-seek.pdf");
  fs.writeFileSync(pdf, samplePdf(60));
  const { page, errors } = await open(await serve(pdf));
  await openMinimap(page, 60);

  /** Where the middle of the view is: page and fraction of its height. */
  const middle = () => page.evaluate(() => {
    const c = /** @type {HTMLElement} */ (document.getElementById("viewerContainer"));
    const r = c.getBoundingClientRect();
    const y = r.top + c.clientHeight / 2;
    for (const p of document.querySelectorAll(".page")) {
      const b = p.getBoundingClientRect();
      if (y >= b.top && y < b.bottom) return { page: Number(/** @type {HTMLElement} */ (p).dataset.pageNumber), frac: (y - b.top) / b.height };
    }
    return null;
  });
  /** The box against the view (not at the last page). */
  const boxCheck = () => page.evaluate(() => {
    const c = /** @type {HTMLElement} */ (document.getElementById("viewerContainer"));
    const m = /** @type {HTMLElement} */ (document.getElementById("minimap"));
    const b = /** @type {HTMLElement} */ (m.querySelector(".viewportBox"));
    const cr = c.getBoundingClientRect();
    // measured afresh: from a page's top to the next one's onto the same span of the thumbnails
    const pages = [...document.querySelectorAll(".page")].map((p) => p.getBoundingClientRect().top - cr.top + c.scrollTop);
    const tops = [...m.querySelectorAll(".thumb")].map((t) => /** @type {HTMLElement} */ (t).offsetTop);
    /** @param {number} y content y of the view */
    const at = (y) => {
      const i = pages.findLastIndex((top) => top <= y);
      return tops[i] + ((y - pages[i]) / (pages[i + 1] - pages[i])) * (tops[i + 1] - tops[i]);
    };
    return { top: b.offsetTop, want: at(c.scrollTop), bottom: b.offsetTop + b.offsetHeight, wantBottom: at(c.scrollTop + c.clientHeight) };
  });
  const boxMatches = async (/** @type {string} */ what) => {
    // the box follows in the next frame
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const g = await boxCheck();
    assert.ok(Math.abs(g.top - g.want) <= 2 && Math.abs(g.bottom - g.wantBottom) <= 2, `${what}: ${JSON.stringify(g)}`);
  };

  // far down the document, with the minimap scrolled along: a click a quarter down page 50's thumbnail
  let mark = await count(page);
  await page.evaluate(() => /** @type {any} */ (window).__send({ type: "goto", page: 48, reqId: 1 }));
  await posted(page, { type: "gotoDone", reqId: 1 }, mark);
  await page.waitForFunction(() => /** @type {HTMLElement} */ (document.getElementById("minimap")).scrollTop > 0);
  const t50 = page.locator("#minimap .thumb[data-page-number='50']");
  await t50.scrollIntoViewIfNeeded();
  const b50 = await t50.boundingBox();
  assert.ok(b50);
  await page.mouse.click(b50.x + b50.width / 2, b50.y + b50.height / 4);
  const mid = await middle();
  assert.ok(mid && mid.page === 50 && Math.abs(mid.frac - 0.25) < 0.03, JSON.stringify(mid));
  await boxMatches("after the click");

  // the find bar lowers both panels; the side panel narrows the pages (page-width refits)
  await page.keyboard.press("Control+f");
  await page.waitForSelector("#findbar:not([hidden])");
  await boxMatches("find bar open");
  await page.click("#panelToggle");
  await page.waitForFunction(() => document.body.classList.contains("panel-open"));
  await page.waitForTimeout(200);
  await boxMatches("side panel open");
  await page.click("#panelToggle");

  // closed: the pages take its width (page-width refits to the wider view)
  const width = () => page.evaluate(() => /** @type {HTMLElement} */ (document.querySelector(".page")).getBoundingClientRect().width);
  const before = await width();
  await page.click("#minimapToggle");
  await page.waitForFunction((w) => /** @type {HTMLElement} */ (document.querySelector(".page")).getBoundingClientRect().width > w + 60, before);

  assert.deepEqual(errors, []);
  await page.close();
});

test("minimap: the wheel scrolls the minimap, not the pages", async () => {
  const pdf = path.join(tmp, "minimap-wheel.pdf");
  fs.writeFileSync(pdf, samplePdf(60));
  const { page, errors } = await open(await serve(pdf));
  await openMinimap(page, 60);
  await page.waitForFunction(thumbInked, 1);
  const before = await page.evaluate(() => /** @type {HTMLElement} */ (document.getElementById("viewerContainer")).scrollTop);
  const m = await page.locator("#minimap").boundingBox();
  assert.ok(m);
  await page.mouse.move(m.x + m.width / 2, m.y + m.height / 2);
  await page.mouse.wheel(0, 1500);
  await page.waitForFunction(() => /** @type {HTMLElement} */ (document.getElementById("minimap")).scrollTop > 500);
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => /** @type {HTMLElement} */ (document.getElementById("viewerContainer")).scrollTop), before);
  assert.ok(await page.evaluate(() => /** @type {HTMLElement} */ (document.getElementById("minimap")).scrollTop > 500), "the pages' scroll position did not pull it back");

  assert.deepEqual(errors, []);
  await page.close();
});

test("minimap: closed through reloads, it matches the document shown when it opens again", async () => {
  const pdf = path.join(tmp, "minimap-closed-reloads.pdf");
  fs.writeFileSync(pdf, samplePdf(5));
  const { page, errors } = await open(await serve(pdf));
  await openMinimap(page, 5);
  await page.waitForFunction(thumbInked, 1);
  await page.click("#minimapToggle");

  // a rewrite with the same pages, then one with three, the second landscape
  let mark = await count(page);
  fs.writeFileSync(pdf, samplePdf(5, "v2"));
  await page.evaluate(() => /** @type {any} */ (window).__reload());
  await posted(page, { type: "loaded", reload: true }, mark);
  mark = await count(page);
  const boxes = [undefined, { size: /** @type {[number, number]} */ ([792, 612]) }];
  fs.writeFileSync(pdf, makePdf([1, 2, 3].map((p) => sampleLines(p, "v3")), { boxes }));
  await page.evaluate(() => /** @type {any} */ (window).__reload());
  await posted(page, { type: "loaded", reload: true, pages: 3 }, mark);
  await page.waitForTimeout(300);
  assert.equal(await page.locator("#minimap .thumb").count(), 5, "nothing done while closed");

  await openMinimap(page, 3);
  await page.waitForFunction(() => Math.abs(/** @type {HTMLElement} */ (document.querySelector("#minimap .thumb[data-page-number='2']")).clientHeight - (100 * 612) / 792) <= 1);
  for (const n of [1, 2, 3]) await page.waitForFunction(thumbInked, n);
  assert.equal(await page.locator("#minimap .thumb.current").getAttribute("data-page-number"), "1");

  assert.deepEqual(errors, []);
  await page.close();
});

test("minimap: a long document's minimap has a scrollbar beside whole thumbnails; a click on it scrolls the minimap, not the pages; a short one has none", async (ctx) => {
  // Playwright's headless Chromium hides all scrollbars; this one draws them, as VS Code does
  const scrollbars = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM || undefined, ignoreDefaultArgs: ["--hide-scrollbars"] });
  ctx.after(() => scrollbars.close());
  /** The minimap's scrollbar width and the thumbnails' boxes against its content box. Runs in the page. */
  const geom = () => {
    const m = /** @type {HTMLElement} */ (document.getElementById("minimap"));
    const r = m.getBoundingClientRect();
    const inner = r.left + m.clientLeft + m.clientWidth;
    const thumbs = [...m.querySelectorAll(".thumb")].map((t) => t.getBoundingClientRect());
    return {
      scrollbar: m.offsetWidth - m.clientWidth - parseFloat(getComputedStyle(m).borderLeftWidth) - parseFloat(getComputedStyle(m).borderRightWidth),
      fit: thumbs.every((t) => t.left >= r.left + m.clientLeft && t.right <= inner),
      width: thumbs.length ? thumbs[0].width : 0,
    };
  };

  const pdf = path.join(tmp, "minimap-scrollbar.pdf");
  fs.writeFileSync(pdf, samplePdf(60));
  const { page, errors } = await open(await serve(pdf), undefined, scrollbars);
  await openMinimap(page, 60);
  await page.waitForFunction(thumbInked, 1);
  const g = await page.evaluate(geom);
  assert.ok(g.scrollbar > 0, `a scrollbar: ${JSON.stringify(g)}`);
  assert.ok(g.fit, `every thumbnail whole beside it: ${JSON.stringify(g)}`);
  assert.ok(Math.abs(g.width - 102) <= 1, `thumbnails keep their width: ${JSON.stringify(g)}`);

  // a click low on the scrollbar's track pages the minimap down and leaves the pages alone
  const before = await page.evaluate(() => /** @type {HTMLElement} */ (document.getElementById("viewerContainer")).scrollTop);
  const m = await page.locator("#minimap").boundingBox();
  assert.ok(m);
  await page.mouse.click(m.x + m.width - 1 - g.scrollbar / 2, m.y + m.height - 40);
  await page.waitForFunction(() => /** @type {HTMLElement} */ (document.getElementById("minimap")).scrollTop > 0);
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => /** @type {HTMLElement} */ (document.getElementById("viewerContainer")).scrollTop), before, "the pages did not move");
  await page.close();

  // two pages fit the minimap: no scrollbar
  const shortPdf = path.join(tmp, "minimap-scrollbar-short.pdf");
  fs.writeFileSync(shortPdf, samplePdf(2));
  const short = await open(await serve(shortPdf), undefined, scrollbars);
  await openMinimap(short.page, 2);
  assert.equal((await short.page.evaluate(geom)).scrollbar, 0);
  await short.page.close();

  assert.deepEqual([...errors, ...short.errors], []);
});

test("minimap: a drag ends when the pointer capture is lost or a move comes without the button; hovering then does not scroll", async () => {
  const pdf = path.join(tmp, "minimap-drag-end.pdf");
  fs.writeFileSync(pdf, samplePdf(10));
  const { page, errors } = await open(await serve(pdf));
  await openMinimap(page, 10);
  const scrollTop = () => page.evaluate(() => /** @type {HTMLElement} */ (document.getElementById("viewerContainer")).scrollTop);
  /** A pointer event of the mouse (pointer 1) at the middle of thumbnail `n`, dispatched in the page. */
  const fire = (/** @type {string} */ type, /** @type {number} */ n, /** @type {number} */ buttons) => page.evaluate(([t, k, b]) => {
    const m = /** @type {HTMLElement} */ (document.getElementById("minimap"));
    const r = /** @type {HTMLElement} */ (m.querySelector(`.thumb[data-page-number='${k}']`)).getBoundingClientRect();
    m.dispatchEvent(new PointerEvent(/** @type {string} */ (t), {
      pointerId: 1, pointerType: "mouse", isPrimary: true, button: -1, buttons: /** @type {number} */ (b), bubbles: true,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
    }));
  }, /** @type {[string, number, number]} */ ([type, n, buttons]));

  for (const end of ["lostpointercapture", "move without the button"]) {
    // a drag that starts on page 5 scrolls there
    const t5 = await page.locator("#minimap .thumb[data-page-number='5']").boundingBox();
    assert.ok(t5);
    await page.mouse.move(t5.x + t5.width / 2, t5.y + t5.height / 2);
    await page.mouse.down();
    await page.waitForFunction(() => /** @type {HTMLElement} */ (document.getElementById("viewerContainer")).scrollTop > 0);
    // then no pointerup reaches the minimap: its capture is taken away (a later move,
    // even with the button down, is not the drag's), or the next move has no button
    // pressed (that move does nothing either)
    if (end === "lostpointercapture") await fire("lostpointercapture", 5, 0);
    else await fire("pointermove", 3, 0);
    const at = await scrollTop();
    const mark = await count(page);
    await fire("pointermove", 1, end === "lostpointercapture" ? 1 : 0);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await scrollTop(), at, `${end}: the pages did not scroll`);
    assert.equal(await page.evaluate((s) => /** @type {any} */ (window).__posted.slice(s).filter((/** @type {any} */ m) => m.type === "page" && m.page === 1).length, mark), 0, end);
    // release the real button over the pages, and go back to the top for the next round
    await page.mouse.move(400, 400);
    await page.mouse.up();
    await page.evaluate(() => {
      /** @type {HTMLElement} */ (document.getElementById("viewerContainer")).scrollTop = 0;
    });
    await page.waitForFunction(() => /** @type {HTMLElement} */ (document.getElementById("viewerContainer")).scrollTop === 0);
  }

  assert.deepEqual(errors, []);
  await page.close();
});

test("minimap: an own render waiting for idle time when a reload drops the document does not start on the new one before its pages are set up", async () => {
  const pdf = path.join(tmp, "minimap-swap.pdf");
  fs.writeFileSync(pdf, samplePdf(5));
  const { page, errors } = await open(await serve(pdf), manualIdle);
  /** @type {string[]} */
  const warnings = [];
  page.on("console", (m) => {
    if (m.type() === "warning") warnings.push(m.text());
  });
  await openMinimap(page, 5);
  await page.waitForFunction(thumbInked, 1);
  // past the quiet period the minimap asks for idle time for page 3, and waits
  await page.waitForFunction(() => /** @type {any} */ (window).__idlePending(), null, { timeout: 5000 });

  // Idle time comes right after the old document is dropped (setDocument(null) empties
  // #viewer, and a mutation observer runs before pdf.js sets up the new pages): a
  // render started then would ask the two-page document for page 3.
  await page.evaluate(() => {
    const viewer = /** @type {HTMLElement} */ (document.getElementById("viewer"));
    const mo = new MutationObserver(() => {
      if (viewer.querySelector(".page")) return;
      mo.disconnect();
      /** @type {any} */ (window).__idleInWindow = /** @type {any} */ (window).__idlePending();
      /** @type {any} */ (window).__idle();
    });
    mo.observe(viewer, { childList: true });
  });
  fs.writeFileSync(pdf, samplePdf(2, "v2"));
  const mark = await count(page);
  await page.evaluate(() => /** @type {any} */ (window).__reload());
  await posted(page, { type: "loaded", reload: true, pages: 2 }, mark);
  await page.waitForFunction(() => document.querySelectorAll("#minimap .thumb").length === 2);
  assert.equal(await page.evaluate(() => /** @type {any} */ (window).__idleInWindow), false, "the waiting render was dropped with the document");
  const end = Date.now() + 5000;
  while (!(await page.evaluate(thumbInked, 2))) {
    assert.ok(Date.now() < end, "page 2 rendered");
    await page.evaluate(() => /** @type {any} */ (window).__idle());
    await page.waitForTimeout(50);
  }
  assert.deepEqual(warnings.filter((w) => w.startsWith("minimap:")), []);
  assert.equal(await page.evaluate(() => /** @type {any} */ (window).__posted.filter((/** @type {any} */ m) => m.type === "error").length), 0);

  assert.deepEqual(errors, []);
  await page.close();
});

test("reload: no blank frame; the old pages stay on screen as a still cover until the new ones have drawn, then the cover goes", async () => {
  const pdf = path.join(tmp, "reload-cover.pdf");
  fs.writeFileSync(pdf, samplePdf(5));
  const { page, errors } = await open(await serve(pdf));
  await page.waitForSelector(".page[data-page-number='1'] canvas:not([hidden])");

  // sample every frame: the page at the middle of the view, drawn (a visible canvas) or
  // covered by the still picture; a frame with neither is a blank flash
  await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.__frames = [];
    w.__sampling = true;
    const step = () => {
      const c = /** @type {HTMLElement} */ (document.getElementById("viewerContainer")).getBoundingClientRect();
      const at = document.elementsFromPoint(c.left + c.width / 2, c.top + c.height / 2);
      const pageDiv = at.find((e) => e.classList.contains("page"));
      const drawn = !!pageDiv?.querySelector("canvas:not([hidden])");
      const covered = !!document.getElementById("reloadCover")?.querySelector("canvas");
      w.__frames.push({ drawn, covered });
      if (w.__sampling) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });

  fs.writeFileSync(pdf, samplePdf(5, "v2"));
  const mark = await count(page);
  await page.evaluate(() => /** @type {any} */ (window).__reload());
  await posted(page, { type: "loaded", reload: true }, mark);
  await page.waitForFunction(() => !document.getElementById("reloadCover"), undefined, { timeout: 5000 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const frames = /** @type {{drawn: boolean, covered: boolean}[]} */ (await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.__sampling = false;
    return w.__frames;
  }));
  const blank = frames.filter((f) => !f.drawn && !f.covered).length;
  assert.equal(blank, 0, `${blank} blank frame(s) of ${frames.length}`);
  assert.ok(frames.some((f) => f.covered), "the cover was shown");
  assert.ok(frames.at(-1)?.drawn, "the new page is drawn at the end");

  // a wheel takes the cover away at once (sent in the frame the cover appears, before the
  // pages under it could finish)
  const wheeled = await page.evaluate(() => new Promise((resolve) => {
    new MutationObserver((_, obs) => {
      if (!document.getElementById("reloadCover")) return;
      obs.disconnect();
      document.getElementById("viewerContainer")?.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 40 }));
      resolve(!document.getElementById("reloadCover"));
    }).observe(document.body, { childList: true });
    /** @type {any} */ (window).__reload();
  }));
  assert.equal(wheeled, true, "the wheel removed the cover");

  assert.deepEqual(errors, []);
  await page.close();
});
