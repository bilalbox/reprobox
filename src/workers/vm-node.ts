import { uploadReadyCommand, waitForUploadReceiver } from "../lib/upload-ready.ts";
import { V86 } from "../vendor/v64/libv86.mjs";
import { MAX_UPLOAD_BYTES, buildUploadFrame } from "../lib/upload-frame.ts";
import { SerialInputGate, joinShellCommands } from "../flex/interfaces.ts";
import { openActivePair, type LockManagerLike } from "../lib/artifact-store.ts";
import { PhaseOutputParser, renderPhaseCommand, type PhaseEnd } from "../challenges/provision.ts";
import {
  encodeTerminalInput,
  isKeyLogLine,
  terminalSizeLine,
  type TerminalSize,
} from "../lib/terminal.ts";

export interface NodeTelemetry {
  host: string;
  cpu: number;
  memUsedMb: number;
  memTotalMb: number;
  diskPct: number;
  uptimeS: number;
  ips: string;
}

export type VmNodeRequest =
  | {
      type: "boot";
      nodeId: string;
      hostname?: string;
      initCommands?: string[];
      waitForUpload?: boolean;
      /**
       * Challenge runs only: wrap the bootstrap line in a completion marker,
       * answer with `phase-done` for this id, and hold terminal input until
       * `release-input`.
       */
      ackId?: string;
      switchPort: MessagePort;
    }
  | { type: "serial0-input"; data: string }
  /** Terminal size in character cells; applied to the guest's ttyS0 now and after every boot/reset. */
  | { type: "resize"; rows: number; cols: number }
  /** Runs one marked shell command after the bootstrap; answers phase-done/phase-error. */
  | { type: "run-phase"; id: string; command: string; timeoutMs: number }
  /** Ends a challenge's setup: optionally clears the screen, then lets typed input through. */
  | { type: "release-input"; clearScreen: boolean }
  | { type: "reset"; initCommands?: string[] }
  | {
      type: "upload-file";
      transferId: string;
      path: string;
      data: ArrayBuffer;
    }
  | { type: "stop" };

export type VmNodeEvent =
  | { type: "booting"; nodeId: string }
  | { type: "ready"; nodeId: string; bootMs: number }
  | { type: "serial0"; nodeId: string; data: Uint8Array }
  | { type: "keylog"; nodeId: string; lines: string[] }
  | { type: "telemetry"; nodeId: string; telemetry: NodeTelemetry }
  | {
      type: "upload-progress";
      nodeId: string;
      transferId: string;
      received: number;
      total: number;
    }
  | {
      type: "upload-done";
      nodeId: string;
      transferId: string;
      path: string;
      size: number;
    }
  | {
      type: "upload-error";
      nodeId: string;
      transferId: string;
      message: string;
    }
  | { type: "phase-done"; nodeId: string; id: string; status: number }
  | { type: "phase-error"; nodeId: string; id: string; message: string }
  | { type: "error"; nodeId: string; message: string };

const UPLOAD_CHUNK = 512;
const UPLOAD_CHUNK_YIELD_MS = 2;
const UPLOAD_TIMEOUT_MS = 120_000;
const BOOTSTRAP_PHASE_TIMEOUT_MS = 60_000;

let nodeId = "node-1";
let emulator: InstanceType<typeof V86> | null = null;
let switchPort: MessagePort | null = null;
/** Snapshot on disk; read again for each reset rather than held in memory. */
let stateFile: File | null = null;
/** Queued once per boot/reset; flushed from emulator-started (also fires on restore). */
let pendingBootstrap: { hostname?: string; initCommands?: string[]; ackId?: string } | null = null;
let bootstrapTimer: ReturnType<typeof setTimeout> | null = null;
let bootstrapGeneration = 0;
let bootStartedAt = 0;
/**
 * Holds ttyS0 input until the current boot/reset bootstrap line is sent.
 * Starts closed: keystrokes typed while the images load are kept for the guest.
 */
const inputGate = new SerialInputGate();
inputGate.close();
/** Challenge nodes keep typed input held from boot until `release-input`. */
let holdInput = false;
/** True once this boot/reset's bootstrap line has been typed. */
let bootstrapSent = false;
/** Marked shell commands: at most one in flight, never before the bootstrap. */
const phaseParser = new PhaseOutputParser();
const phaseQueue: { id: string; command: string; timeoutMs: number }[] = [];
let activePhase: { id: string; timer: ReturnType<typeof setTimeout> } | null = null;
/** Bumped by reset so an in-flight upload stops sending bytes into the restored guest. */
let uploadAbortGeneration = 0;

let uploadReady: Promise<boolean> | undefined;
let uploadBusy = false;
let activeTransferId: string | null = null;
let activeTransferTotal = 0;
let uploadResolve: ((line: string) => void) | null = null;
let uploadReject: ((err: Error) => void) | null = null;
let s3Line = "";
/** Latest terminal size from the UI; re-sent after restores, which bring back the snapshot's size. */
let terminalSize: TerminalSize | null = null;

/** Types `data` on ttyS0 as UTF-8. */
function sendSerial0(vm: InstanceType<typeof V86> | null, data: string): void {
  vm?.serial_send_bytes(0, encodeTerminalInput(data));
}

/** Tells the guest's ttyS1 reader the terminal size (it runs stty on ttyS0). */
function sendTerminalSize(vm: InstanceType<typeof V86> | null): void {
  const line = terminalSize && terminalSizeLine(terminalSize);
  if (vm && line) vm.serial_send_bytes(1, line);
}


/**
 * v86 loads graphics plugins via importScripts() when available. Module
 * workers expose importScripts as a function that always throws, so the
 * plugin never falls through to dynamic import(). Pre-register the adapter
 * on globalThis so V86 skips the loader (see V86GraphicsAdapters).
 */
async function ensureBochsVgaAdapter(): Promise<void> {
  const root = globalThis as typeof globalThis & {
    V86GraphicsAdapters?: Record<string, unknown>;
  };
  const registry = (root.V86GraphicsAdapters ??= {});
  if (registry.bochs_vga) return;

  const url = new URL("/v64/v86-bochs-vga.js", self.location.href).href;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to load graphics adapter ${url}: HTTP ${res.status}`);
  }
  // Classic IIFE plugin — not an ES module.
  (0, eval)(await res.text());
  if (!registry.bochs_vga) {
    throw new Error('graphics adapter "bochs_vga" did not register after load');
  }
}

function handleSerial3Line(line: string): void {
  const trimmed = line.trim();
  if (!trimmed || !activeTransferId) return;

  if (trimmed.startsWith("PROG ")) {
    const received = Number(trimmed.slice(5).trim());
    if (Number.isFinite(received)) {
      postMessage({
        type: "upload-progress",
        nodeId,
        transferId: activeTransferId,
        received,
        total: activeTransferTotal,
      } satisfies VmNodeEvent);
    }
    return;
  }

  if (trimmed.startsWith("OK ") || trimmed.startsWith("ERR ")) {
    uploadResolve?.(trimmed);
    uploadResolve = null;
    uploadReject = null;
  }
}

function attachListeners(vm: InstanceType<typeof V86>): void {
  // Batch serial0 bytes for smooth xterm.js rendering
  let s0Buf: number[] = [];
  let s0Timer: ReturnType<typeof setTimeout> | null = null;

  const flushSerial0 = () => {
    s0Timer = null;
    if (s0Buf.length === 0) return;
    const chunk = new Uint8Array(s0Buf);
    s0Buf = [];
    postMessage({ type: "serial0", nodeId, data: chunk } satisfies VmNodeEvent, {
      transfer: [chunk.buffer],
    });
  };

  vm.add_listener("serial0-output-byte", (byte: number) => {
    // Tee: markers are detected here and still reach xterm unchanged.
    const end = phaseParser.push(byte);
    if (end) handlePhaseEnd(end);
    s0Buf.push(byte);
    if (s0Buf.length >= 512) {
      if (s0Timer) clearTimeout(s0Timer);
      flushSerial0();
    } else if (!s0Timer) {
      s0Timer = setTimeout(flushSerial0, 16);
    }
  });

  // Line-buffer serial1 for SSLKEYLOGFILE lines
  let s1Line = "";
  vm.add_listener("serial1-output-byte", (byte: number) => {
    const ch = String.fromCharCode(byte);
    if (ch === "\n") {
      const trimmed = s1Line.trim();
      s1Line = "";
      if (isKeyLogLine(trimmed)) {
        postMessage({ type: "keylog", nodeId, lines: [trimmed] } satisfies VmNodeEvent);
      }
    } else if (ch !== "\r") {
      s1Line += ch;
    }
  });

  // Line-buffer serial2 for JSON telemetry
  let s2Line = "";
  vm.add_listener("serial2-output-byte", (byte: number) => {
    const ch = String.fromCharCode(byte);
    if (ch === "\n") {
      const trimmed = s2Line.trim();
      s2Line = "";
      if (trimmed.startsWith("{")) {
        try {
          const telemetry = JSON.parse(trimmed) as NodeTelemetry;
          postMessage({ type: "telemetry", nodeId, telemetry } satisfies VmNodeEvent);
        } catch {
          // Ignore partial telemetry line on snapshot boundary
        }
      }
    } else if (ch !== "\r") {
      s2Line += ch;
    }
  });

  // Line-buffer serial3 for upload-recv acks
  s3Line = "";
  vm.add_listener("serial3-output-byte", (byte: number) => {
    const ch = String.fromCharCode(byte);
    if (ch === "\n") {
      const line = s3Line;
      s3Line = "";
      handleSerial3Line(line);
    } else if (ch !== "\r") {
      s3Line += ch;
      if (s3Line.length > 2048) s3Line = "";
    }
  });

  // Bridge virtio-net frames to L2 switch worker
  vm.add_listener("net0-send", (frame: Uint8Array) => {
    if (!switchPort) return;
    const copy = new Uint8Array(frame);
    switchPort.postMessage({ type: "frame", frame: copy }, [copy.buffer]);
  });

  vm.add_listener("emulator-error", (err: unknown) => {
    postMessage({
      type: "error",
      nodeId,
      message: err instanceof Error ? err.message : String(err),
    } satisfies VmNodeEvent);
  });
}

function startPhase(id: string, timeoutMs: number): void {
  const timer = setTimeout(() => {
    if (activePhase?.id !== id) return;
    activePhase = null;
    postMessage({
      type: "phase-error",
      nodeId,
      id,
      message: `no completion marker within ${Math.round(timeoutMs / 1000)}s`,
    } satisfies VmNodeEvent);
    pumpPhases();
  }, timeoutMs);
  activePhase = { id, timer };
}

function handlePhaseEnd(end: PhaseEnd): void {
  // Ignore markers from stale or unknown phases (e.g. scrollback replays).
  if (!activePhase || activePhase.id !== end.id) return;
  clearTimeout(activePhase.timer);
  activePhase = null;
  postMessage({ type: "phase-done", nodeId, id: end.id, status: end.status } satisfies VmNodeEvent);
  pumpPhases();
}

function pumpPhases(): void {
  if (!emulator || !bootstrapSent || activePhase) return;
  const next = phaseQueue.shift();
  if (!next) return;
  startPhase(next.id, next.timeoutMs);
  // Sent directly: typed input stays held behind the gate meanwhile.
  sendSerial0(emulator, `${renderPhaseCommand(next.id, next.command)}\n`);
}

function cancelPhases(reason: string): void {
  const canceled = [...(activePhase ? [activePhase.id] : []), ...phaseQueue.map((p) => p.id)];
  if (activePhase) clearTimeout(activePhase.timer);
  activePhase = null;
  phaseQueue.length = 0;
  phaseParser.reset();
  for (const id of canceled) {
    postMessage({ type: "phase-error", nodeId, id, message: reason } satisfies VmNodeEvent);
  }
}

function queueBootstrap(
  hostname: string | undefined,
  initCommands: string[] | undefined,
  ackId: string | undefined,
  { dropHeldInput }: { dropHeldInput: boolean },
): void {
  pendingBootstrap = { hostname, initCommands, ackId };
  bootstrapSent = false;
  // Invalidate any in-flight serial inject from a prior boot/reset.
  bootstrapGeneration++;
  // A reset starts a new guest: input typed for the old one is dropped. On
  // first boot the gate is already closed and keeps what was typed early.
  if (dropHeldInput) inputGate.close();
  if (bootstrapTimer) {
    clearTimeout(bootstrapTimer);
    bootstrapTimer = null;
  }
}

function flushBootstrap(vm: InstanceType<typeof V86>): void {
  const pending = pendingBootstrap;
  pendingBootstrap = null;
  if (!pending) return;
  const send = (data: string) => sendSerial0(vm, data);

  const cmds: string[] = [];
  if (pending.hostname) {
    cmds.push(`hostname ${pending.hostname}`);
  }
  if (pending.initCommands && pending.initCommands.length > 0) {
    cmds.push(...pending.initCommands);
  }
  const ackId = pending.ackId;
  if (cmds.length === 0 && !ackId) {
    bootstrapSent = true;
    if (!holdInput) inputGate.release(send);
    pumpPhases();
    return;
  }

  const gen = bootstrapGeneration;
  bootstrapTimer = setTimeout(() => {
    bootstrapTimer = null;
    if (gen !== bootstrapGeneration) return;
    const line = joinShellCommands(cmds);
    if (ackId) {
      // Challenge: the guest acknowledges completion; later phases queue behind it.
      startPhase(ackId, BOOTSTRAP_PHASE_TIMEOUT_MS);
      send(`\n${renderPhaseCommand(ackId, line)}\n`);
    } else {
      send(`\n${line}\n`);
    }
    bootstrapSent = true;
    if (!holdInput) inputGate.release(send);
    pumpPhases();
  }, 150);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendUploadChunks(vm: InstanceType<typeof V86>, frame: Uint8Array): Promise<void> {
  const generation = uploadAbortGeneration;
  for (let offset = 0; offset < frame.byteLength; offset += UPLOAD_CHUNK) {
    if (generation !== uploadAbortGeneration) {
      throw new Error("Upload canceled by snapshot reset");
    }
    const end = Math.min(offset + UPLOAD_CHUNK, frame.byteLength);
    vm.serial_send_bytes(3, frame.subarray(offset, end));
    if (end < frame.byteLength) {
      await sleep(UPLOAD_CHUNK_YIELD_MS);
    }
  }
}

async function uploadFile(
  transferId: string,
  path: string,
  data: ArrayBuffer,
): Promise<void> {
  if (!emulator) {
    postMessage({
      type: "upload-error",
      nodeId,
      transferId,
      message: "Node is not booted",
    } satisfies VmNodeEvent);
    return;
  }
  if (uploadBusy) {
    postMessage({
      type: "upload-error",
      nodeId,
      transferId,
      message: "Another upload is already in progress on this node",
    } satisfies VmNodeEvent);
    return;
  }

  const bytes = new Uint8Array(data);
  if (bytes.byteLength > MAX_UPLOAD_BYTES) {
    postMessage({
      type: "upload-error",
      nodeId,
      transferId,
      message: `File exceeds ${MAX_UPLOAD_BYTES} byte limit`,
    } satisfies VmNodeEvent);
    return;
  }

  let frame: Uint8Array;
  try {
    frame = buildUploadFrame(path, bytes);
  } catch (err) {
    postMessage({
      type: "upload-error",
      nodeId,
      transferId,
      message: err instanceof Error ? err.message : String(err),
    } satisfies VmNodeEvent);
    return;
  }

  uploadBusy = true;
  if (uploadReady && !(await uploadReady)) {
    uploadBusy = false;
    postMessage({
      type: "upload-error",
      nodeId,
      transferId,
      message: "Timed out waiting for the guest upload receiver",
    } satisfies VmNodeEvent);
    return;
  }
  activeTransferId = transferId;
  activeTransferTotal = bytes.byteLength;
  s3Line = "";

  const ackPromise = new Promise<string>((resolve, reject) => {
    uploadResolve = resolve;
    uploadReject = reject;
  });
  // A reset may reject the ack before it is awaited; the send loop reports it.
  ackPromise.catch(() => {});

  const timeout = setTimeout(() => {
    uploadReject?.(new Error("Upload timed out waiting for guest ack"));
    uploadResolve = null;
    uploadReject = null;
  }, UPLOAD_TIMEOUT_MS);

  try {
    postMessage({
      type: "upload-progress",
      nodeId,
      transferId,
      received: 0,
      total: bytes.byteLength,
    } satisfies VmNodeEvent);

    await sendUploadChunks(emulator, frame);
    const ack = await ackPromise;
    clearTimeout(timeout);

    if (ack.startsWith("OK ")) {
      const rest = ack.slice(3).trim();
      const space = rest.lastIndexOf(" ");
      const okPath = space >= 0 ? rest.slice(0, space) : rest;
      const size = space >= 0 ? Number(rest.slice(space + 1)) : bytes.byteLength;
      postMessage({
        type: "upload-done",
        nodeId,
        transferId,
        path: okPath,
        size: Number.isFinite(size) ? size : bytes.byteLength,
      } satisfies VmNodeEvent);
    } else if (ack.startsWith("ERR ")) {
      postMessage({
        type: "upload-error",
        nodeId,
        transferId,
        message: ack.slice(4).trim() || "Guest rejected upload",
      } satisfies VmNodeEvent);
    } else {
      postMessage({
        type: "upload-error",
        nodeId,
        transferId,
        message: `Unexpected guest ack: ${ack}`,
      } satisfies VmNodeEvent);
    }
  } catch (err) {
    clearTimeout(timeout);
    postMessage({
      type: "upload-error",
      nodeId,
      transferId,
      message: err instanceof Error ? err.message : String(err),
    } satisfies VmNodeEvent);
  } finally {
    uploadBusy = false;
    activeTransferId = null;
    activeTransferTotal = 0;
    uploadResolve = null;
    uploadReject = null;
  }
}

async function bootNode(msg: Extract<VmNodeRequest, { type: "boot" }>): Promise<void> {
  nodeId = msg.nodeId;
  switchPort = msg.switchPort;
  postMessage({ type: "booting", nodeId } satisfies VmNodeEvent);

  bootStartedAt = performance.now();
  // Both images come from one complete generation, which stays locked for the
  // life of this worker because the VM reads its disk from the file on demand.
  const [pair] = await Promise.all([
    openActivePair(
      await navigator.storage.getDirectory(),
      (navigator as Navigator & { locks?: LockManagerLike }).locks,
    ),
    ensureBochsVgaAdapter(),
  ]);
  stateFile = pair.state;
  const stateBuffer = await pair.state.arrayBuffer();

  // Queue before constructing the VM: initial_state restore fires emulator-started.
  holdInput = Boolean(msg.ackId);
  queueBootstrap(
    msg.hostname,
    msg.waitForUpload ? [...(msg.initCommands ?? []), uploadReadyCommand] : msg.initCommands,
    msg.ackId,
    { dropHeldInput: false },
  );

  const vm = new V86({
    wasm_path: "/v64/v86.wasm",
    cpu_type: "x86_64",
    acpi: true,
    graphics_adapter: "bochs_vga",
    graphics_adapter_path: "/v64/v86-bochs-vga.js",
    audio_device: "none",
    vram_size: 2 * 1024 * 1024,
    memory_size: 384 * 1024 * 1024,
    bios: { url: "/v64/bios/seabios.bin" },
    vga_bios: { url: "/v64/bios/vgabios.bin" },
    // Supported by the emulator but missing from its type declarations. Guest
    // writes go to a tmpfs overlay, so the image itself is never modified. The
    // snapshot must be saved with the same backend (guest/build-snapshots.mjs).
    hda: { buffer: pair.rootfs, async: true } as unknown as { buffer: ArrayBuffer },
    initial_state: { buffer: stateBuffer },
    uart1: true,
    uart2: true,
    uart3: true,
    net_device: { type: "virtio" },
    disable_speaker: true,
    autostart: true,
  });

  switchPort.onmessage = (ev: MessageEvent<{ type: "frame"; frame: Uint8Array }>) => {
    if (ev.data?.type === "frame" && emulator) {
      (
        emulator as unknown as { bus: { send(name: string, data: Uint8Array): void } }
      ).bus.send("net0-receive", ev.data.frame);
    }
  };

  attachListeners(vm);
  uploadReady = msg.waitForUpload ? waitForUploadReceiver(vm) : undefined;
  emulator = vm;

  // Fires on first start and again after restore_state()+run() — single flush site.
  vm.add_listener("emulator-started", () => {
    const bootMs = Math.round(performance.now() - bootStartedAt);
    postMessage({ type: "ready", nodeId, bootMs } satisfies VmNodeEvent);
    sendTerminalSize(vm);
    flushBootstrap(vm);
  });
}

async function resetNode(initCommands?: string[]): Promise<void> {
  if (!emulator || !stateFile) return;
  // Never let upload bytes race into the restored guest.
  uploadAbortGeneration++;
  uploadReject?.(new Error("Upload canceled by snapshot reset"));
  cancelPhases("canceled by snapshot reset");
  bootStartedAt = performance.now();
  // Queue before restore: restore_state()+run() re-fires emulator-started, which flushes.
  queueBootstrap(undefined, initCommands, undefined, { dropHeldInput: true });
  const state = await stateFile.arrayBuffer();
  if (!emulator) return; // stopped while reading
  await emulator.restore_state(state);
  emulator.run();
}

self.onmessage = async (event: MessageEvent<VmNodeRequest>) => {
  const msg = event.data;
  try {
    if (msg.type === "boot") {
      await bootNode(msg);
    } else if (msg.type === "serial0-input") {
      inputGate.submit(msg.data, (data) => sendSerial0(emulator, data));
    } else if (msg.type === "resize") {
      terminalSize = { rows: msg.rows, cols: msg.cols };
      sendTerminalSize(emulator);
    } else if (msg.type === "run-phase") {
      phaseQueue.push({ id: msg.id, command: msg.command, timeoutMs: msg.timeoutMs });
      pumpPhases();
    } else if (msg.type === "release-input") {
      holdInput = false;
      const send = (data: string) => sendSerial0(emulator, data);
      if (msg.clearScreen) send("clear\n");
      inputGate.release(send);
    } else if (msg.type === "reset") {
      await resetNode(msg.initCommands);
    } else if (msg.type === "upload-file") {
      await uploadFile(msg.transferId, msg.path, msg.data);
    } else if (msg.type === "stop") {
      cancelPhases("node stopped");
      await emulator?.stop();
      emulator = null;
      switchPort?.close();
      switchPort = null;
    }
  } catch (err) {
    postMessage({
      type: "error",
      nodeId,
      message: err instanceof Error ? err.message : String(err),
    } satisfies VmNodeEvent);
  }
};
