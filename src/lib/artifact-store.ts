// OPFS storage for the paired VM images, shared by the sync worker and every
// VM worker.
//
// Layout under the origin-private root:
//   net-jvm-lab-v2/                      <- one directory per IMAGE_FORMAT
//     gen-<seq>-<nonce>/base.state
//     gen-<seq>-<nonce>/rootfs.img
//     gen-<seq>-<nonce>/complete.json   <- written last; makes the pair visible
//
// A generation is usable only when its completion record parses, its checksum
// matches, and both files have exactly the recorded raw sizes. Size checks
// detect truncation; they do not prove arbitrary raw content integrity (the
// compressed SHA-256 was verified before decompression).

import { IMAGE_FORMAT, isSha256Hex } from "./artifact-url.ts";

export const OPFS_DIR = `net-jvm-lab-${IMAGE_FORMAT}`;
/** Caches of earlier image formats, which this app cannot boot. */
export const OBSOLETE_OPFS_DIRS = ["net-jvm-lab-v1"];
export const LOCK_NAME = "net-jvm-lab-artifacts";
export const RECORD_NAME = "complete.json";
export const RECORD_FORMAT = 1;
export const GENERATION_PREFIX = "gen-";
/** Complete generations kept: the active one plus one previous. */
export const RETAINED_GENERATIONS = 2;

export const IMAGE_FILES = ["base.state", "rootfs.img"] as const;
export type ImageFile = (typeof IMAGE_FILES)[number];
export const MANIFEST_KEYS: Record<ImageFile, string> = {
  "base.state": "base.state.zst",
  "rootfs.img": "rootfs.img.zst",
};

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

export interface RecordPayload {
  format: number;
  sequence: number;
  files: Record<ImageFile, { sha256: string; bytes: number }>;
}

export interface GenerationRecord extends RecordPayload {
  checksum: string;
}

export interface ActiveGeneration {
  name: string;
  dir: FileSystemDirectoryHandle;
  record: GenerationRecord;
}

// --- Minimal structural types so tests can supply an in-memory OPFS ----------

export interface LockManagerLike {
  request<T>(
    name: string,
    options: { mode: "shared" | "exclusive"; ifAvailable?: boolean },
    /** Receives null when `ifAvailable` is set and the lock is held elsewhere. */
    callback: (lock: unknown) => Promise<T>,
  ): Promise<T>;
}

function isPositiveSafeInt(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}

/** Validates the two required entries, digest syntax and lengths. */
export function validateManifest(value: unknown): ArtifactManifest {
  if (!value || typeof value !== "object") throw new Error("Artifact manifest is not an object");
  const m = value as Partial<ArtifactManifest>;
  if (!m.artifacts || typeof m.artifacts !== "object") {
    throw new Error("Artifact manifest has no artifacts");
  }
  for (const file of IMAGE_FILES) {
    const key = MANIFEST_KEYS[file];
    const entry = m.artifacts[key] as Partial<ArtifactEntry> | undefined;
    if (!entry) throw new Error(`Artifact manifest is missing ${key}`);
    if (!isSha256Hex(entry.sha256)) throw new Error(`Artifact manifest has an invalid SHA-256 for ${key}`);
    if (!isPositiveSafeInt(entry.bytes) || !isPositiveSafeInt(entry.uncompressedBytes)) {
      throw new Error(`Artifact manifest has invalid lengths for ${key}`);
    }
  }
  return m as ArtifactManifest;
}

export function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return toHex(await crypto.subtle.digest("SHA-256", copy.buffer));
}

function canonicalPayload(p: RecordPayload): string {
  return JSON.stringify({
    format: p.format,
    sequence: p.sequence,
    files: {
      "base.state": { sha256: p.files["base.state"].sha256, bytes: p.files["base.state"].bytes },
      "rootfs.img": { sha256: p.files["rootfs.img"].sha256, bytes: p.files["rootfs.img"].bytes },
    },
  });
}

export async function buildRecord(payload: RecordPayload): Promise<GenerationRecord> {
  const checksum = await sha256Hex(new TextEncoder().encode(canonicalPayload(payload)));
  return { ...payload, checksum };
}

/** Parses and checks a record; null for anything incomplete or malformed. */
export async function parseRecord(text: string): Promise<GenerationRecord | null> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const r = value as Partial<GenerationRecord>;
  if (!r || r.format !== RECORD_FORMAT || !Number.isSafeInteger(r.sequence)) return null;
  if (!r.files || typeof r.checksum !== "string") return null;
  for (const file of IMAGE_FILES) {
    const f = r.files[file];
    if (!f || !isSha256Hex(f.sha256) || !isPositiveSafeInt(f.bytes)) return null;
  }
  const expected = await buildRecord(r as RecordPayload);
  return expected.checksum === r.checksum ? (r as GenerationRecord) : null;
}

/**
 * Writes all of `data` through a sync access handle, looping until the
 * returned counts cover the buffer, then flushes and checks the size.
 * The handle is always closed.
 */
export async function writeFileFully(handle: FileSystemFileHandle, data: Uint8Array): Promise<void> {
  const sync = await handle.createSyncAccessHandle();
  try {
    sync.truncate(0);
    let offset = 0;
    while (offset < data.byteLength) {
      const written = sync.write(data.subarray(offset), { at: offset });
      if (!Number.isFinite(written) || written <= 0) {
        throw new Error(`OPFS write made no progress at byte ${offset} of ${data.byteLength}`);
      }
      offset += written;
    }
    sync.flush();
    const size = sync.getSize();
    if (size !== data.byteLength) {
      throw new Error(`OPFS wrote ${size} bytes, expected ${data.byteLength}`);
    }
  } finally {
    sync.close();
  }
}

async function fileSize(dir: FileSystemDirectoryHandle, name: string): Promise<number | null> {
  try {
    const handle = await dir.getFileHandle(name);
    return (await handle.getFile()).size;
  } catch {
    return null;
  }
}

async function readText(dir: FileSystemDirectoryHandle, name: string): Promise<string | null> {
  try {
    const handle = await dir.getFileHandle(name);
    return await (await handle.getFile()).text();
  } catch {
    return null;
  }
}

/** Generation directories by name, highest sequence first. Ignores anything unrecognized. */
export async function listGenerationNames(labDir: FileSystemDirectoryHandle): Promise<string[]> {
  const names: string[] = [];
  for await (const [name, handle] of labDir.entries()) {
    if (handle.kind === "directory" && parseSequence(name) !== null) names.push(name);
  }
  return names.sort((a, b) => (parseSequence(b) ?? 0) - (parseSequence(a) ?? 0) || (a < b ? 1 : -1));
}

export function parseSequence(name: string): number | null {
  const m = name.match(/^gen-(\d{1,15})-[0-9a-z]+$/);
  return m ? Number(m[1]) : null;
}

/** Full validation of one generation directory: record, checksum and raw sizes. */
export async function validateGeneration(
  labDir: FileSystemDirectoryHandle,
  name: string,
): Promise<ActiveGeneration | null> {
  let dir: FileSystemDirectoryHandle;
  try {
    dir = await labDir.getDirectoryHandle(name);
  } catch {
    return null;
  }
  const text = await readText(dir, RECORD_NAME);
  if (text === null) return null;
  const record = await parseRecord(text);
  if (!record || record.sequence !== parseSequence(name)) return null;
  for (const file of IMAGE_FILES) {
    if ((await fileSize(dir, file)) !== record.files[file].bytes) return null;
  }
  return { name, dir, record };
}

/** The newest complete generation, or null. Sync readiness and boot use the same check. */
export async function findActiveGeneration(
  labDir: FileSystemDirectoryHandle,
): Promise<ActiveGeneration | null> {
  for (const name of await listGenerationNames(labDir)) {
    const gen = await validateGeneration(labDir, name);
    if (gen) return gen;
  }
  return null;
}

export function requireLocks(locks: LockManagerLike | undefined): LockManagerLike {
  if (!locks || typeof locks.request !== "function") {
    throw new Error(
      "This browser does not support the Web Locks API, which is required to share VM images safely between tabs.",
    );
  }
  return locks;
}

export async function getLabDir(
  root: FileSystemDirectoryHandle,
  create: boolean,
): Promise<FileSystemDirectoryHandle> {
  return root.getDirectoryHandle(OPFS_DIR, { create });
}

export const OFFLINE_NO_IMAGES =
  "No verified VM images are cached in this browser. Reconnect to the network to download them.";

/** Held shared by every VM reading a generation; cleanup skips generations in use. */
export function generationLockName(generation: string): string {
  return `${LOCK_NAME}/${generation}`;
}

export interface ActivePair {
  state: File;
  rootfs: File;
  sequence: number;
  /** Lets cleanup remove this generation. A terminated worker releases it implicitly. */
  release(): void;
}

/** Takes the shared lock on a generation and keeps it until the returned function is called. */
function holdGeneration(locks: LockManagerLike, generation: string): Promise<() => void> {
  return new Promise((resolve, reject) => {
    locks
      .request(generationLockName(generation), { mode: "shared" }, () =>
        new Promise<void>((release) => resolve(release)),
      )
      .catch(reject);
  });
}

/**
 * Opens both images of the newest complete generation under the shared lock,
 * so a concurrent sync or cleanup cannot mix releases. The images stay on disk:
 * VMs read them on demand, so the generation remains locked until `release()`.
 */
export async function openActivePair(
  root: FileSystemDirectoryHandle,
  lockManager: LockManagerLike | undefined,
): Promise<ActivePair> {
  const locks = requireLocks(lockManager);
  return locks.request(LOCK_NAME, { mode: "shared" }, async () => {
    let labDir: FileSystemDirectoryHandle;
    try {
      labDir = await getLabDir(root, false);
    } catch {
      throw new Error(OFFLINE_NO_IMAGES);
    }
    const gen = await findActiveGeneration(labDir);
    if (!gen) throw new Error(OFFLINE_NO_IMAGES);
    const release = await holdGeneration(locks, gen.name);
    try {
      const [state, rootfs] = await Promise.all(
        IMAGE_FILES.map(async (file) => (await gen.dir.getFileHandle(file)).getFile()),
      );
      if (state.size !== gen.record.files["base.state"].bytes || rootfs.size !== gen.record.files["rootfs.img"].bytes) {
        throw new Error("Cached VM images changed while reading; reload to retry.");
      }
      return { state, rootfs, sequence: gen.record.sequence, release };
    } catch (err) {
      release();
      throw err;
    }
  });
}

export function recordMatchesManifest(record: RecordPayload, manifest: ArtifactManifest): boolean {
  return IMAGE_FILES.every((file) => {
    const entry = manifest.artifacts[MANIFEST_KEYS[file]];
    return (
      entry !== undefined &&
      record.files[file].sha256 === entry.sha256 &&
      record.files[file].bytes === entry.uncompressedBytes
    );
  });
}

function nonce(): string {
  return Math.random().toString(36).slice(2, 10) || "0";
}

export async function nextGenerationName(labDir: FileSystemDirectoryHandle): Promise<{ name: string; sequence: number }> {
  let max = 0;
  for (const name of await listGenerationNames(labDir)) max = Math.max(max, parseSequence(name) ?? 0);
  const sequence = max + 1;
  return { name: `${GENERATION_PREFIX}${String(sequence).padStart(6, "0")}-${nonce()}`, sequence };
}

/**
 * Writes the completion record last, then rereads and validates the whole
 * generation. Throws if the generation is not complete afterwards.
 */
export async function commitGeneration(
  labDir: FileSystemDirectoryHandle,
  name: string,
  payload: RecordPayload,
): Promise<ActiveGeneration> {
  const dir = await labDir.getDirectoryHandle(name);
  const record = await buildRecord(payload);
  const handle = await dir.getFileHandle(RECORD_NAME, { create: true });
  await writeFileFully(handle, new TextEncoder().encode(JSON.stringify(record)));
  const committed = await validateGeneration(labDir, name);
  if (!committed) throw new Error("Cached VM image generation failed validation after commit");
  return committed;
}

export async function removeEntryQuietly(dir: FileSystemDirectoryHandle, name: string): Promise<void> {
  try {
    await dir.removeEntry(name, { recursive: true });
  } catch {
    // Already gone or locked by a reader in another context.
  }
}

/** Removes a generation unless a VM in any tab still reads it; returns whether it is gone. */
export async function removeGenerationIfUnused(
  labDir: FileSystemDirectoryHandle,
  locks: LockManagerLike,
  name: string,
): Promise<boolean> {
  return locks.request(generationLockName(name), { mode: "exclusive", ifAvailable: true }, async (lock) => {
    if (!lock) return false;
    await removeEntryQuietly(labDir, name);
    return true;
  });
}

/**
 * Removes abandoned staging directories and complete generations beyond the
 * retention limit. Generations in use are left for a later sync. Only our own
 * `gen-*` names are touched. Call under the exclusive lock.
 */
export async function cleanupGenerations(
  labDir: FileSystemDirectoryHandle,
  locks: LockManagerLike,
  keep: readonly string[],
): Promise<void> {
  let complete = 0;
  for (const name of await listGenerationNames(labDir)) {
    if (keep.includes(name)) {
      complete++;
      continue;
    }
    const valid = await validateGeneration(labDir, name);
    if (valid && complete < RETAINED_GENERATIONS) {
      complete++;
      continue;
    }
    await removeGenerationIfUnused(labDir, locks, name);
  }
}
