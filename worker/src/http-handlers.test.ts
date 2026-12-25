import { describe, expect, it, vi } from "vitest";
import { nativeHttp, publicOrigin, catalogOrigin, password, sessionKey, request } from "./http-test-support";
import worker, { createWorker } from "./index";
import type { CatalogEnv, PublicEnv } from "./contracts";
import type { LibraryPage, LibrarySearchResponse, LibrarySnippetsResponse, MaintenanceReport } from "./library-contracts";
import { createLibraryFixture } from "./library-index.test-support";
import { createDocuments } from "./documents";
import type { LibraryDependencies, LibraryIndex } from "./library-index";

const query = { text: "needle", mode: "literal", ignoreCase: true };
const filter = { kinds: [], uploadedBefore: null, uploadedAfter: null };
function privateResponse(response: Response) {
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("X-Robots-Tag")).toContain("noindex");
  expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
}

describe("compiled native HTTP roles", () => {
  it("updates the same URL in one authenticated PUT with fresh raw validators, search upkeep and reviewed deletion", async () => {
    const fixture = await nativeHttp();
    try {
      const uploaded = await fixture.upload("<h1>Original body OriginalSentinel</h1>");
      const endpoint = publicOrigin + `/upload/${uploaded.id}`;
      const auth = { Authorization: "Bearer fixture-bearer" };
      const oldRaw = await fixture.fetchPublic(new Request(uploaded.url + "/raw"));
      const oldETag = oldRaw.headers.get("ETag")!;
      await oldRaw.text();
      expect((await fixture.fetchPublic(new Request(endpoint, { method: "PUT", body: "anonymous" }))).status).toBe(401);
      expect(await (await fixture.fetchPublic(new Request(uploaded.url + "/raw"))).text()).toBe("<h1>Original body OriginalSentinel</h1>");
      const headers = { ...auth, "X-Filename": "revision.md", "Content-Type": "text/markdown" };
      const replacement = "# Revised\n\nRevisionSentinel";
      const updated = await fixture.fetchPublic(new Request(endpoint, { method: "PUT", body: replacement, headers }));
      expect(updated.status).toBe(200);
      expect(updated.headers.get("Cache-Control")).toBe("no-store");
      const current = await updated.json() as { id: string; url: string; version: string; name: string };
      expect(current).toMatchObject({ ...uploaded, name: "Needle title" });
      expect(current.version).toMatch(/^[a-f0-9]{64}$/);
      const revalidated = await fixture.fetchPublic(new Request(uploaded.url + "/raw", { headers: { "If-None-Match": oldETag } }));
      expect(revalidated.status).toBe(200);
      expect(revalidated.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate");
      expect(revalidated.headers.get("Content-Type")).toContain("text/markdown");
      expect(await revalidated.text()).toBe(replacement);
      const preview = await fixture.fetchPublic(new Request(uploaded.url));
      expect(await preview.text()).toContain("<h1>Revised</h1>");
      const credentials = await fixture.login();
      await vi.waitFor(async () => {
        const response = await fixture.catalog.fetch(request("/all-docs/api/search", { version: 1, query: { ...query, text: "RevisionSentinel" }, filter }, credentials));
        const search = await response.json() as LibrarySearchResponse;
        expect(search.hits).toContainEqual(expect.objectContaining({ id: uploaded.id, version: current.version }));
      }, { timeout: 10000, interval: 25 });
      const empty = await fixture.fetchPublic(new Request(endpoint, { method: "PUT", body: "", headers: {
        ...auth, "X-Filename": "empty.txt", "Content-Type": "text/plain", "X-Doc-Name": "Renamed title",
      } }));
      expect(empty.status).toBe(200);
      const latest = await empty.json() as { version: string };
      expect(latest).toMatchObject({ ...uploaded, name: "Renamed title" });
      expect(latest.version).not.toBe(current.version);
      expect(await (await fixture.fetchPublic(new Request(uploaded.url + "/raw"))).text()).toBe("");
      const staleDelete = await fixture.catalog.fetch(request("/all-docs/api/delete", { version: 1, items: [{ id: uploaded.id, version: current.version }], confirmCount: 1, confirmation: "DELETE 1 documents" }, credentials));
      expect(await staleDelete.json()).toEqual({ version: 1, outcomes: [{ id: uploaded.id, status: "changed" }] });
      expect(await (await fixture.fetchPublic(new Request(uploaded.url + "/raw"))).text()).toBe("");
      const deletion = await fixture.fetchPublic(new Request(endpoint, { method: "DELETE", headers: auth }));
      expect(deletion.status).toBe(204);
      expect((await fixture.fetchPublic(new Request(uploaded.url, { headers: { "If-None-Match": oldETag } }))).status).toBe(404);
      const revived = await fixture.fetchPublic(new Request(endpoint, { method: "PUT", body: "revive", headers }));
      expect(revived.status).toBe(404);
      expect(revived.headers.get("X-Docs-Update-Result")).toBe("not-found");
    } finally { await fixture.dispose(); }
  }, 30_000);

  it("keeps public reads/login/uploads available without D1 schema and refuses deletes before R2 removal", async () => {
    const fixture = await nativeHttp(false);
    try {
      await fixture.bucket.put("Legacy01/fixture.txt", "original bytes", { customMetadata: { filename: "fixture.txt", contentType: "text/plain" } });
      const raw = await fixture.fetchPublic(new Request(publicOrigin + "/Legacy01/raw"));
      expect(raw.status).toBe(200); expect(await raw.text()).toBe("original bytes");
      const credentials = await fixture.login();
      const unauthenticated = await fixture.catalog.fetch(request("/all-docs/api/documents"));
      expect(unauthenticated.status).toBe(401);
      const page = await fixture.catalog.fetch(request("/all-docs/api/documents", undefined, credentials));
      expect(page.status).toBe(503); privateResponse(page);
      expect(await page.text()).not.toMatch(/SELECT|no such table|D1_ERROR|__docs_internal/);
      const uploaded = await fixture.upload("upload survives derived-index failure", "note.txt");
      expect(await (await fixture.fetchPublic(new Request(uploaded.url + "/raw"))).text()).toBe("upload survives derived-index failure");
      const updated = await fixture.fetchPublic(new Request(publicOrigin + `/upload/${uploaded.id}`, { method: "PUT", body: "update survives derived-index failure",
        headers: { Authorization: "Bearer fixture-bearer", "X-Filename": "revised.txt", "Content-Type": "text/plain" } }));
      expect(updated.status).toBe(200);
      expect(await (await fixture.fetchPublic(new Request(uploaded.url + "/raw"))).text()).toBe("update survives derived-index failure");
      const deletion = await fixture.fetchPublic(new Request(publicOrigin + "/upload/Legacy01", { method: "DELETE", headers: { Authorization: "Bearer fixture-bearer" } }));
      expect(deletion.status).toBe(500); expect(deletion.headers.get("X-Docs-Delete-Result")).toBeNull();
      expect(await (await fixture.bucket.get("Legacy01/fixture.txt"))?.text()).toBe("original bytes");
      const bulk = await fixture.catalog.fetch(request("/all-docs/api/delete", { version: 1, items: [{ id: "Legacy01", version: "reviewed" }], confirmCount: 1, confirmation: "DELETE 1 documents" }, credentials));
      expect(bulk.status).toBe(200);
      expect(await bulk.json()).toEqual({ version: 1, outcomes: [{ id: "Legacy01", status: "failed" }] });
      expect(await (await fixture.bucket.get("Legacy01/fixture.txt"))?.text()).toBe("original bytes");
      for (const [path, method] of [["/all-docs/api/documents", "GET"], ["/all-docs/api/search", "POST"], ["/all-docs/api/snippets", "POST"], ["/all-docs/api/index/maintain", "POST"]]) {
        expect((await fixture.fetchPublic(new Request(publicOrigin + path, { method }))).status).toBe(404);
      }
    } finally { await fixture.dispose(); }
  }, 30_000);

  it("indexes upload metadata/text, preserves original representations and decorates both removal paths", async () => {
    const fixture = await nativeHttp();
    try {
      const credentials = await fixture.login();
      const body = '<!doctype html><html><body><p>Body needle twice needle.</p><script>private script</script></body></html>';
      const uploaded = await fixture.upload(body);
      const page = await fixture.catalog.fetch(request("/all-docs/api/documents", undefined, credentials));
      expect(page.status).toBe(200); privateResponse(page);
      const metadata = await page.json() as LibraryPage;
      expect(metadata.items).toEqual([expect.objectContaining({ id: uploaded.id, title: "Needle title" })]);
      for (const suffix of ["/raw", "/download"]) {
        const response = await fixture.fetchPublic(new Request(uploaded.url + suffix));
        expect(response.status).toBe(200); expect(await response.text()).toBe(body);
      }
      const preview = await fixture.fetchPublic(new Request(uploaded.url));
      expect(preview.status).toBe(200); expect(await preview.text()).toContain('data-vh="runtime"');
      // Poll an observable persisted result; no fixed sleep is treated as extraction completion.
      await vi.waitFor(async () => {
        const result = await fixture.catalog.fetch(request("/all-docs/api/search", { version: 1, query, filter }, credentials));
        expect(result.status).toBe(200);
        const search = await result.json() as LibrarySearchResponse;
        expect(search.hits).toContainEqual(expect.objectContaining({ id: uploaded.id, matchCount: 3 }));
      }, { timeout: 10000, interval: 25 });
      const current = await (await fixture.catalog.fetch(request("/all-docs/api/documents", undefined, credentials))).json() as LibraryPage;
      const ref = { id: uploaded.id, version: current.items[0].version };
      const snippets = await fixture.catalog.fetch(request("/all-docs/api/snippets", { version: 1, generation: current.generation, query, refs: [ref] }, credentials));
      expect(snippets.status).toBe(200);
      const snippet = await snippets.json() as LibrarySnippetsResponse;
      expect(snippet.hits).toContainEqual(expect.objectContaining({ ...ref, matchCount: 3 }));
      expect(snippet.hits[0].snippet).not.toContain("private script");
      expect(snippet.remaining).toEqual([]);
      const deleted = await fixture.catalog.fetch(request("/all-docs/api/delete", { version: 1, items: [ref], confirmCount: 1, confirmation: "DELETE 1 documents" }, credentials));
      expect(deleted.status).toBe(200); expect(await deleted.json()).toEqual({ version: 1, outcomes: [{ id: uploaded.id, status: "deleted" }] });
      expect((await fixture.fetchPublic(new Request(uploaded.url + "/raw"))).status).toBe(404);
      const second = await fixture.upload("another needle", "second.txt");
      const bearerDelete = () => fixture.fetchPublic(new Request(publicOrigin + "/upload/" + second.id, { method: "DELETE", headers: { Authorization: "Bearer fixture-bearer" } }));
      const removed = await bearerDelete();
      expect(removed.status).toBe(204); expect(removed.headers.get("X-Docs-Delete-Result")).toBe("deleted");
      const missing = await bearerDelete();
      expect(missing.status).toBe(404); expect(missing.headers.get("X-Docs-Delete-Result")).toBe("not-found");
      await vi.waitFor(async () => {
        const result = await (await fixture.catalog.fetch(request("/all-docs/api/search", { version: 1, query, filter }, credentials))).json() as LibrarySearchResponse;
        expect(result.hits).toEqual([]);
      }, { timeout: 10000, interval: 25 });
      expect((await fixture.catalog.fetch(request("/all-docs/api/documents/" + uploaded.id + "/text?version=" + ref.version, undefined, credentials))).status).toBe(404);
      expect((await fixture.catalog.fetch(request("/all-docs/assets/search-worker.js"))).status).toBe(404);
    } finally { await fixture.dispose(); }
  }, 30_000);

  it("uses the same native maintenance lease for bounded backfill and exact retry", async () => {
    const fixture = await nativeHttp();
    try {
      const credentials = await fixture.login();
      await fixture.bucket.put("Retry001/fixture.txt", "retry target");
      const document = (await createDocuments(fixture.bucket as unknown as R2Bucket, publicOrigin).resolve("Retry001"))!;
      const ref = { id: document.summary.id, version: document.summary.version };
      await fixture.db.prepare("INSERT INTO index_meta(key,value,token,expires_at) VALUES ('maintenance-lease','',?,?)").bind("another-runner", Date.now() + 60000).run();
      for (const [path, payload] of [
        ["/all-docs/api/index/maintain", { version: 1, options: { documents: 0, textBytes: 0, listPages: 0, deadlineMs: 20000 } }],
        ["/all-docs/api/index/retry", { version: 1, refs: [ref] }],
      ] as const) {
        const response = await fixture.catalog.fetch(request(path, payload, credentials));
        expect(response.status).toBe(200); privateResponse(response);
        expect(await response.json()).toMatchObject({ version: 1, outcome: "busy" } satisfies Partial<MaintenanceReport>);
      }
      expect(await fixture.db.prepare("SELECT token FROM index_meta WHERE key='maintenance-lease'").first("token")).toBe("another-runner");
    } finally { await fixture.dispose(); }
  }, 30_000);
});

it("gives only catalog cron a fresh bounded invocation and retains its deferred lifetime", async () => {
  const fixture = await createLibraryFixture();
  try {
    const seen: LibraryDependencies[] = [];
    const maintain = vi.fn<LibraryIndex["maintain"]>().mockResolvedValue({ version: 1 } as MaintenanceReport);
    const handler = createWorker((deps) => { seen.push(deps); return { ...fixture.library, maintain }; });
    const common = { DOCS_BUCKET: fixture.bucket, LIBRARY_DB: fixture.db, PUBLIC_DOCS_ORIGIN: publicOrigin, CATALOG_ORIGIN: catalogOrigin };
    const publicEnv: PublicEnv = { ...common, APP_ROLE: "public", AUTH_TOKEN: "fixture-bearer" };
    const catalogEnv: CatalogEnv = { ...common, APP_ROLE: "catalog", ALL_DOCS_PASSWORD: password, CATALOG_SESSION_KEY: sessionKey };
    const deferred: Promise<unknown>[] = [];
    const context = { waitUntil(work: Promise<unknown>) { deferred.push(work); } };
    const controller = { scheduledTime: Date.now(), cron: "*/5 * * * *", noRetry() {} };
    handler.scheduled(controller, publicEnv, context);
    expect(seen).toHaveLength(0); expect(deferred).toHaveLength(0);
    handler.scheduled(controller, catalogEnv, context);
    handler.scheduled(controller, catalogEnv, context);
    await Promise.all(deferred);
    expect(maintain).toHaveBeenCalledWith({ documents: 12, textBytes: 33554432, listPages: 1, deadlineMs: 20000 });
    expect(seen).toHaveLength(2); expect(seen[0].budget).toMatchObject({ used: 0, remaining: 40 });
    expect(seen[0].budget).not.toBe(seen[1].budget);
    const forbidden = { ...publicEnv, get LIBRARY_DB(): D1Database { throw new Error("public reads cannot resolve D1"); } };
    for (const path of ["/", "/Missing1", "/Missing1/raw", "/all-docs"]) {
      const response = await worker.fetch(new Request(publicOrigin + path), forbidden, context);
      expect([200, 302, 404]).toContain(response.status);
    }
  } finally { await fixture.dispose(); }
}, 20_000);

it("passes the decorated write and its exact deferred promise through one invocation ledger", async () => {
  const fixture = await createLibraryFixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    await fixture.bucket.put("Deferred/fixture.txt", "needle");
    const summary = (await fixture.documents.resolve("Deferred"))!.summary;
    let captured!: LibraryDependencies;
    let deferred!: Promise<unknown>;
    const handler = createWorker((deps) => {
      captured = deps;
      return { ...fixture.library, documents: { ...deps.documents,
        async create() {
          await deps.db.prepare("SELECT 1").first();
          deferred = (async () => { await gate; await deps.db.prepare("SELECT 2").first(); })();
          deps.defer(deferred);
          return summary;
        },
        async remove() { return { status: "changed", deletedObjectCount: 0 }; },
      } };
    });
    const pending: Promise<unknown>[] = [];
    const context = { waitUntil(work: Promise<unknown>) { pending.push(work); } };
    const env: PublicEnv = { DOCS_BUCKET: fixture.bucket, LIBRARY_DB: fixture.db, AUTH_TOKEN: "fixture-bearer", APP_ROLE: "public", PUBLIC_DOCS_ORIGIN: publicOrigin, CATALOG_ORIGIN: catalogOrigin };
    const response = await handler.fetch(new Request(publicOrigin + "/upload", { method: "PUT", body: "payload", headers: { Authorization: "Bearer fixture-bearer" } }), env, context);
    expect(response.status).toBe(200);
    expect(pending).toEqual([deferred]);
    expect(captured.budget).toMatchObject({ used: 1, remaining: 39 });
    release(); await Promise.all(pending);
    expect(captured.budget).toMatchObject({ used: 2, remaining: 38 });
    const changed = await handler.fetch(new Request(publicOrigin + "/upload/Deferred", { method: "DELETE", headers: { Authorization: "Bearer fixture-bearer" } }), env, context);
    expect(changed.status).toBe(500);
    expect(changed.headers.get("X-Docs-Delete-Result")).toBeNull();
  } finally { release(); await fixture.dispose(); }
}, 20_000);
