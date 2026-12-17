import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { buildUploadFrame } from "../src/lib/upload-frame.ts";
import { uploadReadyCommand, waitForUploadReceiver } from "../src/lib/upload-ready.ts";
import { restoreVm, sendUpload } from "./vm-harness.mjs";

const DIR = "/tmp/rbx-replace";
const enc = (s) => new TextEncoder().encode(s);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

function corrupt(frame) {
  const bad = frame.slice();
  bad[bad.length - 1] ^= 0xff;
  return bad;
}

async function guestSha(console, path) {
  const r = await console.run(`sha256sum ${path} | cut -d' ' -f1`, { phase: `sha256 ${path}` });
  return r.status === 0 ? r.output.at(-1) : null;
}

async function guestMode(console, path) {
  const r = await console.run(`stat -c %a ${path}`, { phase: `mode ${path}` });
  return r.output.at(-1);
}

async function leakedTemps(console) {
  const r = await console.run(`find ${DIR} -name '.upld-*' | wc -l`, { phase: "temp files" });
  return Number(r.output.at(-1));
}

async function openReceiver(t) {
  const vm = await restoreVm(t);
  const ready = waitForUploadReceiver(vm.emulator);
  vm.console.send(`\n${uploadReadyCommand}\n`);
  assert.ok(await ready, "upload receiver did not enter raw mode");
  const setup = await vm.console.run(`rm -rf ${DIR} && mkdir -p ${DIR}`, { phase: "setup dir" });
  assert.equal(setup.status, 0);
  return vm;
}

test("a corrupt replacement leaves the original file intact", { timeout: 90_000 }, async (t) => {
  const { emulator, console } = await openReceiver(t);
  const target = `${DIR}/config.txt`;
  const original = enc("ORIGINAL-CONTENT\n");
  await console.run(`printf 'ORIGINAL-CONTENT\\n' > ${target}`, { phase: "write original" });
  assert.equal(await guestSha(console, target), sha(original));

  const replacement = enc("REPLACEMENT-CONTENT\n");
  const failed = await sendUpload(emulator, corrupt(buildUploadFrame(target, replacement)));
  assert.equal(failed.final, "ERR crc mismatch");
  assert.equal(await guestSha(console, target), sha(original), "original content survives CRC failure");
  assert.equal(await leakedTemps(console), 0, "no staging file left after CRC failure");

  // A valid frame right after the corrupt one is aligned and succeeds.
  const ok = await sendUpload(emulator, buildUploadFrame(target, replacement));
  assert.equal(ok.final, `OK ${target} ${replacement.length}`);
  assert.equal(await guestSha(console, target), sha(replacement));
});

test("replacement policy: new, empty, executable, read-only and rejected destinations", { timeout: 120_000 }, async (t) => {
  const { emulator, console } = await openReceiver(t);

  // New file in a new directory gets 0644.
  const fresh = `${DIR}/new/file.bin`;
  const payload = Uint8Array.from({ length: 200_000 }, (_, i) => (i * 31) & 0xff);
  const created = await sendUpload(emulator, buildUploadFrame(fresh, payload));
  assert.equal(created.final, `OK ${fresh} ${payload.length}`);
  assert.ok(created.progress.length >= 2, "progress reported for a multi-chunk file");
  assert.deepEqual(created.progress, [...created.progress].sort((a, b) => a - b), "progress is monotonic");
  assert.equal(created.progress.at(-1), payload.length);
  assert.equal(await guestSha(console, fresh), sha(payload));
  assert.equal(await guestMode(console, fresh), "644");

  // Zero-byte payload.
  const empty = `${DIR}/empty`;
  assert.equal((await sendUpload(emulator, buildUploadFrame(empty, new Uint8Array()))).final, `OK ${empty} 0`);
  assert.equal((await console.run(`stat -c %s ${empty}`)).output.at(-1), "0");

  // Existing executable keeps its mode after replacement.
  const exe = `${DIR}/run.sh`;
  await console.run(`printf '#!/bin/sh\\necho old\\n' > ${exe} && chmod 755 ${exe}`, { phase: "write exe" });
  const script = enc("#!/bin/sh\necho new\n");
  assert.equal((await sendUpload(emulator, buildUploadFrame(exe, script))).final, `OK ${exe} ${script.length}`);
  assert.equal(await guestMode(console, exe), "755");
  assert.deepEqual((await console.run(exe, { phase: "run replaced exe" })).output, ["new"]);

  // Read-only regular file is replaced and stays read-only.
  const ro = `${DIR}/readonly.conf`;
  await console.run(`printf 'ro\\n' > ${ro} && chmod 444 ${ro}`, { phase: "write read-only" });
  const roNew = enc("ro-new\n");
  assert.equal((await sendUpload(emulator, buildUploadFrame(ro, roNew))).final, `OK ${ro} ${roNew.length}`);
  assert.equal(await guestMode(console, ro), "444");
  assert.equal(await guestSha(console, ro), sha(roNew));

  // Symlink destinations are rejected and the link target is untouched.
  const linkTarget = `${DIR}/real.txt`;
  const link = `${DIR}/link.txt`;
  await console.run(`printf 'real\\n' > ${linkTarget} && ln -s ${linkTarget} ${link}`, { phase: "make symlink" });
  assert.equal((await sendUpload(emulator, buildUploadFrame(link, enc("evil\n")))).final, "ERR destination is a symlink");
  assert.equal(await guestSha(console, linkTarget), sha(enc("real\n")));
  assert.equal((await console.run(`test -L ${link}`)).status, 0, "symlink still a symlink");

  // Directory destination is rejected.
  const dir = `${DIR}/adir`;
  await console.run(`mkdir -p ${dir}`);
  assert.equal(
    (await sendUpload(emulator, buildUploadFrame(dir, enc("x")))).final,
    "ERR destination is not a regular file",
  );

  assert.equal(await leakedTemps(console), 0, "no staging files leaked on handled errors");

  // The stream is still aligned: a valid transfer succeeds right after the rejects.
  const after = enc("after\n");
  assert.equal((await sendUpload(emulator, buildUploadFrame(empty, after))).final, `OK ${empty} ${after.length}`);
});
