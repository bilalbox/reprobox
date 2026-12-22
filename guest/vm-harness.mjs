// Shared helpers for headless guest tests. Not a test file itself.
// Restores the paired guest/out/rootfs.img + base.state with the same V86
// options as guest/build-snapshots.mjs, but via initial_state instead of a
// kernel/initrd boot.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { V86 } from "../src/vendor/v64/libv86.mjs";
import { openDiskFile } from "./node-file-reader.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const V64_DIR = resolve(ROOT, "src/vendor/v64");
export const OUT_DIR = process.env.GUEST_OUT_DIR
  ? resolve(process.env.GUEST_OUT_DIR)
  : resolve(import.meta.dirname, "out");

function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

export function requireImages() {
  const missing = ["rootfs.img", "base.state"].filter((f) => !existsSync(resolve(OUT_DIR, f)));
  if (missing.length) {
    throw new Error(
      `Missing guest image(s) ${missing.join(", ")} in ${OUT_DIR}. ` +
        "Build them with the commands in README.md, \"Guest tests and images\".",
    );
  }
}

let cachedImages = null;
export function loadImages() {
  requireImages();
  cachedImages ??= {
    state: readFileSync(resolve(OUT_DIR, "base.state")),
  };
  return cachedImages;
}

/** A fresh ArrayBuffer copy of base.state, as vm-node caches it for resets. */
export function stateArrayBuffer() {
  return toArrayBuffer(loadImages().state);
}

/**
 * Restores a fresh VM from the base snapshot and resolves once it is running.
 * The VM is destroyed when the test finishes.
 */
export async function restoreVm(t, { startTimeoutMs = 30_000 } = {}) {
  const images = loadImages();
  const emulator = new V86({
    wasm_path: resolve(V64_DIR, "v86.wasm"),
    cpu_type: "x86_64",
    acpi: true,
    graphics_adapter: "bochs_vga",
    audio_device: "none",
    vram_size: 2 * 1024 * 1024,
    memory_size: 384 * 1024 * 1024,
    bios: { buffer: toArrayBuffer(readFileSync(resolve(V64_DIR, "bios/seabios.bin"))) },
    vga_bios: { buffer: toArrayBuffer(readFileSync(resolve(V64_DIR, "bios/vgabios.bin"))) },
    hda: { buffer: await openDiskFile(resolve(OUT_DIR, "rootfs.img")), async: true },
    initial_state: { buffer: toArrayBuffer(images.state) },
    uart1: true,
    uart2: true,
    uart3: true,
    net_device: { type: "virtio" },
    disable_speaker: true,
    autostart: true,
  });
  let destroyed = false;
  const destroy = async () => {
    if (destroyed) return;
    destroyed = true;
    try {
      await Promise.race([emulator.destroy(), new Promise((r) => setTimeout(r, 5_000).unref())]);
    } catch {
      // ignore teardown failure
    }
  };
  t.after(destroy);
  await withTimeout(
    new Promise((r) => emulator.add_listener("emulator-started", r)),
    startTimeoutMs,
    "restore: emulator-started",
  );
  const console = new SerialConsole(emulator);
  t.after(() => console.dispose());
  return { emulator, console, destroy };
}

export function withTimeout(promise, ms, phase) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms: ${phase}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

let markerSeq = 0;

/**
 * Line-oriented view of ttyS0. Commands are wrapped with split printf markers
 * so the echoed input can never satisfy a completion match.
 */
export class SerialConsole {
  constructor(emulator) {
    this.emulator = emulator;
    this.lines = [];
    this.partial = "";
    this.waiters = new Set();
    this.listener = (byte) => {
      if (byte === 10) {
        // Drop CR and terminal control sequences such as bracketed-paste toggles.
        const line = this.partial
          .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
          .replace(/\r/g, "");
        this.partial = "";
        this.lines.push(line);
        for (const w of [...this.waiters]) w(line);
      } else {
        this.partial += String.fromCharCode(byte);
        if (this.partial.length > 65536) this.partial = "";
      }
    };
    emulator.add_listener("serial0-output-byte", this.listener);
  }

  dispose() {
    this.emulator.remove_listener("serial0-output-byte", this.listener);
    this.waiters.clear();
  }

  send(text) {
    this.emulator.serial0_send(text);
  }

  /** Resolves with the first complete output line matching `predicate`. */
  waitForLine(predicate, ms, phase) {
    let listener;
    const p = new Promise((resolve) => {
      listener = (line) => {
        const match = predicate(line);
        if (match) resolve(match === true ? line : match);
      };
      this.waiters.add(listener);
    });
    return withTimeout(p, ms, phase).finally(() => this.waiters.delete(listener));
  }

  /**
   * Runs `command` in the guest shell and returns its exit status and the
   * output lines printed between two markers.
   */
  async run(command, { timeoutMs = 15_000, phase = command } = {}) {
    const id = `${process.pid}x${++markerSeq}`;
    const begin = `RBX_BEGIN_${id}`;
    const end = new RegExp(`^RBX_END_${id}:(\\d+)$`);
    const collected = [];
    let started = false;
    const collector = (line) => {
      if (line === begin) {
        started = true;
        return;
      }
      if (started && !end.test(line)) collected.push(line);
    };
    this.waiters.add(collector);
    try {
      const done = this.waitForLine((line) => end.exec(line), timeoutMs, phase);
      // One line, so typed-ahead input is never echoed into the command output.
      const body = command.trimEnd();
      const sep = body.endsWith("&") ? " " : "; ";
      this.send(
        `printf '%s_%s\\n' RBX_BEGIN ${id}; { ${body}${sep}}; printf '%s_%s:%d\\n' RBX_END ${id} $?\n`,
      );
      const match = await done;
      return { status: Number(match[1]), output: collected };
    } finally {
      this.waiters.delete(collector);
    }
  }
}

/**
 * Sends one UPLD frame on ttyS3 and resolves with the PROG values seen and the
 * single final OK/ERR line. Rejects if a second final line arrives before
 * `settleMs` elapses after the first one.
 */
export async function sendUpload(emulator, frame, { timeoutMs = 30_000, chunk = 512, settleMs = 300 } = {}) {
  const progress = [];
  const finals = [];
  let line = "";
  let resolveFinal;
  const finalSeen = new Promise((r) => (resolveFinal = r));
  const receive = (byte) => {
    if (byte === 10) {
      const text = line.replace(/\r/g, "").trim();
      line = "";
      if (text.startsWith("PROG ")) progress.push(Number(text.slice(5)));
      else if (text.startsWith("OK ") || text.startsWith("ERR ")) {
        finals.push(text);
        resolveFinal();
      }
    } else {
      line += String.fromCharCode(byte);
    }
  };
  emulator.add_listener("serial3-output-byte", receive);
  try {
    for (let i = 0; i < frame.length; i += chunk) {
      emulator.serial_send_bytes(3, frame.subarray(i, i + chunk));
      await new Promise((r) => setTimeout(r, 2));
    }
    await withTimeout(finalSeen, timeoutMs, "upload final line");
    await new Promise((r) => setTimeout(r, settleMs));
  } finally {
    emulator.remove_listener("serial3-output-byte", receive);
  }
  if (finals.length !== 1) {
    throw new Error(`expected one final upload line, got ${JSON.stringify(finals)}`);
  }
  return { final: finals[0], progress };
}
