import { caseFold } from "unicode-case-folding";

/** The wire prefix is the only buffered part of a folder. The same manifest describes
 * the ranges in the private object, whose first byte is the first byte of that JSON.
 */
interface Entry { path: string; type: string }
interface Manifest { version: 1; title: string; page: Entry; files: (Entry & { length: number })[] }

export class InvalidFolder extends Error {
  constructor(readonly status: 400 | 411 | 413 = 400) { super("Invalid page folder"); }
}

/** Validated, single-use upload. Only Documents may start the pack write, after
 * winning or verifying the permanent reservation for this pair of checksums.
 */
export interface FolderInput {
  html: Uint8Array;
  manifest: Manifest;
  pageHash: string;
  packHash: string;
  manifestLength: number;
  drainFiles(): Promise<void>;
  writePack(bucket: R2Bucket, key: string): Promise<void>;
}

function parseManifest(json: Uint8Array, filesLength: number): Manifest {
  let manifest: Manifest;
  try {
    manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(json));
  } catch { throw new InvalidFolder(); }
  if (manifest?.version !== 1 || typeof manifest.title !== "string" || !Array.isArray(manifest.files)) throw new InvalidFolder();
  if (manifest.files.length > 500) throw new InvalidFolder(413);
  const paths = new Set<string>();
  const encoder = new TextEncoder();
  for (const entry of [manifest.page, ...manifest.files]) {
    if (typeof entry?.path !== "string" || typeof entry.type !== "string"
      || !/^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+(?: *;[ -~]+)?$/.test(entry.type)
      || entry.type.trim() !== entry.type) throw new InvalidFolder();
    if (encoder.encode(entry.path).length > 512) throw new InvalidFolder(413);
    // Use the same canonical form on both sides of lookup. Never reinterpret an
    // uploaded path as a URL or a storage key, even if it contains percent escapes.
    entry.path = entry.path.normalize("NFC");
    const segments = entry.path.split("/");
    if (paths.has(entry.path) || /[\\\p{Cc}\p{Cs}]/u.test(entry.path)
      || segments.some((part) => !part || part.startsWith("."))
      || segments[0] === "raw" || segments[0] === "download") throw new InvalidFolder();
    paths.add(entry.path);
  }
  if (!/^text\/html(?:\s*;|$)/i.test(manifest.page.type)) throw new InvalidFolder();
  for (const file of manifest.files) {
    if (!Number.isSafeInteger(file.length) || file.length < 0 || file.length > filesLength) throw new InvalidFolder();
    filesLength -= file.length;
  }
  if (filesLength !== 0) throw new InvalidFolder();
  return manifest;
}

/** Validate the complete frame before the caller can reserve an ID or write any bytes. */
export async function readFolder(request: Request): Promise<FolderInput> {
  const headers = request.headers;
  function size(name: string, limit: number) {
    const value = headers.get(name);
    if (value === null && name === "Content-Length") throw new InvalidFolder(411);
    if (!value || !/^\d+$/.test(value)) throw new InvalidFolder();
    if (Number(value) > limit) throw new InvalidFolder(413);
    return Number(value);
  }
  function hash(name: string) {
    const value = headers.get(name);
    if (!value || !/^[0-9a-f]{64}$/i.test(value)) throw new InvalidFolder();
    return value.toLowerCase();
  }
  const length = size("Content-Length", 50 * 1024 * 1024);
  const pageLength = size("X-Page-Length", 8 * 1024 * 1024);
  const manifestLength = size("X-Manifest-Length", 256 * 1024);
  const pageHash = hash("X-Page-SHA256");
  const packHash = hash("X-Pack-SHA256");
  const body = request.body;
  if (!body || !manifestLength || pageLength + manifestLength > length
    || headers.get("Content-Type")?.toLowerCase() !== "application/octet-stream") throw new InvalidFolder();
  const reader = body.getReader({ mode: "byob" });
  // Read exactly to the two boundaries, even when a network chunk straddles them.
  async function take(size: number) {
    let buffer = new ArrayBuffer(size);
    let offset = 0;
    while (offset < size) {
      const chunk = await reader.read(new Uint8Array(buffer, offset));
      if (chunk.done) throw new InvalidFolder();
      buffer = chunk.value.buffer; // A BYOB read transfers ownership back through the returned view.
      offset += chunk.value.byteLength;
    }
    return new Uint8Array(buffer);
  }
  let html: Uint8Array, json: Uint8Array;
  try {
    html = await take(pageLength);
    json = await take(manifestLength);
  } finally { reader.releaseLock(); }
  const manifest = parseManifest(json, length - pageLength - manifestLength);
  return {
    html, manifest, pageHash, packHash, manifestLength,
    // A replay may need no storage writes. Still consume the bounded tail with
    // backpressure so a client writing a large body can read the final HTTP status.
    drainFiles: () => body.pipeTo(new WritableStream()),
    async writePack(bucket, key) {
      // R2 needs a known length and consumes concurrently with the producer. Hand the
      // remaining native request stream straight to the writer with backpressure.
      const { readable, writable } = new FixedLengthStream(length - pageLength);
      const pump = async () => {
        const writer = writable.getWriter();
        try { await writer.write(json); } finally { writer.releaseLock(); }
        await body.pipeTo(writable);
      };
      await Promise.all([bucket.put(key, readable, { sha256: packHash }), pump()]);
    },
  };
}

/** A byte range relative to one file. The pack offset never leaves the storage layer. */
export interface FolderFile {
  mime: string;
  sizeBytes: number;
  etag: string;
  uploadedAt: string;
  open(range?: { offset: number; length: number }): Promise<ReadableStream | null>;
}

/** Read only the manifest to locate a file. Pin its subsequent range read to the same
 * pack ETag so an overlapping identical upload can never shift the requested bytes.
 */
export async function resolveFolderFile(bucket: R2Bucket, key: string, manifestLength: number, path: string): Promise<FolderFile | "html" | null> {
  const pack = await bucket.get(key, { range: { offset: 0, length: manifestLength } });
  if (!pack) return null;
  const manifest = parseManifest(new Uint8Array(await pack.arrayBuffer()), pack.size - manifestLength);
  let nextOffset = manifestLength;
  const entries = [{ path: manifest.page.path }, ...manifest.files.map((file) => {
    const offset = nextOffset;
    nextOffset += file.length;
    return { ...file, offset };
  })];
  const name = path.normalize("NFC");
  let match = entries.find((entry) => entry.path === name);
  if (!match) {
    // Lowercasing depends on context (e.g. Greek final sigma). Fold both NFC names
    // only after exact lookup so distinct stored spellings remain addressable.
    const folded = caseFold(name);
    const candidates = entries.filter((entry) => caseFold(entry.path) === folded);
    if (candidates.length !== 1) return null;
    match = candidates[0];
  }
  if (!("offset" in match)) return "html";
  const { offset, length: sizeBytes } = match;
  return {
    mime: match.type, sizeBytes, uploadedAt: pack.uploaded.toISOString(),
    etag: `${pack.etag}-${offset}-${sizeBytes}`,
    async open(range) {
      // A zero-length R2 range can read the rest of the pack on some adapters.
      if (!sizeBytes) return new Response("").body;
      const result = await bucket.get(key, {
        onlyIf: { etagMatches: pack.etag },
        range: { offset: offset + (range?.offset ?? 0), length: range?.length ?? sizeBytes },
      });
      return result && "body" in result ? result.body : null;
    },
  };
}
