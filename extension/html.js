// @ts-check
/**
 * The webview's HTML, as a pure function so the development harness
 * (scripts/serve-webview.js) serves exactly what VS Code shows.
 */
"use strict";

const crypto = require("node:crypto");

/** Files under the extension root that the webview loads. */
const ASSETS = {
  pdfjs: "node_modules/pdfjs-dist/legacy/build/pdf.mjs",
  worker: "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs",
  pdfViewer: "node_modules/pdfjs-dist/legacy/web/pdf_viewer.mjs",
  pdfViewerCss: "node_modules/pdfjs-dist/legacy/web/pdf_viewer.css",
  cMapUrl: "node_modules/pdfjs-dist/cmaps/",
  standardFontDataUrl: "node_modules/pdfjs-dist/standard_fonts/",
  wasmUrl: "node_modules/pdfjs-dist/wasm/",
  iccUrl: "node_modules/pdfjs-dist/iccs/",
  imageResourcesPath: "node_modules/pdfjs-dist/legacy/web/images/",
  viewerJs: "media/viewer.js",
  viewerCss: "media/viewer.css",
  // the font (codicon.ttf) is found next to it, by a URL relative to the stylesheet
  codiconCss: "node_modules/@vscode/codicons/dist/codicon.css",
};

function nonce() {
  return crypto.randomBytes(18).toString("base64url");
}

/** @param {string} s */
function escapeAttr(s) {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * @param {{cspSource: string, nonce: string, uri: (rel: string) => string,
 *          extraHead?: string}} opts `uri` maps an ASSETS path to a webview URL
 */
function renderHtml({ cspSource, nonce: n, uri, extraHead = "" }) {
  /** @type {Record<string, string>} */
  const urls = {};
  for (const [k, rel] of Object.entries(ASSETS)) urls[k] = uri(rel);
  const csp = [
    "default-src 'none'",
    `img-src ${cspSource} data: blob:`,
    `style-src ${cspSource} 'nonce-${n}'`,
    `font-src ${cspSource} data: blob:`,
    `script-src 'nonce-${n}' ${cspSource}`,
    `worker-src ${cspSource} blob:`,
    `connect-src ${cspSource}`,
  ].join("; ");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${urls.pdfViewerCss}">
<link rel="stylesheet" href="${urls.codiconCss}">
<link rel="stylesheet" href="${urls.viewerCss}">
${extraHead}</head>
<body class="minimap-open" data-config="${escapeAttr(JSON.stringify(urls))}">
<div id="toolbar" role="toolbar">
  <span class="group">
    <input id="pageNumber" type="text" inputmode="numeric" value="" size="4" aria-label="Page" title="Page">
    <span id="numPages">/ 0</span>
  </span>
  <span class="group">
    <button id="zoomOut" title="Zoom out" aria-label="Zoom out"><span class="codicon codicon-zoom-out" aria-hidden="true"></span></button>
    <button id="zoomIn" title="Zoom in" aria-label="Zoom in"><span class="codicon codicon-zoom-in" aria-hidden="true"></span></button>
    <button id="fitWidth" title="Fit width" aria-label="Fit width"><span class="codicon codicon-arrow-both" aria-hidden="true"></span></button>
    <span id="zoomValue"></span>
  </span>
  <span class="group" id="markTools" role="group" aria-label="Mark tools">
    <button class="tool" data-tool="highlight" aria-pressed="false" title="Highlight tool" aria-label="Highlight tool" disabled><span class="glyph g-highlight">ab</span></button>
    <button class="tool" data-tool="underline" aria-pressed="false" title="Underline tool" aria-label="Underline tool" disabled><span class="glyph g-underline">ab</span></button>
    <button class="tool" data-tool="squiggly" aria-pressed="false" title="Squiggly tool" aria-label="Squiggly tool" disabled><span class="glyph g-squiggly">ab</span></button>
    <button class="tool" data-tool="strikeout" aria-pressed="false" title="Strikeout tool" aria-label="Strikeout tool" disabled><span class="glyph g-strikeout">ab</span></button>
    <button class="tool" data-tool="note" aria-pressed="false" title="Margin note tool" aria-label="Margin note tool" disabled><span class="codicon codicon-comment" aria-hidden="true"></span></button>
    <button id="colorButton" title="Colour" aria-label="Colour" aria-haspopup="true" aria-expanded="false" disabled><span class="swatch" id="colorSwatch"></span></button>
    <button id="undo" title="Undo" aria-label="Undo" disabled><span class="codicon codicon-discard" aria-hidden="true"></span></button>
  </span>
  <span class="spacer"></span>
  <button id="panelToggle" aria-pressed="false" title="Show the annotations" aria-label="Annotations"><span class="codicon codicon-list-flat" aria-hidden="true"></span></button>
  <button id="minimapToggle" aria-pressed="true" title="Show the minimap" aria-label="Minimap"><svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1" fill="none" stroke="currentColor"/><path d="M10 3v10" stroke="currentColor"/><rect x="10.5" y="5" width="3.5" height="4" fill="currentColor" opacity="0.35"/><path d="M11 4.5h2.5M11 6h2M11 7.5h2.5M11 9h1.5M11 10.5h2.5M11 12h2" stroke="currentColor" stroke-width="0.8"/></svg></button>
</div>
<div id="colorMenu" class="vpdf-ui menu" role="menu" aria-label="Colour" hidden></div>
<div id="findbar" hidden>
  <input id="findInput" type="text" placeholder="Find in document" aria-label="Find in document">
  <button id="findCase" role="checkbox" aria-checked="false" title="Match case (Alt+C)" aria-label="Match case"><span class="codicon codicon-case-sensitive" aria-hidden="true"></span></button>
  <button id="findRegex" role="checkbox" aria-checked="false" title="Use regular expression (Alt+R)" aria-label="Use regular expression"><span class="codicon codicon-regex" aria-hidden="true"></span></button>
  <button id="findPrev" title="Previous match (Shift+Enter)" aria-label="Previous match"><span class="codicon codicon-arrow-up" aria-hidden="true"></span></button>
  <button id="findNext" title="Next match (Enter)" aria-label="Next match"><span class="codicon codicon-arrow-down" aria-hidden="true"></span></button>
  <span id="findResult"></span>
  <button id="findClose" title="Close (Escape)" aria-label="Close"><span class="codicon codicon-close" aria-hidden="true"></span></button>
</div>
<div id="viewerContainer" tabindex="0"><div id="viewer" class="pdfViewer"></div></div>
<aside id="minimap" class="vpdf-ui" aria-label="Minimap"></aside>
<aside id="annotPanel" class="vpdf-ui" aria-label="Annotations" hidden></aside>
<div id="message" hidden></div>
<div id="status" role="status" aria-live="polite" hidden></div>
<script type="module" nonce="${n}" src="${urls.viewerJs}"></script>
</body>
</html>
`;
}

module.exports = { ASSETS, renderHtml, nonce };
