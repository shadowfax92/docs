import { expect } from "vitest";
import { Miniflare } from "miniflare";
// @ts-expect-error Node-only proof consumes the exact production bundle emitted before npm test.
import { readFile } from "node:fs/promises";
import type { SessionResponse } from "./contracts";

export const publicOrigin = "https://docs.example";
export const catalogOrigin = "https://library.example";
export const password = "native disposable fixture password";
export const sessionKey = "native-disposable-fixture-signing-key-32-bytes";
export function request(path: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Request(catalogOrigin + path, { method: body === undefined ? "GET" : "POST",
    headers: { Origin: catalogOrigin, "Sec-Fetch-Site": "same-origin", "X-Docs-Catalog": "1", "Content-Type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

/** Two roles run the exact production bundle against the same disposable native D1/R2. These
 * checks exercise composition, auth, extraction and decorated writes together, without fake SQL.
 * Deployments, credentials and integration-owner scripts are never read or changed.
 */
export async function nativeHttp(migrate = true) {
  const script = await readFile(new URL("../.wrangler/build/index.js", (import.meta as { url: string }).url), "utf8");
  const common = { modules: true, script, compatibilityDate: "2024-12-01", r2Buckets: { DOCS_BUCKET: "http-docs" },
    d1Databases: { LIBRARY_DB: "http-library" } } as const;
  const origins = { PUBLIC_DOCS_ORIGIN: publicOrigin, CATALOG_ORIGIN: catalogOrigin, LIBRARY_SIZE_BUDGET_BYTES: "400000000" };
  const runtime = new Miniflare({ host: "127.0.0.1", port: 0, cf: false,
    workers: [
      { ...common, name: "public", bindings: { ...origins, APP_ROLE: "public", AUTH_TOKEN: "fixture-bearer" } },
      { ...common, name: "catalog", bindings: { ...origins, APP_ROLE: "catalog", ALL_DOCS_PASSWORD: password, CATALOG_SESSION_KEY: sessionKey } },
    ],
  });
  try {
    const db = await runtime.getD1Database("LIBRARY_DB", "catalog");
    const bucket = await runtime.getR2Bucket("DOCS_BUCKET", "public");
    if (migrate) {
      const sql: string = await readFile(new URL("../migrations/0001_library_index.sql", (import.meta as { url: string }).url), "utf8");
      await db.batch(sql.replace(/^\s*--.*$/gm, "").split(";").map((part) => part.trim()).filter(Boolean).map((sql) => db.prepare(sql)));
    }
    const handle = await runtime.getWorker("catalog");
    // Miniflare3 uses its own undici Request class. Cross the host/runtime seam with URL/bytes,
    // preserving known body length, rather than passing Node's incompatible Request instance.
    const init = async (input: Request) => {
      const body = input.body === null ? null : new Uint8Array(await input.arrayBuffer());
      const headers = Object.fromEntries(input.headers);
      // R2 requires a fixed-length native Request.body. The Miniflare dispatch bridge otherwise
      // turns these buffered fixture bytes into a chunked stream, unlike the CLI's real upload.
      if (body !== null) headers["Content-Length"] = String(body.byteLength);
      return { method: input.method, headers, ...(body === null ? {} : { body }) };
    };
    const catalog = { fetch: async (input: Request) => handle.fetch(input.url, await init(input)) as unknown as Promise<Response> };
    const fetchPublic = async (input: Request) => runtime.dispatchFetch(input.url, { ...await init(input), redirect: "manual" }) as unknown as Promise<Response>;
    const login = async () => {
      const response = await catalog.fetch(request("/all-docs/session", { password }));
      expect(response.status).toBe(200);
      const session = await response.json() as SessionResponse;
      return { Cookie: response.headers.get("Set-Cookie")!.split(";")[0], "X-CSRF-Token": session.csrfToken };
    };
    const upload = async (body: string, filename = "fixture.html") => {
      const response = await fetchPublic(new Request(publicOrigin + "/upload", { method: "PUT", body,
        headers: { Authorization: "Bearer fixture-bearer", "X-Filename": filename, "X-Doc-Name": "Needle title", "Content-Type": filename.endsWith("html") ? "text/html" : "text/plain" } }));
      expect(response.status).toBe(200);
      return await response.json() as { id: string; url: string };
    };
    return { runtime, db, bucket, catalog, fetchPublic, login, upload, dispose: () => runtime.dispose() };
  } catch (error) { await runtime.dispose(); throw error; }
}
