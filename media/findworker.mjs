// @ts-check
/**
 * The find bar's regex search, off the main thread (viewer.js). JavaScript's RegExp
 * backtracks, so a pattern like `(a+)+b` can run for minutes on a page of text; run in the
 * page it would freeze the viewer. Here each page's text goes to a Web Worker, and a worker
 * that answers no page for `timeoutMs` is terminated: the search ends as timed out and the
 * next one gets a new worker.
 *
 * pdf.js's matcher is synchronous, so a search takes two passes. In the first, pdf.js asks
 * `matches(page, text)` for every page; each is posted to the worker and answered `null`
 * (no matches yet). When every page has its answer, `onSettled("done")` asks viewer.js to
 * run the search again, and the second pass gets the cached answers.
 */

import { compileRegex, regexMatches } from "./findregex.mjs";

/** The worker's own code: compile once per search id, answer each page. */
function workerMain() {
  let id = -1;
  /** @type {RegExp | null} */
  let re = null;
  self.onmessage = ({ data }) => {
    if (data.id !== id) {
      id = data.id;
      // @ts-ignore defined in the worker's source next to this function
      re = compileRegex(data.source, data.caseSensitive).re;
    }
    // @ts-ignore likewise
    postMessage({ id: data.id, page: data.page, matches: re ? regexMatches(re, data.text) : [] });
  };
}

/** The worker's source: the two functions of findregex.mjs and the loop above. */
const WORKER_SOURCE = `${compileRegex}\n${regexMatches}\n(${workerMain})();\n`;

/** @typedef {{index: number, length: number}[]} Matches */
/** @typedef {"done" | "timeout"} Settled */

export class RegexSearch {
  /** @param {{timeoutMs?: number}} [opts] */
  constructor({ timeoutMs = 1000 } = {}) {
    this.timeoutMs = timeoutMs;
    /** @type {Worker | null} */
    this.worker = null;
    /** @type {string | null} */
    this.url = null;
    this.id = 0;
    this.source = "";
    this.caseSensitive = false;
    this.pages = 0;
    /** @type {Map<number, Matches>} */
    this.results = new Map();
    /** Pages of this search sent to the worker. @type {Set<number>} */
    this.posted = new Set();
    /** Pages posted and not answered yet. */
    this.outstanding = 0;
    /** @type {"idle" | "running" | "done" | "timeout"} */
    this.state = "idle";
    /** @type {((s: Settled) => void) | null} */
    this.onSettled = null;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    this.timer = undefined;
  }

  /** A search is under way: its matches are not known yet. */
  get pending() {
    return this.state === "running";
  }

  get timedOut() {
    return this.state === "timeout";
  }

  /**
   * Start a search for `source` over `pages` pages; earlier answers are dropped, and a
   * worker still busy with an earlier search is replaced rather than waited for.
   * @param {string} source @param {boolean} caseSensitive @param {number} pages
   * @param {(s: Settled) => void} onSettled
   */
  start(source, caseSensitive, pages, onSettled) {
    if (this.outstanding) this.kill();
    clearTimeout(this.timer);
    this.id++;
    this.source = source;
    this.caseSensitive = caseSensitive;
    this.pages = pages;
    this.results = new Map();
    this.posted = new Set();
    this.state = "running";
    this.onSettled = onSettled;
    if (!pages) this.settle("done");
  }

  /** Forget the search (the find bar closed, regex mode off). */
  cancel() {
    if (this.outstanding) this.kill();
    clearTimeout(this.timer);
    this.id++;
    this.results = new Map();
    this.posted = new Set();
    this.state = "idle";
    this.onSettled = null;
  }

  /**
   * Page `page`'s matches if known; else the page is sent to the worker (once) and null
   * returned. A timed-out search has no matches anywhere.
   * @param {number} page 0-based @param {string} text
   * @returns {Matches | null}
   */
  matches(page, text) {
    if (this.state === "timeout" || this.state === "idle") return [];
    const known = this.results.get(page);
    if (known) return known;
    if (this.state !== "running") return [];
    if (!this.posted.has(page)) this.post(page, text);
    return null;
  }

  /** @param {number} page @param {string} text */
  post(page, text) {
    if (!this.worker) {
      this.url ??= URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "text/javascript" }));
      const w = new Worker(this.url);
      w.onmessage = (e) => this.answer(e.data);
      this.worker = w;
    }
    this.posted.add(page);
    this.outstanding++;
    this.worker.postMessage({ id: this.id, source: this.source, caseSensitive: this.caseSensitive, page, text });
    if (this.outstanding === 1) this.arm();
  }

  /** @param {{id: number, page: number, matches: Matches}} msg */
  answer({ id, page, matches }) {
    this.outstanding = Math.max(0, this.outstanding - 1);
    if (id !== this.id || this.state !== "running") return;
    this.results.set(page, matches);
    if (this.results.size >= this.pages) this.settle("done");
    else if (this.outstanding) this.arm();
    else clearTimeout(this.timer);
  }

  /** The watchdog: no answer within timeoutMs ends the search. */
  arm() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.kill();
      this.results = new Map();
      this.settle("timeout");
    }, this.timeoutMs);
  }

  /** @param {Settled} s */
  settle(s) {
    clearTimeout(this.timer);
    this.state = s;
    const cb = this.onSettled;
    this.onSettled = null;
    cb?.(s);
  }

  kill() {
    this.worker?.terminate();
    this.worker = null;
    this.outstanding = 0;
  }
}
