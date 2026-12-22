import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { V86 } from "../src/vendor/v64/libv86.mjs";
import { IMAGE_FORMAT } from "../src/lib/artifact-url.ts";
import { openDiskFile } from "./node-file-reader.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const V64_DIR = resolve(ROOT, "src/vendor/v64");
const OUT_DIR = process.env.GUEST_OUT_DIR
  ? resolve(process.env.GUEST_OUT_DIR)
  : resolve(import.meta.dirname, "out");
// Mirrors the R2 keys: artifacts/<format>/manifest.json and so on.
const ARTIFACTS_DIR = resolve(OUT_DIR, "artifacts", IMAGE_FORMAT);
mkdirSync(ARTIFACTS_DIR, { recursive: true });

function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function sha256File(path) {
  const hash = createHash("sha256");
  hash.update(readFileSync(path));
  return hash.digest("hex");
}

function compressZstd(srcPath, dstPath) {
  try {
    execFileSync("zstd", ["-q", "-f", "-T0", "-19", srcPath, "-o", dstPath], {
      stdio: "inherit",
    });
  } catch {
    // Fallback: use zstd inside debian:stable-slim if zstd is not installed on host
    const srcName = srcPath.split("/").pop();
    const dstName = dstPath.split("/").pop();
    execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "-v",
        `${OUT_DIR}:/work`,
        "debian:stable-slim",
        "sh",
        "-c",
        `apt-get update -qq && apt-get install -y -qq zstd >/dev/null && zstd -q -f -T0 -9 /work/${srcName} -o /work/artifacts/${IMAGE_FORMAT}/${dstName}`,
      ],
      { stdio: "inherit" },
    );
  }
}

async function buildBaseSnapshot() {
  console.log("Booting headless v86 to capture base snapshot...");
  const t0 = Date.now();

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
    bzimage: { buffer: toArrayBuffer(readFileSync(resolve(OUT_DIR, "bzImage"))) },
    initrd: { buffer: toArrayBuffer(readFileSync(resolve(OUT_DIR, "initramfs.cpio.gz"))) },
    // Must match the app's disk backend. An in-memory disk would also embed a
    // full copy of the image in base.state.
    hda: { buffer: await openDiskFile(resolve(OUT_DIR, "rootfs.img")), async: true },
    cmdline: "console=ttyS0 root=/dev/sda ro quiet",
    uart1: true,
    uart2: true,
    uart3: true,
    net_device: { type: "virtio" },
    disable_speaker: true,
    autostart: true,
  });

  await new Promise((resolveReady, rejectReady) => {
    let line = "";
    const timeout = setTimeout(() => {
      rejectReady(new Error("Timed out waiting for LAB_READY on ttyS0"));
    }, 120_000);

    emulator.add_listener("serial0-output-byte", (byte) => {
      const ch = String.fromCharCode(byte);
      process.stdout.write(ch);
      if (ch === "\n") {
        if (line.includes("LAB_READY")) {
          clearTimeout(timeout);
          resolveReady();
        }
        line = "";
      } else {
        line += ch;
      }
    });
  });

  console.log(`\nLAB_READY reached in ${((Date.now() - t0) / 1000).toFixed(1)}s. Saving state...`);
  const stateBuffer = await emulator.save_state();
  const rawStatePath = resolve(OUT_DIR, "base.state");
  writeFileSync(rawStatePath, Buffer.from(stateBuffer));
  await emulator.stop();

  const zstStatePath = resolve(ARTIFACTS_DIR, "base.state.zst");
  compressZstd(rawStatePath, zstStatePath);

  const rootfsZstPath = resolve(ARTIFACTS_DIR, "rootfs.img.zst");
  compressZstd(resolve(OUT_DIR, "rootfs.img"), rootfsZstPath);

  const manifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    artifacts: {
      "base.state.zst": {
        bytes: statSync(zstStatePath).size,
        uncompressedBytes: stateBuffer.byteLength,
        sha256: sha256File(zstStatePath),
      },
      "rootfs.img.zst": {
        bytes: statSync(rootfsZstPath).size,
        uncompressedBytes: statSync(resolve(OUT_DIR, "rootfs.img")).size,
        sha256: sha256File(rootfsZstPath),
      },
    },
  };

  writeFileSync(resolve(ARTIFACTS_DIR, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log("Snapshot build complete:", manifest);
}

buildBaseSnapshot().catch((err) => {
  console.error(err);
  process.exit(1);
});
