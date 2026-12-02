// @ts-check
/**
 * Regular-expression search for the find bar (viewer.js), shared with the unit tests (no
 * DOM). pdf.js's PDFFindController escapes the query into a regexp of its own; in regex
 * mode viewer.js overrides its public `match(query, pageContent, pageIndex)` with
 * `regexMatches`, run over pdf.js's normalised page text (ligatures split, hyphenated line
 * ends joined), so highlighting, the match count and next/previous stay pdf.js's.
 */

/**
 * The query as a global RegExp, or the reason it is not one. Compiled with the `u` flag
 * when the pattern allows it (so `\p{L}` and astral characters work), else without (so
 * escapes like `\-` that `u` rejects still do).
 * @param {string} source @param {boolean} caseSensitive
 * @returns {{re: RegExp, error: null} | {re: null, error: string}}
 */
export function compileRegex(source, caseSensitive) {
  const flags = caseSensitive ? "g" : "gi";
  try {
    return { re: new RegExp(source, `${flags}u`), error: null };
  } catch {
    try {
      return { re: new RegExp(source, flags), error: null };
    } catch (e) {
      return { re: null, error: e instanceof Error ? e.message : String(e) };
    }
  }
}

/**
 * Every non-empty match of global `re` in `text`, as pdf.js's matcher returns them. Empty
 * matches (`a*`, `^`) are skipped, and the search moves past them so it always ends.
 * At most `limit` matches, so a pattern like `.` cannot flood a page with highlights.
 * @param {RegExp} re @param {string} text @param {number} [limit]
 * @returns {{index: number, length: number}[]}
 */
export function regexMatches(re, text, limit = 10000) {
  /** @type {{index: number, length: number}[]} */
  const out = [];
  re.lastIndex = 0;
  let m;
  while (out.length < limit && (m = re.exec(text)) !== null) {
    if (m[0].length) out.push({ index: m.index, length: m[0].length });
    else re.lastIndex = m.index + 1;
  }
  return out;
}
