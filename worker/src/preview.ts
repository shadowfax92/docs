import MarkdownIt from "markdown-it";
import { docxText, DOCX_SOURCE_LIMIT, DocumentTextFailure } from "./document-text";
import type { DocumentSummary } from "./contracts";
import type { FolderFile } from "./page-folders";
import type { ResolvedDocument } from "./documents";
import { enhanceHtml } from "./vim";

const TEXT_BYTES = 256 * 1024;
const MAX_LINES = 2000;
const MAX_ROWS = 200;
const MAX_COLUMNS = 64;
const markdown: { render(source: string): string } = new MarkdownIt({ html: false, linkify: false });

type Format = "html" | "markdown" | "text" | "json" | "csv" | "tsv" | "pdf" | "image" | "audio" | "video" | "docx" | "unsupported";

class PreviewFailure extends Error {}

/** Public rendering owns original-byte delivery and bounded format previews behind one interface.
 * Documents validates identity/version. Each opened stream is transferred, consumed, or canceled;
 * storage failures propagate, while unsupported/invalid content keeps a useful download fallback.
 */
export async function renderDocument(
  doc: ResolvedDocument,
  variant: "page" | "raw" | "download",
  request: Request,
): Promise<Response> {
  // Folder HTML may depend on its original script and style bytes. Never inject Vim.
  if (doc.folderFile || variant !== "page") return originalResponse(doc, variant, request);
  const format = formatOf(doc.summary.filename, doc.summary.mime);
  const primary = doc.objects[0];
  const identity = { id: doc.summary.id, title: doc.summary.title, publicUrl: doc.summary.publicUrl };
  const headers = publicHeaders();
  headers.set("Content-Type", format === "html" ? originalMime(doc.summary.filename, doc.summary.mime) : "text/html; charset=utf-8");

  if (format === "html") {
    const obj = await doc.openBody();
    if (!obj) return missingResponse();
    if (request.method === "HEAD") { await obj.body.cancel(); return new Response(null, { headers }); }
    // Authored HTML keeps its scripts/forms/styles and gets only the dedicated vim enhancement.
    // In particular, neither viewer chrome nor a generated-page CSP is applied to authored pages.
    return enhanceHtml(new Response(obj.body, { headers }), identity);
  }

  const textual = ["text", "markdown", "json", "csv", "tsv", "docx"].includes(format);
  const limit = format === "docx" ? DOCX_SOURCE_LIMIT : TEXT_BYTES;
  const tooLarge = textual && format !== "text" && primary.sizeBytes > limit;
  // R2 rejects ranges of zero-byte objects. A normal version-checked open is already bounded
  // for an empty representation and still proves existence before conditional/bodyless replies.
  const obj = await doc.openBody(primary.sizeBytes === 0 ? undefined : { maxBytes: textual && !tooLarge ? limit : 1 });
  if (!obj) return missingResponse();
  let body: string;
  if (request.method === "HEAD") {
    await obj.body.cancel();
    return new Response(null, { headers });
  }
  if (!textual || tooLarge) {
    await obj.body.cancel();
    body = tooLarge ? fallback(doc.summary, `Preview limit is ${formatBytes(limit)}. Download the original for the full file.`)
      : nativeBody(doc.summary, format);
  } else {
    // A byte prefix is intentional only for plain text. Markdown/data must be complete to avoid
    // presenting a silently altered parse. Enforce bounds again even if a storage adapter misbehaves.
    try {
      const prefix = format === "text" && primary.sizeBytes > TEXT_BYTES;
      const bytes = await readBounded(obj.body, limit, request.signal);
      const text = format === "docx" ? docxText(bytes) : decodeText(bytes, prefix);
      if (format === "docx") {
        const encoded = new TextEncoder().encode(text), truncated = encoded.length > TEXT_BYTES;
        body = `<p class="notice">Main document text only. Word layout, images, headers and embedded objects are not reproduced.</p>${text ? linesBody(decodeText(encoded.subarray(0, TEXT_BYTES), truncated), truncated) : '<p class="notice">No readable main-document text was found.</p>'}`;
      }
      else if (format === "markdown") body = `<article class="prose">${markdown.render(text)}</article>`;
      else if (format === "csv" || format === "tsv") body = tableBody(text, format === "csv" ? "," : "\t");
      else if (format === "json") body = linesBody(prettyJson(text), false);
      else body = linesBody(text, prefix);
    } catch (error) {
      if (request.signal.aborted || !(error instanceof PreviewFailure || error instanceof DocumentTextFailure)) throw error;
      body = fallback(doc.summary, error.message);
    }
  }
  // These static scripts/styles are self-hosted inside the page; document strings only enter
  // escaped HTML or markdown-it's HTML-disabled renderer, never a JavaScript string literal.
  headers.set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' https: http: data:; media-src 'self'; frame-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'");
  // No source-derived page ETag: runtime/renderer changes can change HTML without an object update.
  // Only this generated page is flagged as a viewer: its toolbar toggle owns light/dark, so the
  // hosted Vim layer defers to it. Authored HTML above keeps its own theme and the runtime's.
  return enhanceHtml(new Response(viewerPage(doc.summary, format, body), { headers }), identity, { generatedViewer: true });
}

/** Bounded parsing takes ownership of a stream; cancellation (including request abort) releases
 * the R2 connection on every early exit. The raw/download path never buffers through this helper.
 */
async function readBounded(body: ReadableStream<Uint8Array>, limit: number, signal: AbortSignal): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0, complete = false;
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) throw new Error("Request aborted");
    while (true) {
      const { value, done } = await reader.read();
      if (signal.aborted) throw new Error("Request aborted");
      if (done) { complete = true; break; }
      size += value.byteLength;
      if (size > limit) throw new PreviewFailure("The file exceeds the preview byte limit. Download the original.");
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes;
  } finally {
    signal.removeEventListener("abort", abort);
    if (!complete) await reader.cancel();
    reader.releaseLock();
  }
}

function decodeText(bytes: Uint8Array, prefix = false): string {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes, { stream: prefix }); }
  catch { throw new PreviewFailure("This file is not valid UTF-8 text. Download the original."); }
  if (/[\x00-\x08\x0b\x0e-\x1f]/.test(text)) throw new PreviewFailure("This file contains binary data. Download the original.");
  return text;
}

// Extensions take precedence over upload-supplied MIME. Unknown active types are never reflected
// as HTML, SVG or XML. A finite native allowlist still supports legacy extensionless media objects.
const MIME: Record<string, string> = {
  html: "text/html", htm: "text/html", md: "text/markdown; charset=utf-8", markdown: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8", log: "text/plain; charset=utf-8", csv: "text/csv; charset=utf-8", tsv: "text/tab-separated-values; charset=utf-8",
  json: "application/json", pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", svg: "image/svg+xml", ico: "image/x-icon", bmp: "image/bmp",
  mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", flac: "audio/flac", oga: "audio/ogg", ogg: "audio/ogg", opus: "audio/ogg",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", ogv: "video/ogg", mov: "video/quicktime",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", zip: "application/zip",
};
const TEXT_EXTENSIONS = new Set("txt text log out err xml yaml yml toml ini cfg conf env css js mjs cjs ts tsx jsx py rb go rs c h cpp hpp java sh bash zsh fish sql graphql gql diff patch dockerfile makefile r lua vue svelte swift kt kts cs php pl ex exs erl tex rst org adoc properties gitignore gitconfig editorconfig".split(" "));
function fileExt(filename: string): string { return filename.split(".").pop()?.toLowerCase() || ""; }
function originalMime(filename: string, supplied = ""): string {
  const ext = fileExt(filename);
  if (ext === "html" || ext === "htm") return htmlMime(supplied);
  if (Object.hasOwn(MIME, ext)) return MIME[ext];
  if (TEXT_EXTENSIONS.has(ext)) return "text/plain; charset=utf-8";
  const media = Object.values(MIME).find((mime) => /^(image|audio|video)\//.test(mime) && mime === supplied);
  return media || "application/octet-stream";
}

/** Keep authored decoding without allowing arbitrary upload MIME or header syntax through. */
function htmlMime(supplied: string): string {
  if (!/^\s*text\/html(?:\s*;|\s*$)/i.test(supplied)) return "text/html";
  const charset = /;\s*charset\s*=\s*(?:"([a-z0-9._:-]{1,40})"|([a-z0-9._:-]{1,40}))\s*(?:;|$)/i.exec(supplied);
  return charset ? `text/html; charset=${charset[1] || charset[2]}` : "text/html";
}
function formatOf(filename: string, supplied: string): Format {
  const ext = fileExt(filename);
  if (ext === "html" || ext === "htm") return "html";
  if (ext === "md" || ext === "markdown") return "markdown";
  if (["json", "csv", "tsv", "pdf", "docx"].includes(ext)) return ext as Format;
  const mime = originalMime(filename, supplied);
  for (const kind of ["image", "audio", "video"] as const) if (mime.startsWith(`${kind}/`)) return kind;
  if (TEXT_EXTENSIONS.has(ext) || supplied.split(";")[0].trim().toLowerCase() === "text/plain") return "text";
  return "unsupported";
}
function publicHeaders(): Headers {
  return new Headers({ "Cache-Control": "public, max-age=0, must-revalidate", "X-Content-Type-Options": "nosniff" });
}

function missingResponse(): Response {
  return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

/** Original bytes never pass through enhanceHtml or a text decoder. Even a conditional hit
 * opens the version-checked body before returning 304, so a delete between resolve/open is 404.
 */
async function originalResponse(doc: ResolvedDocument, variant: "page" | "raw" | "download", request: Request): Promise<Response> {
  const primary = doc.objects[0];
  const mime = doc.folderFile ? doc.summary.mime : originalMime(doc.summary.filename, doc.summary.mime);
  const headers = publicHeaders();
  headers.set("Content-Disposition", contentDisposition(variant === "download" ? "attachment" : "inline", doc.summary.filename));
  if (mime === "image/svg+xml") headers.set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'");
  return streamOriginal({ ...primary, mime, async open(range) {
    return (await doc.openBody(range ? { range } : undefined))?.body ?? null;
  } }, request, headers, !!doc.folderFile);
}

export function renderFolderFile(file: FolderFile, request: Request): Promise<Response> {
  return streamOriginal(file, request, publicHeaders(), true);
}

async function streamOriginal(primary: FolderFile, request: Request, headers: Headers, folder: boolean): Promise<Response> {
  const etag = `"${primary.etag}"`;
  if (folder) headers.set("Cache-Control", "public, max-age=0, must-revalidate, no-transform");
  headers.set("Content-Type", primary.mime);
  headers.set("ETag", etag);
  headers.set("Last-Modified", new Date(primary.uploadedAt).toUTCString());
  headers.set("Accept-Ranges", "bytes");
  const conditional = request.headers.get("If-None-Match");
  const unchanged = conditional !== null && conditional.split(",").some((tag) => tag.trim() === "*" || tag.trim().replace(/^W\//, "") === etag);
  const ifRange = request.headers.get("If-Range");
  // Date If-Range is conservatively ignored: R2 upload times have finer precision than HTTP dates.
  // A weak tag cannot validate a byte range. Mismatch returns the complete representation.
  const range = !ifRange || ifRange === etag ? parseRange(request.headers.get("Range"), primary.sizeBytes) : null;
  const noBody = unchanged || range === "unsatisfiable" || request.method === "HEAD";
  const body = await primary.open(primary.sizeBytes === 0 ? undefined : noBody ? { offset: 0, length: 1 } : range || undefined);
  if (!body) return missingResponse();
  if (noBody) await body.cancel();
  if (unchanged) return new Response(null, { status: 304, headers });
  if (range === "unsatisfiable") {
    headers.set("Content-Range", `bytes */${primary.sizeBytes}`);
    return new Response(null, { status: 416, headers });
  }
  if (range) {
    headers.set("Content-Range", `bytes ${range.offset}-${range.offset + range.length - 1}/${primary.sizeBytes}`);
    headers.set("Content-Length", String(range.length));
  } else headers.set("Content-Length", String(primary.sizeBytes));
  return new Response(request.method === "HEAD" ? null : body, { status: range ? 206 : 200, headers });
}

/** Single byte ranges are streamed by R2. Malformed/multipart/unknown units fall back to 200;
 * a syntactically valid range outside the representation is 416, including an empty object.
 */
function parseRange(value: string | null, size: number): { offset: number; length: number } | "unsatisfiable" | null {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const start = Number(match[1]), end = Number(match[2]);
  if (!size) return "unsatisfiable";
  if (!match[1]) {
    if (end === 0) return "unsatisfiable";
    const length = Math.min(end, size);
    return { offset: size - length, length };
  }
  if (!Number.isSafeInteger(start) || start >= size || (match[2] && start > end)) return "unsatisfiable";
  return { offset: start, length: (match[2] ? Math.min(end, size - 1) : size - 1) - start + 1 };
}


function escapeHtml(value: string): string { return value.replace(/[<>&"']/g, (char) => `&#${char.charCodeAt(0)};`); }
function contentDisposition(disposition: "inline" | "attachment", filename: string): string {
  return `${disposition}; filename="${filename.replace(/[^\w.\-]/g, "_")}"`;
}
function formatBytes(size: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
  return `${unit ? size.toFixed(size < 10 ? 1 : 0) : size} ${units[unit]}`;
}

function linesBody(text: string, prefix: boolean): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const shown = lines.slice(0, MAX_LINES);
  const notice = prefix ? `Showing the first ${shown.length} lines from a ${formatBytes(TEXT_BYTES)} prefix. Raw has the full file.`
    : lines.length > shown.length ? `Showing the first ${shown.length} lines of ${lines.length}. Raw has the full file.` : `${shown.length} lines`;
  return `<section class="lines"><nav class="view-options"><button type="button" data-wrap aria-pressed="false">Wrap lines</button><p>${notice}</p></nav>
<pre class="line-view">${shown.map((line, index) => `<span class="line" id="L${index + 1}"><span class="line-number" aria-hidden="true">${index + 1}</span><span class="line-text">${escapeHtml(line) || " "}</span></span>`).join("\n")}</pre></section>`;
}

/** JSON.parse validates grammar only: its numeric values are never used for display. Preserve
 * original tokens so large integers, exponent ranges, negative zero and duplicate keys survive.
 * Check depth/token/output budgets before indentation can expand a small input quadratically.
 */
function prettyJson(text: string): string {
  try { JSON.parse(text); }
  catch { throw new PreviewFailure("This file is not valid JSON. Download the original to inspect it."); }
  const lexer = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}\[\],:]/gy;
  const tokens: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    if (/[ \t\r\n]/.test(text[offset])) { offset++; continue; }
    lexer.lastIndex = offset;
    const match = lexer.exec(text);
    if (!match || tokens.length >= 10000) throw new PreviewFailure("This JSON exceeds the token preview limit. Download the original.");
    tokens.push(match[0]); offset = lexer.lastIndex;
  }
  const output: string[] = [], encoder = new TextEncoder();
  let depth = 0, bytes = 0;
  const append = (part: string) => {
    bytes += encoder.encode(part).length;
    if (bytes > TEXT_BYTES) throw new PreviewFailure("This JSON exceeds the formatted preview limit. Download the original.");
    output.push(part);
  };
  const newline = () => append("\n" + "  ".repeat(depth));
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === "{" || token === "[") {
      if (++depth > 32) throw new PreviewFailure("This JSON exceeds the nesting preview limit. Download the original.");
      append(token);
      if (tokens[index + 1] !== (token === "{" ? "}" : "]")) newline();
    } else if (token === "}" || token === "]") {
      depth--;
      if (tokens[index - 1] !== (token === "}" ? "{" : "[")) newline();
      append(token);
    } else if (token === ",") { append(token); newline(); }
    else append(token === ":" ? ": " : token);
  }
  return output.join("");
}

/** RFC-style quoted fields include escaped quotes, delimiters and embedded newlines. Input is
 * byte-bounded before parsing; only the first MAX_ROWS data rows are retained, but totals are exact.
 */
function tableBody(text: string, delimiter: string): string {
  const kept: string[][] = [];
  let row: string[] = [], field = "", quoted = false, closed = false, started = false, total = 0;
  const cell = () => {
    if (new TextEncoder().encode(field).length > 8192) throw new PreviewFailure("This table exceeds the 8192-byte cell preview limit. Download the original.");
    row.push(field); field = ""; closed = false;
    if (row.length > MAX_COLUMNS) throw new PreviewFailure(`This table exceeds the ${MAX_COLUMNS}-column preview limit. Download the original.`);
  };
  const record = () => { cell(); if (kept.length <= MAX_ROWS) kept.push(row); total++; row = []; started = false; };
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') { field += '"'; index++; }
        else { quoted = false; closed = true; }
      } else field += char;
    } else if (char === delimiter) { cell(); started = true; }
    else if (char === "\r" || char === "\n") { record(); if (char === "\r" && text[index + 1] === "\n") index++; }
    else if (closed) throw new PreviewFailure("This table has invalid quoted fields. Download the original.");
    else if (char === '"') {
      if (field) throw new PreviewFailure("This table has invalid quoted fields. Download the original.");
      quoted = true; started = true;
    } else { field += char; started = true; }
  }
  if (quoted) throw new PreviewFailure("This table has an unterminated quoted field. Download the original.");
  if (started || row.length || closed) record();
  const header = kept.shift() ?? [];
  const columns = Math.max(header.length, ...kept.map((cells) => cells.length));
  const numeric = Array.from({ length: columns }, (_, index) => kept.length > 0 && kept.every((cells) => /^[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?$/i.test(cells[index] ?? "")));
  const cells = (values: string[], tag: "th" | "td") => Array.from({ length: columns }, (_, index) => `<${tag}${tag === "th" ? ' scope="col"' : ""}${numeric[index] ? ' class="numeric"' : ""}>${escapeHtml(values[index] ?? "")}</${tag}>`).join("");
  return `<section class="table-view"><p>Showing ${kept.length} of ${Math.max(0, total - 1)} rows.</p><div class="table-scroll" tabindex="0" role="region" aria-label="Data table"><table><thead><tr>${cells(header, "th")}</tr></thead><tbody>${kept.map((values) => `<tr>${cells(values, "td")}</tr>`).join("")}</tbody></table></div></section>`;
}

function nativeBody(doc: DocumentSummary, format: Format): string {
  const raw = escapeHtml(doc.rawUrl), title = escapeHtml(doc.title), ext = escapeHtml(fileExt(doc.filename).toUpperCase());
  if (format === "pdf") return `<section class="pdf-view"><p class="notice">If the PDF doesn't appear, <a href="${raw}">open it directly</a>. <a href="${escapeHtml(doc.downloadUrl)}">Download PDF</a>.</p><iframe src="${raw}" title="${title} · PDF"></iframe></section>`;
  if (format === "image") return `<section class="media-stage"><nav class="view-options"><button type="button" data-actual aria-pressed="false">Actual size</button></nav><img src="${raw}" alt="${title}" data-image><p class="notice" data-media-error hidden>This browser can't display this image. Download the original.</p></section>`;
  if (format === "audio" || format === "video") {
    const element = format === "audio" ? `<audio controls preload="metadata" src="${raw}"></audio>` : `<video controls preload="metadata" playsinline src="${raw}"></video>`;
    return `<section class="media-stage ${format}"><p class="extension">${ext}</p>${element}<p class="notice" data-media-error hidden>This browser can't play ${ext} ${format}. Download it.</p><p class="notice">Playback depends on this browser's codec support. <a href="${escapeHtml(doc.downloadUrl)}">Download the original</a>.</p></section>`;
  }
  return fallback(doc, `No preview for ${format === "docx" ? "this DOCX" : doc.kind} files.`);
}

function fallback(doc: DocumentSummary, reason: string): string {
  const metadata = [["File", doc.filename], ["Type", doc.mime], ["Size", formatBytes(doc.sizeBytes)], ["Uploaded", doc.uploadedAt], ["ID", doc.id]];
  return `<section class="download-card"><p class="extension">${escapeHtml(fileExt(doc.filename).toUpperCase() || "FILE")}</p><h2>${escapeHtml(doc.title)}</h2><p>${escapeHtml(reason)}</p><dl>${metadata.map(([label, value]) => `<dt>${label}</dt><dd>${escapeHtml(value)}</dd>`).join("")}</dl><a class="pill primary" href="${escapeHtml(doc.downloadUrl)}">Download</a></section>`;
}

/* Theme ownership on generated pages: the viewer is the only light/dark authority.
 *
 *   head script      applies the remembered localStorage["docs-theme"] to <html data-theme>
 *                    before the body parses, so a dark reader never sees a light frame
 *   VIEWER_CSS       colors and the toggle's ☾/☀ icon follow <html data-theme> alone
 *   VIEWER_SCRIPT    the toolbar toggle flips the choice, stores it and keeps its label in step
 *   vim host.js      when docs hosts Vim here (generatedViewer), Space u b / :theme press this
 *                    same toggle, the runtime chrome mirrors data-theme, and its own toggles hide
 *
 * The standalone page (no runtime) is complete on its own. The scripts never name the runtime:
 * enhanceHtml reads any page mentioning its globals as already carrying Vim and skips injection.
 */
function viewerPage(doc: DocumentSummary, format: Format, body: string): string {
  const title = escapeHtml(doc.title), description = escapeHtml(`${doc.filename} · ${formatBytes(doc.sizeBytes)}`);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${title}</title>
<meta property="og:title" content="${title}"><meta property="og:description" content="${description}"><meta property="og:url" content="${escapeHtml(doc.publicUrl)}"><meta property="og:type" content="article"><meta name="twitter:card" content="summary"><meta name="twitter:title" content="${title}"><meta name="twitter:description" content="${description}"><meta name="description" content="${description}">
<script data-docs-theme>try{if(localStorage.getItem('docs-theme')==='dark')document.documentElement.dataset.theme='dark'}catch{}</script><style>${VIEWER_CSS}</style></head><body><nav class="viewer-bar" aria-label="Document"><div class="viewer-top"><h1 title="${title}">${title}</h1><a href="${escapeHtml(doc.rawUrl)}">Raw</a><a class="pill primary" href="${escapeHtml(doc.downloadUrl)}">Download</a><button type="button" data-theme-toggle aria-label="Switch to dark theme" title="Switch to dark theme"><span class="theme-to-dark" aria-hidden="true">☾</span><span class="theme-to-light" aria-hidden="true">☀</span></button></div><p class="viewer-meta">${escapeHtml(format.toUpperCase())} · ${formatBytes(doc.sizeBytes)} · Uploaded <time datetime="${escapeHtml(doc.uploadedAt)}" data-uploaded>${escapeHtml(doc.uploadedAt)}</time></p></nav><main>${body}</main><script data-docs-viewer>${VIEWER_SCRIPT}</script></body></html>`;
}

// Shared X Business tokens are inlined because public previews cannot depend on private catalog
// assets. A later visual polish can change these styles without touching format or byte semantics.
const VIEWER_CSS = `
:root{--bg:#fff;--well:#f2f2f2;--rule:#e5e5e5;--control:#8f8f8f;--text:#111;--text-2:#555;--text-3:#767676;--accent:#2458e6;--mark:#e6edfd;color-scheme:light}
:root[data-theme=dark]{--bg:#0e0e0e;--well:#1a1a1a;--rule:#2a2a2a;--control:#6b6b6b;--text:#f2f2f2;--text-2:#b3b3b3;--text-3:#8c8c8c;--accent:#7ea2ff;--mark:#1e2a4a;color-scheme:dark}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/22px Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif}a{color:var(--accent);text-underline-offset:3px}button{font:inherit;cursor:pointer}button:focus-visible,a:focus-visible,[tabindex]:focus-visible{outline:2px solid var(--accent);outline-offset:3px}.viewer-bar{position:sticky;top:0;z-index:5;background:var(--bg);border-bottom:1px solid var(--rule);padding:0 24px 12px}.viewer-top{display:flex;align-items:center;gap:16px;min-height:56px}.viewer-top>a{display:inline-flex;align-items:center;min-height:32px;min-width:24px}.viewer-top h1{flex:1;min-width:0;margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:15px;line-height:22px;font-weight:500}.pill,button{display:inline-flex;align-items:center;justify-content:center;min-height:32px;padding:0 14px;border:0;border-radius:999px;text-decoration:none;background:var(--well);color:var(--text);font-size:13px;font-weight:500}.primary{background:var(--text);color:var(--bg)}.theme-to-light,:root[data-theme=dark] .theme-to-dark{display:none}:root[data-theme=dark] .theme-to-light{display:inline}.viewer-meta{margin:0;color:var(--accent);font:13px/20px "Geist Mono",ui-monospace,"SF Mono",Menlo,Consolas,monospace;overflow-wrap:anywhere}.view-options{display:flex;align-items:center;gap:16px;padding:16px 24px;color:var(--text-2)}.view-options p{margin:0}.prose{max-width:68ch;padding:32px 24px 96px;margin:auto;font-size:17px;line-height:28px;overflow-wrap:anywhere}.prose h1{font-size:32px;line-height:38px;font-weight:600;letter-spacing:-.02em}.prose h2{font-size:24px;line-height:30px;font-weight:600;margin-top:48px}.prose h3{font-size:19px;line-height:26px;font-weight:600}.prose pre{background:var(--well);padding:16px 20px;overflow:auto;font:14px/22px ui-monospace,monospace}.prose code{background:var(--well);font-family:ui-monospace,monospace}.prose img{max-width:100%;height:auto}.prose blockquote{margin-left:0;border-left:2px solid var(--rule);padding-left:20px;color:var(--text-2)}table{border-collapse:collapse;width:100%}th,td{padding:12px 16px;border-bottom:1px solid var(--rule);text-align:left;vertical-align:top;white-space:pre-wrap;overflow-wrap:anywhere}.numeric{text-align:right;font-variant-numeric:tabular-nums}.table-view{padding:16px 24px}.table-scroll{overflow:auto;max-height:calc(100vh - 180px)}thead{position:sticky;top:0;background:var(--bg)}.table-scroll table{min-width:500px}.line-view{margin:0;padding:0 24px 48px;overflow:auto;font:13px/20px "Geist Mono",ui-monospace,"SF Mono",Menlo,Consolas,monospace}.line{display:inline-flex;min-width:100%}.line-number{display:inline-block;flex:none;width:5ch;margin-right:20px;text-align:right;color:var(--text-3);user-select:none}.line-text{white-space:pre}.line:target{background:var(--mark)}.wrap .line-text{white-space:pre-wrap;overflow-wrap:anywhere;min-width:0}.wrap .line-view{white-space:normal}.notice{color:var(--text-2);padding:12px 24px;margin:0}.pdf-view iframe{display:block;border:0;width:100%;height:calc(100vh - 150px);min-height:400px}.media-stage{background:var(--well);min-height:calc(100vh - 100px);padding:24px;text-align:center;overflow:auto}.media-stage img{max-width:100%;max-height:calc(100vh - 220px);object-fit:contain}.media-stage.actual img{max-width:none;max-height:none}.media-stage video{display:block;margin:auto;max-width:100%;width:1120px;max-height:calc(100vh - 220px)}.media-stage.audio{max-width:640px;min-height:0;margin:48px auto}.media-stage audio{width:100%}.extension{font-size:64px;line-height:1.2;font-weight:300;margin:24px 0;color:var(--text-2)}.download-card{max-width:600px;margin:48px auto;padding:24px}.download-card h2{font-size:28px;line-height:36px;font-weight:600;overflow-wrap:anywhere}.download-card dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:8px 24px;margin:24px 0}.download-card dt{color:var(--text-2)}.download-card dd{margin:0;overflow-wrap:anywhere}[hidden]{display:none!important}@media(max-width:600px){.viewer-bar{padding-left:16px;padding-right:16px}.viewer-top{gap:10px}.prose{padding:24px 16px 64px}.view-options{padding:12px 16px;flex-wrap:wrap}.line-view{padding-left:8px;padding-right:16px}.download-card{margin:16px auto}.media-stage{padding:16px}}@media(pointer:coarse){button,.pill,.viewer-top a,.notice a{min-width:44px;min-height:44px}.viewer-top a,.notice a{display:inline-flex;align-items:center;justify-content:center}}`;

// Static program: never interpolate source text, filenames, metadata or URLs into this script.
// The head script has already applied the stored theme; loading only syncs the toggle's label and
// never writes storage. A pointer click hands focus back to the page so a hosted Vim layer gets
// the next keys: a focused button would swallow them, and Space would re-press it.
const VIEWER_SCRIPT = `(()=>{
const root=document.documentElement,theme=document.querySelector('[data-theme-toggle]');
function setTheme(value,save){root.dataset.theme=value;const label=value==='dark'?'Switch to light theme':'Switch to dark theme';theme.setAttribute('aria-label',label);theme.title=label;if(save)try{localStorage.setItem('docs-theme',value)}catch{}}
setTheme(root.dataset.theme==='dark'?'dark':'light',false);
theme.addEventListener('click',event=>{setTheme(root.dataset.theme==='dark'?'light':'dark',true);if(event.detail)theme.blur()});
const wrap=document.querySelector('[data-wrap]');if(wrap)wrap.addEventListener('click',()=>{const on=wrap.getAttribute('aria-pressed')!=='true';wrap.setAttribute('aria-pressed',String(on));document.querySelector('.lines').classList.toggle('wrap',on)});
const actual=document.querySelector('[data-actual]');if(actual)actual.addEventListener('click',()=>{const on=actual.getAttribute('aria-pressed')!=='true';actual.setAttribute('aria-pressed',String(on));document.querySelector('.media-stage').classList.toggle('actual',on)});
const image=document.querySelector('[data-image]');if(image)image.addEventListener('click',()=>actual.click());
const media=document.querySelector('audio,video,[data-image]'),error=document.querySelector('[data-media-error]');if(media&&error){const fail=()=>{error.hidden=false};media.addEventListener('error',fail);if(media.error||(media.tagName==='IMG'&&media.complete&&media.naturalWidth===0))fail()}
for(const node of document.querySelectorAll('[data-uploaded]')){const date=new Date(node.dateTime);if(!Number.isNaN(date.getTime())){const days=Math.floor((Date.now()-date.getTime())/86400000);node.textContent=date.toLocaleString()+(days>=0?' · '+(days===0?'today':days+'d ago'):'');node.title=date.toISOString()}}
})();`;
