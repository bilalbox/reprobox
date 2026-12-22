// In-memory OPFS + Web Locks for exercising src/lib/artifact-store.ts and the
// opfs-store worker. Supports partial writes, zero progress, quota refusal and
// simulated crashes (the filesystem freezes; no cleanup can run).

export class CrashError extends Error {
  constructor() {
    super("simulated crash");
  }
}

function notFound(name) {
  return new DOMException(`${name} not found`, "NotFoundError");
}

export class FakeOpfs {
  constructor() {
    this.faults = {
      maxWriteChunk: Infinity,
      zeroProgress: false,
      quotaBytes: Infinity,
      sizeDelta: 0,
      crash: null, // (op, file) => boolean
    };
    this.frozen = false;
    this.openHandles = 0;
    this.root = new FakeDir(this, "");
  }

  usedBytes(dir = this.root) {
    let total = 0;
    for (const child of dir.children.values()) {
      total += child.kind === "file" ? child.data.byteLength : this.usedBytes(child);
    }
    return total;
  }

  mutate(op, file) {
    if (this.frozen) throw new CrashError();
    if (this.faults.crash?.(op, file)) {
      this.frozen = true;
      throw new CrashError();
    }
  }

  restart() {
    this.frozen = false;
    this.faults.crash = null;
  }

  /** Paths of every file, for assertions. */
  paths(dir = this.root, prefix = "") {
    const out = [];
    for (const [name, child] of dir.children) {
      const p = prefix ? `${prefix}/${name}` : name;
      if (child.kind === "file") out.push(p);
      else out.push(...this.paths(child, p));
    }
    return out.sort();
  }
}

class FakeFile {
  constructor(fs, name, parent) {
    this.kind = "file";
    this.fs = fs;
    this.name = name;
    this.parent = parent;
    this.data = new Uint8Array(0);
  }

  async getFile() {
    const data = this.data.slice();
    return {
      size: data.byteLength,
      text: async () => new TextDecoder().decode(data),
      arrayBuffer: async () => data.buffer,
    };
  }

  async createSyncAccessHandle() {
    const fs = this.fs;
    const file = this;
    fs.openHandles++;
    let open = true;
    return {
      truncate(n) {
        fs.mutate("truncate", file);
        const next = new Uint8Array(n);
        next.set(file.data.subarray(0, n));
        file.data = next;
      },
      write(buf, { at = 0 } = {}) {
        fs.mutate("write", file);
        if (fs.faults.zeroProgress) return 0;
        const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        const n = Math.min(bytes.byteLength, fs.faults.maxWriteChunk);
        const end = at + n;
        const growth = Math.max(0, end - file.data.byteLength);
        if (fs.usedBytes() + growth > fs.faults.quotaBytes) {
          throw new DOMException("quota exceeded", "QuotaExceededError");
        }
        if (end > file.data.byteLength) {
          const next = new Uint8Array(end);
          next.set(file.data);
          file.data = next;
        }
        file.data.set(bytes.subarray(0, n), at);
        return n;
      },
      flush() {
        fs.mutate("flush", file);
      },
      getSize() {
        return file.data.byteLength + fs.faults.sizeDelta;
      },
      read() {
        return 0;
      },
      close() {
        if (open) fs.openHandles--;
        open = false;
      },
    };
  }

  async move(destDir, newName = this.name) {
    this.fs.mutate("move", this);
    this.parent.children.delete(this.name);
    this.name = newName;
    this.parent = destDir;
    destDir.children.set(newName, this);
  }
}

class FakeDir {
  constructor(fs, name) {
    this.kind = "directory";
    this.fs = fs;
    this.name = name;
    this.children = new Map();
  }

  async getDirectoryHandle(name, { create = false } = {}) {
    const existing = this.children.get(name);
    if (existing) {
      if (existing.kind !== "directory") throw new DOMException("type mismatch", "TypeMismatchError");
      return existing;
    }
    if (!create) throw notFound(name);
    this.fs.mutate("mkdir", null);
    const dir = new FakeDir(this.fs, name);
    this.children.set(name, dir);
    return dir;
  }

  async getFileHandle(name, { create = false } = {}) {
    const existing = this.children.get(name);
    if (existing) {
      if (existing.kind !== "file") throw new DOMException("type mismatch", "TypeMismatchError");
      return existing;
    }
    if (!create) throw notFound(name);
    this.fs.mutate("create", null);
    const file = new FakeFile(this.fs, name, this);
    this.children.set(name, file);
    return file;
  }

  async removeEntry(name, { recursive = false } = {}) {
    this.fs.mutate("remove", null);
    const child = this.children.get(name);
    if (!child) throw notFound(name);
    if (child.kind === "directory" && child.children.size && !recursive) {
      throw new DOMException("not empty", "InvalidModificationError");
    }
    this.children.delete(name);
  }

  async *entries() {
    for (const entry of [...this.children]) yield entry;
  }
}

/**
 * Web Locks subset: shared/exclusive per name, FIFO, `ifAvailable`. `log`
 * records grant order for the main store lock (every name without a "/").
 */
export class FakeLocks {
  constructor() {
    this.queues = new Map();
    this.log = [];
  }

  request(name, { mode, ifAvailable = false }, callback) {
    let queue = this.queues.get(name);
    if (!queue) this.queues.set(name, (queue = new LockQueue(name.includes("/") ? [] : this.log)));
    return queue.request(mode, ifAvailable, callback);
  }
}

class LockQueue {
  constructor(log) {
    this.active = { exclusive: false, shared: 0 };
    this.waiting = [];
    this.log = log;
  }

  request(mode, ifAvailable, callback) {
    return new Promise((resolve, reject) => {
      const busy = this.active.exclusive || this.waiting.length > 0 || (mode === "exclusive" && this.active.shared > 0);
      if (ifAvailable && busy) {
        Promise.resolve(null).then(callback).then(resolve, reject);
        return;
      }
      this.waiting.push({ mode, callback: () => callback({ mode }), resolve, reject });
      this.pump();
    });
  }

  pump() {
    while (this.waiting.length) {
      const next = this.waiting[0];
      const ok =
        next.mode === "exclusive"
          ? !this.active.exclusive && this.active.shared === 0
          : !this.active.exclusive;
      if (!ok) return;
      this.waiting.shift();
      if (next.mode === "exclusive") this.active.exclusive = true;
      else this.active.shared++;
      this.log.push(`grant ${next.mode}`);
      Promise.resolve()
        .then(next.callback)
        .then(next.resolve, next.reject)
        .finally(() => {
          if (next.mode === "exclusive") this.active.exclusive = false;
          else this.active.shared--;
          this.log.push(`release ${next.mode}`);
          this.pump();
        });
    }
  }
}

const WORKER_URL = new URL("../../src/workers/opfs-store.ts", import.meta.url);
let instance = 0;

/**
 * Imports a fresh opfs-store worker bound to `fs`, `locks` and `fetchImpl`.
 * `request(msg)` resolves after the handler finishes; `events` collects posts.
 */
export async function openOpfsWorker(t, { fs, locks, fetchImpl }) {
  const keys = ["self", "postMessage", "navigator", "fetch"];
  const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const events = [];
  const workerSelf = { onmessage: null };
  const define = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  t.after(() => {
    for (const k of keys) {
      if (saved[k]) Object.defineProperty(globalThis, k, saved[k]);
      else delete globalThis[k];
    }
  });
  define("self", workerSelf);
  define("postMessage", (m) => events.push(m));
  define("navigator", { storage: { getDirectory: async () => fs.root }, locks });
  define("fetch", fetchImpl);
  await import(`${WORKER_URL.href}?instance=${++instance}`);
  return {
    events,
    async request(message) {
      await workerSelf.onmessage({ data: message });
      return events.filter((e) => e.type !== "progress").at(-1);
    },
  };
}
