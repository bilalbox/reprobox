import assert from "node:assert/strict";
import test from "node:test";
import { confirmWorkspaceExit } from "../src/lib/workspace-exit.ts";

const EMPTY = {
  activeChallenge: false,
  layoutNodes: 0,
  vms: 0,
  pendingUploads: 0,
  captureFrames: 0,
  captureKeys: 0,
};

function recorder(answer) {
  const prompts = [];
  return {
    prompts,
    confirm: (message) => {
      prompts.push(message);
      return answer;
    },
  };
}

test("same mode is a no-op and never prompts", () => {
  for (const mode of ["challenges", "sandbox"]) {
    const r = recorder(true);
    assert.equal(confirmWorkspaceExit(mode, mode, { ...EMPTY, vms: 3 }, r.confirm), false);
    assert.equal(r.prompts.length, 0);
  }
});

test("empty workspace switches in both directions without prompting", () => {
  for (const [from, to] of [["challenges", "sandbox"], ["sandbox", "challenges"]]) {
    const r = recorder(false);
    assert.equal(confirmWorkspaceExit(from, to, EMPTY, r.confirm), true);
    assert.equal(r.prompts.length, 0, "scenario picker / empty sandbox");
  }
});

const LIVE_CASES = [
  ["active challenge before boot", { activeChallenge: true }],
  ["switch only", { layoutNodes: 1 }],
  ["booting VM", { vms: 1 }],
  ["pending upload", { pendingUploads: 1 }],
  ["capture left after last VM deletion", { captureFrames: 5 }],
  ["keys only", { captureKeys: 1 }],
];

for (const [name, patch] of LIVE_CASES) {
  test(`${name}: asks once; cancel keeps, accept proceeds`, () => {
    const cancel = recorder(false);
    assert.equal(confirmWorkspaceExit("sandbox", "challenges", { ...EMPTY, ...patch }, cancel.confirm), false);
    assert.equal(cancel.prompts.length, 1);

    const accept = recorder(true);
    assert.equal(confirmWorkspaceExit("challenges", "sandbox", { ...EMPTY, ...patch }, accept.confirm), true);
    assert.equal(accept.prompts.length, 1);
  });
}

test("prompt names the destination and what is discarded", () => {
  const r = recorder(false);
  confirmWorkspaceExit("challenges", "sandbox", { ...EMPTY, vms: 1 }, r.confirm);
  const [message] = r.prompts;
  assert.match(message, /Sandbox/);
  assert.match(message, /nodes/);
  assert.match(message, /files uploaded/);
  assert.match(message, /capture/);
});

test("canceled transition followed by acceptance yields exactly one accepted transition", () => {
  const answers = [false, true];
  let prompts = 0;
  let accepted = 0;
  const live = { ...EMPTY, layoutNodes: 2, vms: 1 };
  for (let i = 0; i < 2; i++) {
    if (confirmWorkspaceExit("sandbox", "challenges", live, () => (prompts++, answers[i]))) accepted++;
  }
  assert.equal(prompts, 2);
  assert.equal(accepted, 1);
});
