import assert from "node:assert/strict";
import test from "node:test";
import { encodeTerminalInput, terminalSizeLine } from "../src/lib/terminal.ts";
import { restoreVm } from "./vm-harness.mjs";

const utf8 = (latin1Line) => Buffer.from(latin1Line, "latin1").toString("utf8");

test("guest terminal: editor, pager, TERM, locale and paste settings", { timeout: 60_000 }, async (t) => {
  const { console } = await restoreVm(t);
  console.send("\n");

  const env = await console.run("echo \"$TERM $LANG $EDITOR\"", { phase: "env" });
  assert.deepEqual(env.output, ["xterm-256color C.UTF-8 vi"]);

  const tools = await console.run("readlink -f \"$(command -v vi)\"; command -v less", { phase: "tools" });
  assert.equal(tools.status, 0, "vi and less are installed");
  assert.deepEqual(tools.output, ["/usr/bin/vim.tiny", "/usr/bin/less"]);

  const vi = await console.run("printf 'a\\nedited\\n.\\nwq\\n' | vi -es /tmp/vi.txt; cat /tmp/vi.txt", {
    phase: "vi edits a file",
  });
  assert.equal(vi.status, 0);
  assert.ok(vi.output.includes("edited"), JSON.stringify(vi.output));

  const tty = await console.run("stty -a | grep -o -- '-ixon'; bind -v | grep bracketed-paste", {
    phase: "tty settings",
  });
  assert.deepEqual(tty.output, ["-ixon", "set enable-bracketed-paste off"]);
});

test("guest terminal: UTF-8 input reaches the shell intact", { timeout: 60_000 }, async (t) => {
  const { emulator, console } = await restoreVm(t);
  console.send("\n");
  await console.run("true", { phase: "shell ready" });

  const line = console.waitForLine((l) => utf8(l) === "got héllo ✓ “q”", 15_000, "utf-8 echo");
  emulator.serial_send_bytes(0, encodeTerminalInput("echo got héllo ✓ “q”\n"));
  await line;
});

test("guest terminal: host size on ttyS1 resizes ttyS0 and signals the foreground job", { timeout: 60_000 }, async (t) => {
  const { emulator, console } = await restoreVm(t);
  console.send("\n");

  const initial = await console.run("stty size", { phase: "initial size" });
  assert.deepEqual(initial.output, ["24 80"], "a serial line starts at 80x24, not 0x0");

  let serial1 = "";
  emulator.add_listener("serial1-output-byte", (b) => (serial1 += String.fromCharCode(b)));

  // A foreground job sees SIGWINCH and the new size, as vi and less would.
  const job = console.run(
    "sh -c 'trap \"echo WINCH \\$(stty size); exit 0\" WINCH; sleep 20 & wait'",
    { phase: "SIGWINCH job", timeoutMs: 30_000 },
  );
  await new Promise((r) => setTimeout(r, 2_000));
  emulator.serial_send_bytes(1, terminalSizeLine({ rows: 40, cols: 132 }));
  const result = await job;
  assert.ok(result.output.includes("WINCH 40 132"), JSON.stringify(result.output));

  const after = await console.run("stty size", { phase: "resized" });
  assert.deepEqual(after.output, ["40 132"]);

  // Malformed lines are ignored.
  emulator.serial_send_bytes(1, new TextEncoder().encode("abc 10\n0x10 5\n"));
  const unchanged = await console.run("sleep 0.5; stty size", { phase: "ignored garbage" });
  assert.deepEqual(unchanged.output, ["40 132"]);

  assert.equal(serial1, "", "ttyS1 does not echo the size lines into the key log stream");
});
