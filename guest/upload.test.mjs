import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { buildUploadFrame } from "../src/lib/upload-frame.ts";
import { uploadReadyCommand, waitForUploadReceiver } from "../src/lib/upload-ready.ts";
import { openDiskFile } from "./node-file-reader.mjs";
import { OUT_DIR } from "./vm-harness.mjs";
import { resolve } from "node:path";
import { V86 } from "../src/vendor/v64/libv86.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const V64_DIR = resolve(ROOT, "src/vendor/v64");
function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

test("TLS 01 uploads after restoring the base snapshot", { timeout: 45000 }, async (t) => {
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
    initial_state: { buffer: toArrayBuffer(readFileSync(resolve(OUT_DIR, "base.state"))) },
    uart1: true,
    uart2: true,
    uart3: true,
    net_device: { type: "virtio" },
    disable_speaker: true,
    autostart: true,
  });
  t.after(() => emulator.destroy());
  const ready = waitForUploadReceiver(emulator);
  await new Promise((resolve) => emulator.add_listener("emulator-started", resolve));
  await delay(150);
  emulator.serial0_send(`\nhostname nginx && ip addr replace 10.0.1.2/24 dev eth0 && ip link set eth0 up && ${uploadReadyCommand}\n`);
  assert.ok(await ready, "upload receiver did not enter raw mode");

  for (const asset of ["setup-nginx.sh", "setup-client.sh"]) {
    const data = readFileSync(resolve(ROOT, "scenarios/01-missing-intermediate/assets", asset));
    const path = `/tmp/challenge/${asset}`;
    const frame = buildUploadFrame(path, data);
    const ack = new Promise((resolve) => {
      let line = "";
      const receive = (byte) => {
        if (byte === 10) {
          if (line.startsWith("PROG ")) {
            line = "";
            return;
          }
          emulator.remove_listener("serial3-output-byte", receive);
          resolve(line.trim());
        } else {
          line += String.fromCharCode(byte);
        }
      };
      emulator.add_listener("serial3-output-byte", receive);
    });
    for (let i = 0; i < frame.length; i += 512) {
      emulator.serial_send_bytes(3, frame.subarray(i, i + 512));
      await delay(2);
    }
    assert.equal(await ack, `OK ${path} ${data.length}`);
  }
});
