// @ts-check
/**
 * media/findworker.mjs: the regex search's two passes, its cache and its watchdog. The
 * Web Worker is a fake (Node has none): it runs the real worker source with `eval`, so
 * the code shipped to the worker is what is tested, and it can be told to stall.
 */
"use strict";

const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../media/findworker.mjs");

/** @type {FakeWorker[]} */
let workers = [];
/** Make the next answers wait forever (a pattern that never finishes). */
let stall = false;

class FakeWorker {
  /** @param {string} url */
  constructor(url) {
    this.terminated = false;
    /** @type {((e: {data: any}) => void) | null} */
    this.onmessage = null;
    /** @type {any[]} */
    this.received = [];
    const src = FakeWorker.sources.get(url);
    // run the worker's source with its own `self` and `postMessage`
    const scope = { onmessage: /** @type {any} */ (null) };
    const post = (/** @type {any} */ data) => setTimeout(() => !this.terminated && this.onmessage?.({ data }), 1);
    new Function("self", "postMessage", src)(scope, post);
    this.scope = scope;
    workers.push(this);
  }
  /** @param {any} data */
  postMessage(data) {
    this.received.push(data);
    if (stall) return;
    setTimeout(() => !this.terminated && this.scope.onmessage({ data }), 1);
  }
  terminate() {
    this.terminated = true;
  }
}
/** @type {Map<string, string>} */
FakeWorker.sources = new Map();

beforeEach(() => {
  workers = [];
  stall = false;
  /** @type {any} */ (globalThis).Worker = FakeWorker;
  let n = 0;
  /** @type {any} */ (URL).createObjectURL = (/** @type {Blob} */ blob) => {
    const url = `blob:fake/${n++}`;
    // the Blob's text is async; the fake reads it from a side table filled synchronously
    FakeWorker.sources.set(url, /** @type {any} */ (blob).__text);
    return url;
  };
  const RealBlob = Blob;
  /** @type {any} */ (globalThis).Blob = class extends RealBlob {
    /** @param {any[]} parts @param {any} [opts] */
    constructor(parts, opts) {
      super(parts, opts);
      /** @type {any} */ (this).__text = parts.join("");
    }
  };
});

/** @param {number} ms */
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("two passes: the first sends every page and finds nothing; settled 'done', the second gets the cached matches", async () => {
  const { RegexSearch } = await load();
  const rs = new RegexSearch();
  const pages = ["alpha1 beta", "nothing", "Alpha2 alpha3"];
  /** @type {string[]} */
  const settled = [];
  rs.start("alpha\\d", false, pages.length, (s) => settled.push(s));
  assert.ok(rs.pending);
  // first pass
  pages.forEach((t, i) => assert.equal(rs.matches(i, t), null));
  // asking again before the answer does not post twice
  assert.equal(rs.matches(0, pages[0]), null);
  assert.equal(workers.length, 1);
  assert.equal(workers[0].received.length, 3);
  await wait(30);
  assert.deepEqual(settled, ["done"]);
  assert.ok(!rs.pending);
  // second pass: from the cache, no new posts
  assert.deepEqual(rs.matches(0, pages[0]), [{ index: 0, length: 6 }]);
  assert.deepEqual(rs.matches(1, pages[1]), []);
  assert.deepEqual(rs.matches(2, pages[2]), [{ index: 0, length: 6 }, { index: 7, length: 6 }]);
  assert.equal(workers[0].received.length, 3);
});

test("case sensitivity and the u-less fallback are the worker's too", async () => {
  const { RegexSearch } = await load();
  const rs = new RegexSearch();
  rs.start("Alpha\\-\\d", true, 1, () => {});
  rs.matches(0, "alpha-1 Alpha-2");
  await wait(20);
  assert.deepEqual(rs.matches(0, "alpha-1 Alpha-2"), [{ index: 8, length: 7 }]);
});

test("watchdog: a worker that does not answer within the timeout is terminated; the search settles 'timeout' with no matches; the next search gets a new worker", async () => {
  const { RegexSearch } = await load();
  const rs = new RegexSearch({ timeoutMs: 50 });
  /** @type {string[]} */
  const settled = [];
  stall = true;
  rs.start("(a+)+b", false, 2, (s) => settled.push(s));
  assert.equal(rs.matches(0, "aaaa"), null);
  await wait(20);
  assert.deepEqual(settled, [], "not yet");
  await wait(60);
  assert.deepEqual(settled, ["timeout"]);
  assert.ok(rs.timedOut);
  assert.ok(workers[0].terminated);
  // pages pdf.js asks about after the timeout: nothing, nothing posted
  assert.deepEqual(rs.matches(1, "aaaa"), []);
  assert.equal(workers.length, 1);
  stall = false;
  rs.start("a", false, 1, (s) => settled.push(s));
  assert.equal(rs.matches(0, "aa"), null);
  assert.equal(workers.length, 2, "a new worker");
  await wait(20);
  assert.deepEqual(settled, ["timeout", "done"]);
  assert.deepEqual(rs.matches(0, "aa"), [{ index: 0, length: 1 }, { index: 1, length: 1 }]);
});

test("a worker that keeps answering is not timed out, however long the whole search takes", async () => {
  const { RegexSearch } = await load();
  const rs = new RegexSearch({ timeoutMs: 40 });
  /** @type {string[]} */
  const settled = [];
  rs.start("x", false, 4, (s) => settled.push(s));
  // pages arrive 25 ms apart (pdf.js extracting text): 100 ms in all, more than the timeout
  for (let i = 0; i < 4; i++) {
    rs.matches(i, "x");
    await wait(25);
  }
  await wait(20);
  assert.deepEqual(settled, ["done"]);
  assert.ok(!workers[0].terminated);
});

test("a new search while the worker is busy replaces the worker rather than queueing behind it; late answers of the old one are ignored", async () => {
  const { RegexSearch } = await load();
  const rs = new RegexSearch();
  /** @type {string[]} */
  const first = [];
  /** @type {string[]} */
  const second = [];
  stall = true;
  rs.start("(a+)+b", false, 1, (s) => first.push(s));
  rs.matches(0, "aaaa");
  stall = false;
  rs.start("a", false, 1, (s) => second.push(s));
  assert.ok(workers[0].terminated, "the busy worker is gone");
  rs.matches(0, "a");
  await wait(20);
  assert.deepEqual(first, [], "the replaced search never settles");
  assert.deepEqual(second, ["done"]);
  assert.equal(workers.length, 2);
});

test("an idle worker is reused across searches; cancel forgets the search; no pages settles at once", async () => {
  const { RegexSearch } = await load();
  const rs = new RegexSearch();
  rs.start("a", false, 1, () => {});
  rs.matches(0, "a");
  await wait(20);
  rs.start("b", false, 1, () => {});
  rs.matches(0, "b");
  await wait(20);
  assert.equal(workers.length, 1);
  assert.deepEqual(rs.matches(0, "b"), [{ index: 0, length: 1 }]);
  rs.cancel();
  assert.ok(!rs.pending);
  assert.deepEqual(rs.matches(0, "b"), []);
  /** @type {string[]} */
  const s = [];
  rs.start("a", false, 0, (x) => s.push(x));
  assert.deepEqual(s, ["done"]);
});
