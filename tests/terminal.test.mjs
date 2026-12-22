import assert from "node:assert/strict";
import test from "node:test";
import { encodeTerminalInput, isKeyLogLine, terminalSizeLine } from "../src/lib/terminal.ts";

const decode = (bytes) => new TextDecoder().decode(bytes);

test("terminal input is sent as UTF-8, not truncated UTF-16 code units", () => {
  assert.deepEqual([...encodeTerminalInput("a✓")], [0x61, 0xe2, 0x9c, 0x93]);
  // U+2713 & 0xff would be 0x13 (XOFF), which froze the guest terminal.
  assert.ok(!encodeTerminalInput("✓ “quoted” ’").includes(0x13));
  assert.equal(decode(encodeTerminalInput("héllo")), "héllo");
});

test("terminal size line is '<rows> <cols>\\n' and rejects unusable sizes", () => {
  assert.equal(decode(terminalSizeLine({ rows: 40, cols: 132 })), "40 132\n");
  for (const size of [
    { rows: 0, cols: 80 },
    { rows: 24, cols: 0 },
    { rows: 24.5, cols: 80 },
    { rows: Number.NaN, cols: 80 },
    { rows: 1000, cols: 80 },
  ]) {
    assert.equal(terminalSizeLine(size), null, JSON.stringify(size));
  }
});

test("key log filter keeps NSS key log lines and drops anything else", () => {
  const random = "ab".repeat(32);
  assert.ok(isKeyLogLine(`CLIENT_RANDOM ${random} ${"cd".repeat(48)}`));
  assert.ok(isKeyLogLine(`CLIENT_HANDSHAKE_TRAFFIC_SECRET ${random} ${"ef".repeat(32)}`));
  // An older guest image echoes the terminal size line back on ttyS1.
  assert.ok(!isKeyLogLine("40 132"));
  assert.ok(!isKeyLogLine(""));
  assert.ok(!isKeyLogLine(`CLIENT_RANDOM ${random.slice(2)} ${"cd".repeat(48)}`));
});
