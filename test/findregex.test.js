// @ts-check
/** media/findregex.mjs: the find bar's regex mode. */
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../media/findregex.mjs");

test("compileRegex: global, case-insensitive unless asked; u flag when the pattern allows it", async () => {
  const { compileRegex } = await load();
  const ci = compileRegex("alpha\\d", false);
  assert.ok(ci.re);
  assert.equal(ci.re.flags, "giu");
  const cs = compileRegex("Alpha", true);
  assert.equal(cs.re?.flags, "gu");
  // \p{L} needs u
  assert.ok(compileRegex("\\p{L}+", false).re?.test("Büchi"));
  // `\-` is rejected under u but fine without it
  const dash = compileRegex("a\\-b", false);
  assert.equal(dash.re?.flags, "gi");
  assert.ok(dash.re?.test("a-b"));
});

test("compileRegex: an invalid pattern gives the error, no RegExp", async () => {
  const { compileRegex } = await load();
  for (const bad of ["foo(", "[a-", "*x", "a{2,1}"]) {
    const r = compileRegex(bad, false);
    assert.equal(r.re, null, bad);
    assert.ok(r.error, bad);
  }
});

test("regexMatches: index and length of each match; case follows the flags", async () => {
  const { compileRegex, regexMatches } = await load();
  const text = "alpha1 Alpha2 beta alpha33";
  const ci = /** @type {RegExp} */ (compileRegex("alpha\\d+", false).re);
  assert.deepEqual(regexMatches(ci, text), [{ index: 0, length: 6 }, { index: 7, length: 6 }, { index: 19, length: 7 }]);
  const cs = /** @type {RegExp} */ (compileRegex("alpha\\d+", true).re);
  assert.deepEqual(regexMatches(cs, text), [{ index: 0, length: 6 }, { index: 19, length: 7 }]);
  // reusable: lastIndex is reset on every call (one RegExp serves every page)
  assert.deepEqual(regexMatches(cs, text), regexMatches(cs, text));
});

test("regexMatches: empty matches are skipped and the search ends; the limit holds", async () => {
  const { compileRegex, regexMatches } = await load();
  const star = /** @type {RegExp} */ (compileRegex("a*", false).re);
  assert.deepEqual(regexMatches(star, "baab"), [{ index: 1, length: 2 }]);
  const caret = /** @type {RegExp} */ (compileRegex("^", false).re);
  assert.deepEqual(regexMatches(caret, "abc"), []);
  const dot = /** @type {RegExp} */ (compileRegex(".", false).re);
  assert.equal(regexMatches(dot, "x".repeat(50), 10).length, 10);
});
