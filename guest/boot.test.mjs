import assert from "node:assert/strict";
import test from "node:test";
import { restoreVm } from "./vm-harness.mjs";

test("restored base snapshot runs real shell commands", { timeout: 60_000 }, async (t) => {
  const { console } = await restoreVm(t);
  // Wake the shell after restore; then run commands with split markers.
  console.send("\n");

  const kernel = await console.run("uname -m", { phase: "uname" });
  assert.equal(kernel.status, 0, "uname exit status");
  assert.deepEqual(kernel.output, ["x86_64"]);

  const arithmetic = await console.run("echo $((6 * 7))", { phase: "arithmetic" });
  assert.deepEqual(arithmetic.output, ["42"], "shell evaluated the expression");

  const failing = await console.run("false", { phase: "nonzero exit" });
  assert.equal(failing.status, 1, "nonzero exit status is reported");
});
