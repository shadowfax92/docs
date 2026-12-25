import { expect, it, vi } from "vitest";
// @ts-expect-error The Node fixture hashes a large synthetic request incrementally.
import { createHash } from "node:crypto";
import { nativeHttp, publicOrigin, request } from "./http-test-support";
import type { LibraryPage, LibrarySearchResponse } from "./library-contracts";

const auth = { Authorization: "Bearer fixture-bearer" };
const id = "Folder01";
const endpoint = publicOrigin + "/pages/" + id;

it("authenticates both folder methods and distinguishes unused IDs from CLI documents", async () => {
  const fixture = await nativeHttp();
  try {
    for (const method of ["GET", "PUT"]) {
      const denied = await fixture.fetchPublic(new Request(endpoint, { method, headers: { Authorization: "Bearer wrong" } }));
      expect(denied.status).toBe(401);
      expect(denied.headers.get("Cache-Control")).toBe("no-store");
    }
    const response = await fixture.fetchPublic(new Request(endpoint, { headers: auth }));
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ version: 1, state: "open" });
    const cli = await fixture.upload("<p>Ordinary HTML</p>");
    const taken = await fixture.fetchPublic(new Request(publicOrigin + "/pages/" + cli.id, { headers: auth }));
    expect(await taken.json()).toEqual({ version: 1, state: "taken" });
    expect(await (await fixture.fetchPublic(new Request(cli.url))).text()).toContain('data-vh="runtime"');
  } finally { await fixture.dispose(); }
});

const url = publicOrigin + "/" + id;
const encoder = new TextEncoder();
const html = encoder.encode("<!doctype html>\r\n<body><p>FolderSentinel</p></body>");
const assets = [
  { path: "sheet.css", type: "text/css; charset=utf-8", bytes: encoder.encode("p { color: teal }") },
  { path: "img/cover.png", type: "image/png", bytes: new Uint8Array([137, 80, 78, 71, 0, 255]) },
  { path: "run.js", type: "text/javascript", bytes: encoder.encode("document.title = 'Demo'") },
  { path: "café data.txt", type: "text/plain", bytes: encoder.encode("你好") },
];
const manifest = {
  version: 1, title: "Example café", page: { path: "index.html", type: "text/html; charset=utf-8" },
  files: assets.map(({ path, type, bytes }) => ({ path, type, length: bytes.length })),
};

async function sha256(bytes: Uint8Array) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Build the wire format independently of Worker code. The fixture supplies Content-Length. */
async function uploadParts(page = html, json = encoder.encode(JSON.stringify(manifest)), files = assets.map((asset) => asset.bytes)) {
  const pack = new Uint8Array(await new Blob([json, ...files]).arrayBuffer());
  const pageHash = await sha256(page), packHash = await sha256(pack);
  const headers = { ...auth, "Content-Type": "application/octet-stream", "X-Page-Length": String(page.length),
    "X-Manifest-Length": String(json.length), "X-Page-SHA256": pageHash, "X-Pack-SHA256": packHash };
  const body = new Blob([page, pack]);
  return { body, headers, digest: pageHash + "." + packHash,
    put: (target = endpoint) => new Request(target, { method: "PUT", headers, body }) };
}

it("publishes the exact page and reports its digest and stable URL", async () => {
  const fixture = await nativeHttp();
  try {
    const upload = await uploadParts();
    const sent = await fixture.fetchPublic(upload.put());
    expect(sent.status).toBe(200);
    expect(await sent.json()).toEqual({ id, url });
    expect(await (await fixture.fetchPublic(new Request(endpoint, { headers: auth }))).json())
      .toEqual({ version: 1, state: "published", id, url, digest: upload.digest });
    const redirect = await fixture.fetchPublic(new Request(url + "?mode=a%20b&x=1"));
    expect(redirect.status).toBe(302);
    expect(new URL(redirect.headers.get("Location")!, url).href).toBe(url + "/?mode=a%20b&x=1");
    for (const suffix of ["/", "/raw", "/download"]) {
      const response = await fixture.fetchPublic(new Request(url + suffix));
      expect(response.headers.get("Content-Type")).toBe(manifest.page.type);
      expect(response.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate, no-transform");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(response.headers.get("ETag")).toBeTruthy();
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(html);
    }
  } finally { await fixture.dispose(); }
});

it("refuses bad framing, checksums, manifests, paths and limits before reserving the ID", async () => {
  const fixture = await nativeHttp();
  try {
    const upload = await uploadParts();
    for (const [name, value, expected] of [
      ["Content-Type", "text/plain", 400], ["X-Manifest-Length", "0", 400], ["X-Page-Length", "1.5", 400],
      ["X-Page-Length", "1e1", 400], ["X-Manifest-Length", "-1", 400], ["X-Pack-SHA256", "xyz", 400],
      ["X-Page-SHA256", "0".repeat(63), 400], ["X-Page-Length", String(html.length + 1), 400],
      ["X-Page-Length", String(8 * 1024 * 1024 + 1), 413], ["X-Manifest-Length", String(256 * 1024 + 1), 413],
    ] as const) {
      const put = upload.put();
      put.headers.set(name, value);
      expect((await fixture.fetchPublic(put)).status, name + "=" + value).toBe(expected);
    }
    const entry = manifest.files[0];
    const withPath = (path: string) => ({ ...manifest, files: [{ ...entry, path }, ...manifest.files.slice(1)] });
    const withLength = (length: number) => ({ ...manifest, files: [{ ...entry, length }, ...manifest.files.slice(1)] });
    const invalid = [null, { ...manifest, version: 2 }, { ...manifest, title: 1 }, { ...manifest, files: {} },
      { ...manifest, page: { ...manifest.page, path: "../p.html" } }, { ...manifest, page: { ...manifest.page, type: "text/plain" } },
      { ...manifest, files: [{ ...entry, type: "text/plain\r\nx: test" }, ...manifest.files.slice(1)] },
      withLength(-1), withLength(0.5), withLength(entry.length + 1), withLength(entry.length - 1),
      ...["", "/abs", "a//b", ".hidden", "a/../b", "a/.b", "a\\b", "a\0b", "a\u0080b", "raw", "download",
        "index.html", "img/cover.png", "cafe\u0301 data.txt"].map(withPath)];
    for (const item of invalid) {
      const bad = await uploadParts(html, encoder.encode(JSON.stringify(item)));
      expect((await fixture.fetchPublic(bad.put())).status, JSON.stringify(item)).toBe(400);
    }
    for (const over of [withPath("é".repeat(257)),
      { ...manifest, files: Array.from({ length: 501 }, (_, i) => ({ ...entry, length: 0, path: String(i) })) }]) {
      expect((await fixture.fetchPublic((await uploadParts(html, encoder.encode(JSON.stringify(over)))).put())).status).toBe(413);
    }
    for (const bytes of [new Uint8Array([123]), new Uint8Array([0xff])]) {
      expect((await fixture.fetchPublic((await uploadParts(html, bytes)).put())).status).toBe(400);
    }
    expect((await fixture.bucket.list()).objects).toHaveLength(0);
  } finally { await fixture.dispose(); }
}, 20_000);

it("serves each named file and revalidates and ranges within that file alone", async () => {
  const fixture = await nativeHttp();
  try {
    const upload = await uploadParts();
    expect((await fixture.fetchPublic(upload.put())).status).toBe(200);
    const get = (path: string, headers = {}) => fixture.fetchPublic(new Request(url + "/" + path, { headers }));
    for (const { path, type, bytes } of [{ ...manifest.page, bytes: html }, ...assets]) {
      const response = await get(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("Content-Type")).toBe(type);
      expect(response.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate, no-transform");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
      const etag = response.headers.get("ETag")!;
      expect(etag).toBeTruthy();
      expect((await get(path, { "If-None-Match": etag })).status).toBe(304);
      const slice = await get(path, { Range: "bytes=1-3" });
      expect(slice.status).toBe(206);
      expect(slice.headers.get("Content-Range")).toBe("bytes 1-3/" + bytes.length);
      expect(new Uint8Array(await slice.arrayBuffer())).toEqual(bytes.slice(1, 4));
      const end = await get(path, { Range: "bytes=-2" });
      expect(new Uint8Array(await end.arrayBuffer())).toEqual(bytes.slice(-2));
      const outside = await get(path, { Range: "bytes=" + bytes.length + "-" });
      expect(outside.status).toBe(416);
      expect(outside.headers.get("Content-Range")).toBe("bytes */" + bytes.length);
    }
    expect(await (await get("CAFE\u0301%20data.TXT")).text()).toBe("你好");
    for (const path of ["missing", "img//cover.png", "bad%ff", "cover.png", "img/cover.png/"]) {
      expect((await get(path)).status).toBe(404);
    }
  } finally { await fixture.dispose(); }
});

it.each([
  { path: "χάρτης.png", aliases: ["ΧΆΡΤΗΣ.PNG", "ΧΑ\u0301ΡΤΗΣ.PNG"] },
  { path: "Straße.png", aliases: ["STRASSE.PNG"] },
])("folds Unicode names for a unique match after NFC normalization of $path", async ({ path, aliases }) => {
  const fixture = await nativeHttp();
  try {
    const files = [{ path, type: "image/png", length: 1 }];
    const upload = await uploadParts(html, encoder.encode(JSON.stringify({ ...manifest, files })), [encoder.encode("a")]);
    expect((await fixture.fetchPublic(upload.put())).status).toBe(200);
    for (const name of [path, ...aliases]) {
      const response = await fixture.fetchPublic(new Request(url + "/" + name));
      expect(response.status, name).toBe(200);
      expect(await response.text()).toBe("a");
    }
  } finally { await fixture.dispose(); }
});

it("keeps exact sigma spellings distinct and rejects an ambiguous folded lookup", async () => {
  const fixture = await nativeHttp();
  try {
    const files = ["χάρτης.png", "χάρτησ.png"].map((path) => ({ path, type: "image/png", length: 1 }));
    const upload = await uploadParts(html, encoder.encode(JSON.stringify({ ...manifest, files })), [encoder.encode("ab")]);
    expect((await fixture.fetchPublic(upload.put())).status).toBe(200);
    const get = (name: string) => fixture.fetchPublic(new Request(url + "/" + name));
    expect(await (await get("χάρτης.png")).text()).toBe("a");
    expect(await (await get("χάρτησ.png")).text()).toBe("b");
    expect((await get("ΧΆΡΤΗΣ.PNG")).status).toBe(404);
  } finally { await fixture.dispose(); }
});

it("prefers exact spelling, rejects ambiguous case matches and serves empty files", async () => {
  const fixture = await nativeHttp();
  try {
    const files = ["a.js", "A.js", "empty"].map((path, index) => ({ path, type: "text/javascript", length: index === 2 ? 0 : 1 }));
    const upload = await uploadParts(html, encoder.encode(JSON.stringify({ ...manifest, files })), [encoder.encode("ab")]);
    expect((await fixture.fetchPublic(upload.put())).status).toBe(200);
    const get = (path: string) => fixture.fetchPublic(new Request(url + "/" + path));
    expect(await (await get("a.js")).text()).toBe("a");
    expect(await (await get("A.js")).text()).toBe("b");
    expect((await get("a.JS")).status).toBe(404);
    const empty = await get("empty");
    expect(empty.status).toBe(200);
    expect(await empty.text()).toBe("");
  } finally { await fixture.dispose(); }
});

it("allows overlapping and repeated sends only for the same digest", async () => {
  const fixture = await nativeHttp();
  try {
    const upload = await uploadParts();
    const send = () => fixture.fetchPublic(upload.put());
    for (const response of [...await Promise.all([send(), send()]), await send()]) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ id, url });
    }
    const other = await uploadParts(encoder.encode("other"));
    expect((await fixture.fetchPublic(other.put())).status).toBe(409);
    const cli = await fixture.upload("<p>Ordinary HTML</p>");
    expect((await fixture.fetchPublic(upload.put(publicOrigin + "/pages/" + cli.id))).status).toBe(409);
    expect(await (await fixture.fetchPublic(new Request(cli.url + "/raw"))).text()).toBe("<p>Ordinary HTML</p>");
  } finally { await fixture.dispose(); }
});

it.each(["page", "pack"])("keeps a failed %s checksum private and lets only the original digest retry", async (part) => {
  const fixture = await nativeHttp();
  try {
    const upload = await uploadParts();
    const wrong = new Uint8Array(await upload.body.arrayBuffer());
    wrong[part === "page" ? 0 : wrong.length - 1] ^= 1;
    const failed = await fixture.fetchPublic(new Request(endpoint, { method: "PUT", headers: upload.headers, body: wrong }));
    expect(failed.status).toBe(500);
    expect((await fixture.fetchPublic(new Request(url))).status).toBe(404);
    expect((await fixture.fetchPublic(new Request(url + "/sheet.css"))).status).toBe(404);
    expect(await (await fixture.fetchPublic(new Request(endpoint, { headers: auth }))).json()).toEqual({ version: 1, state: "open" });
    const other = await uploadParts(encoder.encode("different"));
    expect((await fixture.fetchPublic(other.put())).status).toBe(409);
    expect((await fixture.fetchPublic(upload.put())).status).toBe(200);
    expect(new Uint8Array(await (await fixture.fetchPublic(new Request(url + "/"))).arrayBuffer())).toEqual(html);
  } finally { await fixture.dispose(); }
});

const packKey = "__docs_internal/pages/" + id;
const mutation = publicOrigin + "/upload/" + id;

it.each(["catalog", "bearer"])("indexes HTML and reclaims all folder bytes on %s deletion", async (method) => {
  const fixture = await nativeHttp();
  try {
    const upload = await uploadParts();
    expect((await fixture.fetchPublic(upload.put())).status).toBe(200);
    const credentials = await fixture.login();
    const catalog = await fixture.catalog.fetch(request("/all-docs/api/documents", undefined, credentials));
    const { items } = await catalog.json() as LibraryPage;
    expect(items).toEqual([expect.objectContaining({ id, objectCount: 1, title: manifest.title, kind: "html" })]);
    const ref = { id, version: items[0].version };
    await vi.waitFor(async () => {
      const search = await fixture.catalog.fetch(request("/all-docs/api/search", {
        version: 1, query: { text: "FolderSentinel", mode: "literal", ignoreCase: false },
        filter: { kinds: [], uploadedBefore: null, uploadedAfter: null },
      }, credentials));
      expect((await search.json() as LibrarySearchResponse).hits).toContainEqual(expect.objectContaining(ref));
    }, { timeout: 5000, interval: 25 });
    expect(await fixture.bucket.head(packKey)).toBeTruthy();
    if (method === "catalog") {
      const deleted = await fixture.catalog.fetch(request("/all-docs/api/delete", {
        version: 1, items: [ref], confirmCount: 1, confirmation: "DELETE 1 documents",
      }, credentials));
      expect(await deleted.json()).toEqual({ version: 1, outcomes: [{ id, status: "deleted" }] });
    } else {
      expect((await fixture.fetchPublic(new Request(mutation, { method: "DELETE", headers: auth }))).status).toBe(204);
    }
    expect((await fixture.bucket.head(packKey))?.key).toBeUndefined();
    expect((await fixture.fetchPublic(upload.put())).status).toBe(409);
    expect(await (await fixture.fetchPublic(new Request(endpoint, { headers: auth }))).json()).toEqual({ version: 1, state: "taken" });
    for (const path of ["", "/", "/raw", "/img/cover.png"]) {
      expect((await fixture.fetchPublic(new Request(url + path))).status).toBe(404);
    }
  } finally { await fixture.dispose(); }
}, 15_000);

it("turns a folder into an ordinary CLI link on update and removes the pack", async () => {
  const fixture = await nativeHttp();
  try {
    const upload = await uploadParts();
    expect((await fixture.fetchPublic(upload.put())).status).toBe(200);
    const body = "<!doctype html><body>New page</body>";
    const headers = { ...auth, "Content-Type": "text/html", "X-Filename": "new.html" };
    expect((await fixture.fetchPublic(new Request(mutation, { method: "PUT", body, headers }))).status).toBe(200);
    expect(await (await fixture.fetchPublic(new Request(url))).text()).toContain('data-vh="runtime"');
    expect(await (await fixture.fetchPublic(new Request(url + "/raw"))).text()).toBe(body);
    expect((await fixture.fetchPublic(new Request(url + "/sheet.css"))).status).toBe(404);
    expect((await fixture.bucket.head(packKey))?.key).toBeUndefined();
    expect((await fixture.fetchPublic(upload.put())).status).toBe(409);
  } finally { await fixture.dispose(); }
});

// Hold back the last byte over native HTTP. Observing the claim before releasing it
// proves the Worker started publication without first buffering all of the files.
it.each(["disconnect", "delete", "delete before publication"])("keeps a paused PUT private across a %s", async (action) => {
  const fixture = await nativeHttp();
  let release!: () => void;
  const paused = new Promise<void>((resolve) => { release = resolve; });
  try {
    const upload = await uploadParts();
    const bytes = new Uint8Array(await upload.body.arrayBuffer());
    async function* stream() {
      yield bytes.subarray(0, -1);
      await paused;
      if (action === "disconnect") throw new Error("fixture disconnected");
      yield bytes.subarray(-1);
    }
    const headers = { ...upload.headers, "Content-Length": String(bytes.length) };
    const pending = fixture.runtime.dispatchFetch(endpoint, { method: "PUT", headers, body: stream(), duplex: "half" })
      .then((response) => response.status, () => null);
    await vi.waitFor(async () => {
      expect(!!await fixture.bucket.head("__docs_internal/reservations/" + id)).toBe(true);
    }, { timeout: 4000, interval: 20 });
    expect((await fixture.fetchPublic(new Request(url))).status).toBe(404);
    if (action === "disconnect") {
      release();
      expect(await pending).toBeNull();
      expect((await fixture.fetchPublic(new Request(url))).status).toBe(404);
      expect((await fixture.fetchPublic(upload.put())).status).toBe(200);
    } else {
      if (action === "delete") expect((await fixture.fetchPublic(upload.put())).status).toBe(200);
      const removed = await fixture.fetchPublic(new Request(mutation, { method: "DELETE", headers: auth }));
      expect(removed.status).toBe(action === "delete" ? 204 : 404);
      release();
      expect(await pending).toBe(409);
      expect((await fixture.fetchPublic(new Request(url))).status).toBe(404);
      expect((await fixture.bucket.head(packKey))?.key).toBeUndefined();
      expect((await fixture.bucket.list({ prefix: id + "/" })).objects.map((object) => object.key)).toEqual([id + "/"]);
    }
  } finally { release(); await fixture.dispose(); }
}, 15_000);

it("streams exactly 50 MiB and serves file 500 within one invocation's operation budget", async () => {
  const fixture = await nativeHttp();
  try {
    const total = 50 * 1024 * 1024;
    const page = new Uint8Array(8 * 1024 * 1024).fill(32);
    page.set(html);
    const json = new Uint8Array(256 * 1024).fill(32);
    const length = total - page.length - json.length;
    const path = "a".repeat(512);
    const files = Array.from({ length: 500 }, (_, i) => ({
      path: i === 499 ? path : String(i), length: i === 499 ? length : 0, type: "application/octet-stream",
    }));
    json.set(encoder.encode(JSON.stringify({ ...manifest, files })));
    const chunk = new Uint8Array(64 * 1024).fill(0xa5);
    const hash = createHash("sha256").update(json);
    for (let i = 0; i < length; i += chunk.length) hash.update(chunk);
    const headers = { ...auth, "Content-Type": "application/octet-stream", "Content-Length": String(total),
      "X-Page-Length": String(page.length), "X-Manifest-Length": String(json.length),
      "X-Page-SHA256": await sha256(page), "X-Pack-SHA256": hash.digest("hex") };
    let sent = 0;
    async function* stream() {
      sent = 0;
      yield page;
      yield json;
      for (let i = 0; i < length; i += chunk.length) {
        sent += chunk.length;
        yield chunk;
      }
    }
    const response = await fixture.runtime.dispatchFetch(endpoint, { method: "PUT", headers, body: stream(), duplex: "half" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id, url });
    expect((await fixture.bucket.head(packKey))?.size).toBe(total - page.length);
    const retry = await fixture.runtime.dispatchFetch(endpoint, { method: "PUT", headers, body: stream(), duplex: "half" });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ id, url });
    expect(sent).toBe(length); // An early 200 can break a client still writing the body.
    const last = await fixture.fetchPublic(new Request(url + "/" + path, { headers: { Range: "bytes=-4" } }));
    expect(last.status).toBe(206);
    expect(new Uint8Array(await last.arrayBuffer())).toEqual(new Uint8Array([165, 165, 165, 165]));
  } finally { await fixture.dispose(); }
}, 30_000);

it("publishes a standalone page with no trailing assets, keeping the original Unicode name", async () => {
  const fixture = await nativeHttp();
  try {
    const page = { ...manifest.page, path: "例.html" };
    const upload = await uploadParts(html, encoder.encode(JSON.stringify({ ...manifest, page, files: [] })), []);
    expect((await fixture.fetchPublic(upload.put())).status).toBe(200);
    for (const suffix of ["", page.path]) {
      const response = await fixture.fetchPublic(new Request(url + "/" + suffix));
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(html);
    }
  } finally { await fixture.dispose(); }
});

it("does not publish an unsearchable folder after a bearer deletion already finalized the ID", async () => {
  const fixture = await nativeHttp();
  try {
    // A sender can lose its connection before even the manifest reaches the Worker.
    // Bearer deletion records a terminal catalog tombstone even if no HTML arrived.
    const removed = await fixture.fetchPublic(new Request(mutation, { method: "DELETE", headers: auth }));
    expect(removed.status).toBe(404);
    expect(await (await fixture.fetchPublic(new Request(endpoint, { headers: auth }))).json()).toEqual({ version: 1, state: "taken" });
    expect((await fixture.fetchPublic((await uploadParts()).put())).status).toBe(409);
  } finally { await fixture.dispose(); }
});
