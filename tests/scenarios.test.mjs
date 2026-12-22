import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { validateProbe, validateRequires } from "../src/challenges/provision.ts";
import { MAX_UPLOAD_BYTES } from "../src/lib/upload-frame.ts";

const SCENARIOS_DIR = resolve(import.meta.dirname, "../scenarios");

function loadScenarios() {
  return readdirSync(SCENARIOS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(resolve(SCENARIOS_DIR, d.name, "scenario.json")))
    .map((d) => ({
      slug: d.name,
      manifest: JSON.parse(readFileSync(resolve(SCENARIOS_DIR, d.name, "scenario.json"), "utf8")),
      assetSize: (name) => {
        const path = resolve(SCENARIOS_DIR, d.name, "assets", name);
        return existsSync(path) ? statSync(path).size : undefined;
      },
    }));
}

/**
 * Returns a list of problems. Never includes flag hashes or answers in messages.
 * @param {{slug: string, manifest: any, assetSize: (name: string) => number | undefined}[]} scenarios
 */
function validateScenarios(scenarios) {
  const problems = [];
  const ids = new Set();
  for (const { slug, manifest: m, assetSize } of scenarios) {
    const where = slug;
    if (typeof m.id !== "string" || !m.id) problems.push(`${where}: missing id`);
    else if (ids.has(m.id)) problems.push(`${where}: duplicate scenario id`);
    else ids.add(m.id);

    if (typeof m.flagSha256 !== "string" || !/^[0-9a-f]{64}$/.test(m.flagSha256)) {
      problems.push(`${where}: flagSha256 must be 64 lowercase hex characters`);
    }

    const nodes = Array.isArray(m.nodes) ? m.nodes : [];
    if (nodes.length === 0) problems.push(`${where}: no nodes`);
    const nodeIds = new Set();
    for (const node of nodes) {
      if (nodeIds.has(node.id)) problems.push(`${where}: duplicate node id ${node.id}`);
      nodeIds.add(node.id);
      for (const p of validateRequires(node.requires)) problems.push(`${where}: ${node.id}: ${p}`);
      if (node.readiness !== undefined) {
        for (const p of validateProbe(node.readiness)) problems.push(`${where}: ${node.id}: ${p}`);
      }
      for (const upload of node.uploads ?? []) {
        const size = assetSize(upload.asset);
        if (size === undefined) problems.push(`${where}: missing asset ${upload.asset}`);
        else if (size > MAX_UPLOAD_BYTES) problems.push(`${where}: asset ${upload.asset} exceeds upload limit`);
        if (typeof upload.destPath !== "string" || !upload.destPath.startsWith("/") || upload.destPath.includes("..")) {
          problems.push(`${where}: invalid destPath for ${upload.asset}`);
        }
      }
    }

    const defaultNode = nodes.find((n) => n.id === m.defaultNodeId);
    if (!defaultNode) problems.push(`${where}: defaultNodeId is not a node`);
    else if (defaultNode.terminalLocked) problems.push(`${where}: default node is locked`);

    for (const link of m.links ?? []) {
      if (!nodeIds.has(link.from) || !nodeIds.has(link.to)) {
        problems.push(`${where}: link ${link.from} -> ${link.to} references an unknown node`);
      }
    }
  }
  return problems;
}

const VALID = {
  id: "x",
  flagSha256: "a".repeat(64),
  defaultNodeId: "client",
  nodes: [
    { id: "client", requires: ["curl"], uploads: [{ asset: "s.sh", destPath: "/tmp/s.sh" }] },
    { id: "server", requires: ["nginx"], terminalLocked: true },
  ],
  links: [{ from: "client", to: "server" }],
};

function fixture(manifest, sizes = { "s.sh": 10 }) {
  return { slug: "fixture", manifest, assetSize: (name) => sizes[name] };
}

test("bundled scenarios satisfy the manifest contract", () => {
  const scenarios = loadScenarios();
  assert.ok(scenarios.length >= 1, "no scenarios found");
  assert.deepEqual(validateScenarios(scenarios), []);
});

test("every scenario has an end-to-end guest test", () => {
  for (const { slug } of loadScenarios()) {
    const path = resolve(SCENARIOS_DIR, "../guest/challenges", `${slug}.test.mjs`);
    assert.ok(existsSync(path), `missing guest/challenges/${slug}.test.mjs`);
  }
});

test("the in-memory valid fixture passes", () => {
  assert.deepEqual(validateScenarios([fixture(VALID)]), []);
});

const NEGATIVE_CASES = [
  ["duplicate scenario id", () => [fixture(VALID), fixture(VALID)], /duplicate scenario id/],
  ["duplicate node id", () => [fixture({ ...VALID, nodes: [...VALID.nodes, { id: "client" }] })], /duplicate node id/],
  ["locked default node", () => [fixture({ ...VALID, defaultNodeId: "server" })], /default node is locked/],
  ["missing default node", () => [fixture({ ...VALID, defaultNodeId: "nope" })], /defaultNodeId/],
  ["dangling link", () => [fixture({ ...VALID, links: [{ from: "client", to: "ghost" }] })], /unknown node/],
  ["missing asset", () => [fixture(VALID, {})], /missing asset/],
  ["oversized asset", () => [fixture(VALID, { "s.sh": MAX_UPLOAD_BYTES + 1 })], /exceeds upload limit/],
  ["relative destPath", () => [fixture({ ...VALID, nodes: [{ id: "client", uploads: [{ asset: "s.sh", destPath: "tmp/s.sh" }] }], links: [] })], /invalid destPath/],
  ["undeclared requirements", () => [fixture({ ...VALID, nodes: [{ id: "client" }], links: [] })], /requires must be a non-empty array/],
  ["unsafe requirement name", () => [fixture({ ...VALID, nodes: [{ id: "client", requires: ["curl; reboot"] }], links: [] })], /invalid command name/],
  ["invalid readiness probe", () => [fixture({ ...VALID, nodes: [{ id: "client", requires: ["curl"], readiness: { kind: "tcp-listen", port: 0 } }], links: [] })], /port must be/],
  ["short flag hash", () => [fixture({ ...VALID, flagSha256: "abc" })], /flagSha256/],
  ["non-hex flag hash", () => [fixture({ ...VALID, flagSha256: "g".repeat(64) })], /flagSha256/],
];

for (const [name, build, pattern] of NEGATIVE_CASES) {
  test(`rejects ${name}`, () => {
    const problems = validateScenarios(build());
    assert.ok(problems.some((p) => pattern.test(p)), `expected ${pattern} in ${JSON.stringify(problems)}`);
  });
}
