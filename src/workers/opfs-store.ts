import { decompress } from "fzstd";

export interface ArtifactEntry {
  bytes: number;
  uncompressedBytes: number;
  sha256: string;
}

export interface ArtifactManifest {
  version: number;
  generatedAt: string;
  artifacts: Record<string, ArtifactEntry>;
}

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

const OPFS_DIR = "net-jvm-lab-v1";

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

async function getLabDir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(OPFS_DIR, { create: true });
}

async function readStoredSha256(
  dir: FileSystemDirectoryHandle,
  targetName: string,
): Promise<string | null> {
  try {
    const shaHandle = await dir.getFileHandle(`${targetName}.sha256`);
    const file = await shaHandle.getFile();
    return (await file.text()).trim();
  } catch {
    return null;
  }
}

async function hasOpfsFile(
  dir: FileSystemDirectoryHandle,
  name: string,
): Promise<boolean> {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch {
    return false;
  }
}

function writeSyncOpfsFile(
  handle: FileSystemFileHandle,
  data: Uint8Array,
): Promise<void> {
  return (async () => {
    const sync = await handle.createSyncAccessHandle();
    try {
      sync.truncate(0);
      sync.write(data, { at: 0 });
      sync.flush();
    } finally {
      sync.close();
    }
  })();
}

async function downloadWithProgress(
  url: string,
  expectedBytes: number,
  onProgress: (loaded: number, total: number) => void,
): Promise<Uint8Array> {
  const res = await fetch(url);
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

async function syncArtifacts(manifestUrl = "/artifacts/manifest.json"): Promise<void> {
  const dir = await getLabDir();
  let manifest: ArtifactManifest;
  try {
    const res = await fetch(manifestUrl);
    if (!res.ok) {
      throw new Error(`Failed to load ${manifestUrl}: HTTP ${res.status}`);
    }
    manifest = (await res.json()) as ArtifactManifest;
  } catch (err) {
    // Offline fallback: if base.state and rootfs.img are already in OPFS, boot offline
    const hasState = await hasOpfsFile(dir, "base.state");
    const hasRootfs = await hasOpfsFile(dir, "rootfs.img");
    if (hasState && hasRootfs) {
      postMessage({
        type: "ready",
        cachedArtifacts: ["base.state", "rootfs.img"],
      } satisfies OpfsStoreEvent);
      return;
    }
    throw err;
  }

  const cached: string[] = [];

  for (const [key, meta] of Object.entries(manifest.artifacts)) {
    const targetName = key.endsWith(".zst") ? key.slice(0, -4) : key;

    postMessage({
      type: "progress",
      artifact: targetName,
      phase: "checking",
      loadedBytes: 0,
      totalBytes: meta.bytes,
    } satisfies OpfsStoreEvent);

    const existingSha = await readStoredSha256(dir, targetName);
    const exists = await hasOpfsFile(dir, targetName);

    if (exists && existingSha === meta.sha256) {
      cached.push(targetName);
      continue;
    }

    const compressed = await downloadWithProgress(
      `/artifacts/${key}`,
      meta.bytes,
      (loadedBytes, totalBytes) => {
        postMessage({
          type: "progress",
          artifact: targetName,
          phase: "downloading",
          loadedBytes,
          totalBytes,
        } satisfies OpfsStoreEvent);
      },
    );

    postMessage({
      type: "progress",
      artifact: targetName,
      phase: "verifying",
      loadedBytes: meta.bytes,
      totalBytes: meta.bytes,
    } satisfies OpfsStoreEvent);

    const digest = toHex(
      await crypto.subtle.digest("SHA-256", compressed.slice().buffer),
    );
    if (digest !== meta.sha256) {
      throw new Error(
        `SHA-256 mismatch for ${key}: expected ${meta.sha256}, got ${digest}`,
      );
    }

    postMessage({
      type: "progress",
      artifact: targetName,
      phase: "decompressing",
      loadedBytes: meta.bytes,
      totalBytes: meta.bytes,
    } satisfies OpfsStoreEvent);

    const raw = key.endsWith(".zst") ? decompress(compressed) : compressed;

    postMessage({
      type: "progress",
      artifact: targetName,
      phase: "persisting",
      loadedBytes: raw.byteLength,
      totalBytes: meta.uncompressedBytes || raw.byteLength,
    } satisfies OpfsStoreEvent);

    const fileHandle = await dir.getFileHandle(targetName, { create: true });
    await writeSyncOpfsFile(fileHandle, raw);

    const shaHandle = await dir.getFileHandle(`${targetName}.sha256`, {
      create: true,
    });
    await writeSyncOpfsFile(
      shaHandle,
      new TextEncoder().encode(meta.sha256),
    );

    cached.push(targetName);
  }

  postMessage({ type: "ready", cachedArtifacts: cached } satisfies OpfsStoreEvent);
}

async function clearArtifacts(): Promise<void> {
  const root = await navigator.storage.getDirectory();
  try {
    await root.removeEntry(OPFS_DIR, { recursive: true });
  } catch {
    // Ignore if already absent
  }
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
