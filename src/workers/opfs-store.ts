import { decompress } from "fzstd";
import { MANIFEST_URL, artifactUrl } from "../lib/artifact-url.ts";
import {
  IMAGE_FILES,
  LEGACY_SIDECAR,
  LOCK_NAME,
  MANIFEST_KEYS,
  OFFLINE_NO_IMAGES,
  OPFS_DIR,
  cleanupGenerations,
  commitGeneration,
  findActiveGeneration,
  getLabDir,
  nextGenerationName,
  recordMatchesManifest,
  removeEntryQuietly,
  requireLocks,
  sha256Hex,
  validateManifest,
  writeFileFully,
  type ArtifactEntry,
  type ArtifactManifest,
  type ImageFile,
  type LockManagerLike,
  type RecordPayload,
} from "../lib/artifact-store.ts";

export type { ArtifactEntry, ArtifactManifest };

export type OpfsStoreRequest =
  | { type: "sync"; manifestUrl?: string }
  | { type: "clear" };

export type OpfsStoreEvent =
  | {
      type: "progress";
      artifact: string;
      phase: "checking" | "downloading" | "verifying" | "decompressing" | "persisting";
      loadedBytes: number;
      totalBytes: number;
    }
  | { type: "ready"; cachedArtifacts: string[] }
  | { type: "cleared" }
  | { type: "error"; message: string };

function locks(): LockManagerLike {
  return requireLocks((navigator as Navigator & { locks?: LockManagerLike }).locks);
}

async function downloadWithProgress(
  url: string,
  expectedBytes: number,
  cache: RequestCache,
  onProgress: (loaded: number, total: number) => void,
): Promise<Uint8Array> {
  const res = await fetch(url, { cache });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`);
  }
  const contentLength = Number(res.headers.get("content-length")) || expectedBytes;
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    onProgress(buf.byteLength, buf.byteLength);
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      loaded += value.byteLength;
      onProgress(loaded, contentLength);
    }
  }

  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function progress(
  artifact: string,
  phase: Extract<OpfsStoreEvent, { type: "progress" }>["phase"],
  loadedBytes: number,
  totalBytes: number,
): void {
  postMessage({ type: "progress", artifact, phase, loadedBytes, totalBytes } satisfies OpfsStoreEvent);
}

/**
 * Downloads one compressed image and verifies its digest. A mismatch is
 * retried once bypassing the HTTP cache; a persistent mismatch is fatal and
 * nothing is written.
 */
async function fetchVerified(key: string, meta: ArtifactEntry, target: string): Promise<Uint8Array> {
  const url = artifactUrl(key, meta.sha256);
  let digest = "";
  for (const cache of ["default", "reload"] as const) {
    const compressed = await downloadWithProgress(url, meta.bytes, cache, (loaded, total) =>
      progress(target, "downloading", loaded, total),
    );
    progress(target, "verifying", meta.bytes, meta.bytes);
    digest = await sha256Hex(compressed);
    if (digest === meta.sha256) return compressed;
  }
  throw new Error(`SHA-256 mismatch for ${key}: expected ${meta.sha256}, got ${digest}`);
}

/**
 * Moves legacy flat-layout images into a new generation when both sidecars
 * match this manifest and both raw lengths match. Returns false to re-fetch.
 */
async function promoteLegacy(
  labDir: FileSystemDirectoryHandle,
  manifest: ArtifactManifest,
): Promise<boolean> {
  const handles: Partial<Record<ImageFile, FileSystemFileHandle>> = {};
  for (const file of IMAGE_FILES) {
    const entry = manifest.artifacts[MANIFEST_KEYS[file]];
    try {
      const sidecar = await (await labDir.getFileHandle(LEGACY_SIDECAR(file))).getFile();
      if ((await sidecar.text()).trim() !== entry.sha256) return false;
      const handle = await labDir.getFileHandle(file);
      if ((await handle.getFile()).size !== entry.uncompressedBytes) return false;
      if (typeof (handle as FileSystemFileHandle & { move?: unknown }).move !== "function") return false;
      handles[file] = handle;
    } catch {
      return false;
    }
  }
  const { name, sequence } = await nextGenerationName(labDir);
  const dir = await labDir.getDirectoryHandle(name, { create: true });
  try {
    for (const file of IMAGE_FILES) {
      await (handles[file] as FileSystemFileHandle & {
        move(dest: FileSystemDirectoryHandle): Promise<void>;
      }).move(dir);
    }
    await commitGeneration(labDir, name, payloadFor(manifest, sequence));
  } catch {
    await removeEntryQuietly(labDir, name);
    return false;
  }
  for (const file of IMAGE_FILES) await removeEntryQuietly(labDir, LEGACY_SIDECAR(file));
  return true;
}

function payloadFor(manifest: ArtifactManifest, sequence: number): RecordPayload {
  const files = {} as RecordPayload["files"];
  for (const file of IMAGE_FILES) {
    const entry = manifest.artifacts[MANIFEST_KEYS[file]];
    files[file] = { sha256: entry.sha256, bytes: entry.uncompressedBytes };
  }
  return { format: 1, sequence, files };
}

/** Superseded legacy flat-layout files (only our known names). */
async function removeLegacy(labDir: FileSystemDirectoryHandle): Promise<void> {
  for (const file of IMAGE_FILES) {
    await removeEntryQuietly(labDir, file);
    await removeEntryQuietly(labDir, LEGACY_SIDECAR(file));
  }
}

const READY = { type: "ready", cachedArtifacts: [...IMAGE_FILES] } satisfies OpfsStoreEvent;

async function syncArtifacts(manifestUrl = MANIFEST_URL): Promise<void> {
  const root = await navigator.storage.getDirectory();
  await locks().request(LOCK_NAME, { mode: "exclusive" }, async () => {
    const labDir = await getLabDir(root, true);

    let manifest: ArtifactManifest;
    try {
      // The manifest URL is stable and mutable: always revalidate it.
      const res = await fetch(manifestUrl, { cache: "no-cache" });
      if (!res.ok) {
        throw new Error(`Failed to load ${manifestUrl}: HTTP ${res.status}`);
      }
      manifest = validateManifest(await res.json());
    } catch (err) {
      // Offline fallback uses the same validation as boot: a complete generation only.
      if (await findActiveGeneration(labDir)) {
        postMessage(READY);
        return;
      }
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`${OFFLINE_NO_IMAGES} (${reason})`);
    }

    for (const file of IMAGE_FILES) {
      progress(file, "checking", 0, manifest.artifacts[MANIFEST_KEYS[file]].bytes);
    }

    const active = await findActiveGeneration(labDir);
    if (active && recordMatchesManifest(active.record, manifest)) {
      await cleanupGenerations(labDir, [active.name]);
      postMessage(READY);
      return;
    }

    if (!active && (await promoteLegacy(labDir, manifest))) {
      const promoted = await findActiveGeneration(labDir);
      await cleanupGenerations(labDir, promoted ? [promoted.name] : []);
      postMessage(READY);
      return;
    }

    // Stage both images in a fresh directory; the previous generation stays usable.
    const { name, sequence } = await nextGenerationName(labDir);
    const staging = await labDir.getDirectoryHandle(name, { create: true });
    try {
      for (const file of IMAGE_FILES) {
        const key = MANIFEST_KEYS[file];
        const meta = manifest.artifacts[key];
        const compressed = await fetchVerified(key, meta, file);
        progress(file, "decompressing", meta.bytes, meta.bytes);
        const raw = decompress(compressed);
        if (raw.byteLength !== meta.uncompressedBytes) {
          throw new Error(
            `Decompressed ${key} is ${raw.byteLength} bytes, expected ${meta.uncompressedBytes}`,
          );
        }
        progress(file, "persisting", raw.byteLength, meta.uncompressedBytes);
        await writeFileFully(await staging.getFileHandle(file, { create: true }), raw);
      }
      await commitGeneration(labDir, name, payloadFor(manifest, sequence));
    } catch (err) {
      // Clean only this attempt (e.g. on quota failure); never the last usable pair.
      await removeEntryQuietly(labDir, name);
      throw err;
    }

    await cleanupGenerations(labDir, [name]);
    await removeLegacy(labDir);
    postMessage(READY);
  });
}

async function clearArtifacts(): Promise<void> {
  const root = await navigator.storage.getDirectory();
  await locks().request(LOCK_NAME, { mode: "exclusive" }, async () => {
    try {
      await root.removeEntry(OPFS_DIR, { recursive: true });
    } catch {
      // Ignore if already absent
    }
  });
  postMessage({ type: "cleared" } satisfies OpfsStoreEvent);
}

self.onmessage = async (event: MessageEvent<OpfsStoreRequest>) => {
  try {
    if (event.data.type === "sync") {
      await syncArtifacts(event.data.manifestUrl);
    } else if (event.data.type === "clear") {
      await clearArtifacts();
    }
  } catch (err) {
    postMessage({
      type: "error",
      message: err instanceof Error ? err.message : String(err),
    } satisfies OpfsStoreEvent);
  }
};
