// Worker thread running one challenge VM. Speaks the subset of the vm-node
// worker protocol that provisionRun uses, plus a test-only `exec` request.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { PhaseOutputParser, renderPhaseCommand } from "../src/challenges/provision.ts";
import { joinShellCommands } from "../src/flex/interfaces.ts";
import { buildUploadFrame } from "../src/lib/upload-frame.ts";
import { uploadReadyCommand, waitForUploadReceiver } from "../src/lib/upload-ready.ts";
import { V86 } from "../src/vendor/v64/libv86.mjs";
import { openDiskFile } from "./node-file-reader.mjs";
import { OUT_DIR, SerialConsole, sendUpload } from "./vm-harness.mjs";

const { nodeId, bootstrap } = workerData;
const V64_DIR = resolve(import.meta.dirname, "../src/vendor/v64");

function readBuffer(path) {
  const b = readFileSync(path);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
}

const emit = (event) => parentPort.postMessage({ type: "event", event: { nodeId, ...event } });
const fault = (err) => emit({ type: "error", message: err instanceof Error ? err.message : String(err) });

const vm = new V86({
  wasm_path: resolve(V64_DIR, "v86.wasm"),
  cpu_type: "x86_64",
  acpi: true,
  graphics_adapter: "bochs_vga",
  audio_device: "none",
  vram_size: 2 * 1024 * 1024,
  memory_size: 384 * 1024 * 1024,
  bios: { buffer: readBuffer(resolve(V64_DIR, "bios/seabios.bin")) },
  vga_bios: { buffer: readBuffer(resolve(V64_DIR, "bios/vgabios.bin")) },
  hda: { buffer: await openDiskFile(resolve(OUT_DIR, "rootfs.img")), async: true },
  initial_state: { buffer: readBuffer(resolve(OUT_DIR, "base.state")) },
  uart1: true,
  uart2: true,
  uart3: true,
  net_device: { type: "virtio" },
  disable_speaker: true,
  autostart: true,
});

const parser = new PhaseOutputParser();
vm.add_listener("serial0-output-byte", (byte) => {
  const end = parser.push(byte);
  if (end) emit({ type: "phase-done", id: end.id, status: end.status });
});
vm.add_listener("net0-send", (frame) => {
  parentPort.postMessage({ type: "frame", frame: new Uint8Array(frame) });
});
const shell = new SerialConsole(vm);
let receiver = null;

vm.add_listener("emulator-started", () => {
  if (bootstrap.waitForUpload) receiver = waitForUploadReceiver(vm);
  const commands = [`hostname ${nodeId}`, ...bootstrap.initCommands];
  if (bootstrap.waitForUpload) commands.push(uploadReadyCommand);
  // Same settle delay as vm-node's flushBootstrap.
  setTimeout(() => {
    vm.serial0_send(`\n${renderPhaseCommand(bootstrap.ackId, joinShellCommands(commands))}\n`);
  }, 150);
});

async function upload({ transferId, path, data }) {
  if (!(await receiver)) throw new Error("upload receiver never became ready");
  const { final } = await sendUpload(vm, buildUploadFrame(path, new Uint8Array(data)));
  if (final.startsWith("OK ")) emit({ type: "upload-done", transferId, path, size: data.byteLength });
  else emit({ type: "upload-error", transferId, message: final });
}

parentPort.on("message", (msg) => {
  if (msg.type === "frame") {
    vm.bus.send("net0-receive", msg.frame);
  } else if (msg.type === "run-phase") {
    vm.serial0_send(`${renderPhaseCommand(msg.id, msg.command)}\n`);
  } else if (msg.type === "upload-file") {
    upload(msg).catch(fault);
  } else if (msg.type === "exec") {
    shell.run(msg.command, { timeoutMs: msg.timeoutMs }).then(
      (result) => parentPort.postMessage({ type: "exec-done", id: msg.id, ...result }),
      (err) => parentPort.postMessage({ type: "exec-done", id: msg.id, error: err.message }),
    );
  }
});
