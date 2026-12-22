// Challenge run coordinator and the guest-shell completion markers it relies on.
//
// Pure, erasable TypeScript: imported by the vm-node worker, App.tsx and
// directly by Node tests. Only `import type` from worker modules.
import type { VmNodeEvent, VmNodeRequest } from "../workers/vm-node.ts";
import { renderInterfaceCommand } from "../flex/interfaces.ts";
import { ifaceForVlan } from "../flex/segments.ts";
import type { ChallengeNodeSpec, ChallengeReadinessProbe } from "./types.ts";

// --- Shell completion markers ---------------------------------------------------

const END_TAG = "RBX_END";
const ID_PATTERN = /^[A-Za-z0-9-]{1,96}$/;
const END_LINE = /^RBX_END_([A-Za-z0-9-]{1,96}):(\d{1,3})$/;
const MAX_LINE = 4096;

export interface PhaseEnd {
  id: string;
  status: number;
}

/** Stable marker ID for one phase of one node in one run. */
export function phaseId(runId: number, nodeId: string, phase: string, seq: number): string {
  const id = `r${runId}-${nodeId}-${phase}-${seq}`.replace(/[^A-Za-z0-9-]/g, "");
  if (!ID_PATTERN.test(id)) throw new Error(`Invalid phase id ${id}`);
  return id;
}

/**
 * One shell line that runs `command` and then prints `RBX_END_<id>:<status>`
 * on its own line. The format string splits tag and id, so the echoed command
 * can never contain the completed marker.
 */
export function renderPhaseCommand(id: string, command: string): string {
  if (!ID_PATTERN.test(id)) throw new Error(`Invalid phase id ${id}`);
  const body = command.trim() || "true";
  const grouped = /&\s*$/.test(body) ? `{ ${body} }` : `{ ${body}; }`;
  return `${grouped}; printf '\\n%s_%s:%d\\n' ${END_TAG} ${id} $?`;
}

/** Strips terminal escapes and CR, then trims. */
export function normalizeSerialLine(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "") // OSC
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "") // CSI (incl. bracketed paste)
    .replace(/\x1b[@-Z\\-_]/g, "") // other two-byte escapes
    .replace(/\r/g, "")
    .trim();
}

export function parseEndLine(line: string): PhaseEnd | null {
  const m = END_LINE.exec(normalizeSerialLine(line));
  return m ? { id: m[1], status: Number(m[2]) } : null;
}

/** Line-buffers serial0 bytes across arbitrary chunk boundaries. */
export class PhaseOutputParser {
  private line = "";

  /** Feeds one byte; returns a marker when it completes a matching line. */
  push(byte: number): PhaseEnd | null {
    if (byte === 10) {
      const line = this.line;
      this.line = "";
      return parseEndLine(line);
    }
    this.line += String.fromCharCode(byte);
    if (this.line.length > MAX_LINE) this.line = this.line.slice(-256);
    return null;
  }

  feed(bytes: Iterable<number>): PhaseEnd[] {
    const out: PhaseEnd[] = [];
    for (const b of bytes) {
      const end = this.push(b);
      if (end) out.push(end);
    }
    return out;
  }

  reset(): void {
    this.line = "";
  }
}

// --- Readiness probes -----------------------------------------------------------

export const DEFAULT_PROBE_DEADLINE_MS = 30_000;
const LOOPBACK_URL = /^http:\/\/127\.0\.0\.1(?::\d{1,5})?\/[A-Za-z0-9._/-]*$/;
const SAFE_BODY = /^[A-Za-z0-9 ._-]{1,64}$/;

export function validateProbe(probe: unknown): string[] {
  const problems: string[] = [];
  if (!probe || typeof probe !== "object") return ["probe must be an object"];
  const p = probe as Record<string, unknown>;
  if (p.deadlineMs !== undefined && (!Number.isInteger(p.deadlineMs) || (p.deadlineMs as number) < 1000 || (p.deadlineMs as number) > 600_000)) {
    problems.push("deadlineMs must be an integer between 1000 and 600000");
  }
  if (p.kind === "tcp-listen") {
    if (!Number.isInteger(p.port) || (p.port as number) < 1 || (p.port as number) > 65535) problems.push("port must be 1-65535");
  } else if (p.kind === "http") {
    if (typeof p.url !== "string" || !LOOPBACK_URL.test(p.url)) problems.push("url must be a plain http://127.0.0.1 URL");
    if (typeof p.expectBody !== "string" || !SAFE_BODY.test(p.expectBody)) problems.push("expectBody must be short plain text");
  } else {
    problems.push(`unknown probe kind ${String(p.kind)}`);
  }
  return problems;
}

function probeCheck(probe: ChallengeReadinessProbe): string {
  if (probe.kind === "tcp-listen") {
    return `ss -Hltn 'sport = :${probe.port}' | grep -q LISTEN`;
  }
  return `curl -fsS --max-time 3 ${probe.url} 2>/dev/null | grep -qx '${probe.expectBody}'`;
}

export function probeDeadlineMs(probe: ChallengeReadinessProbe): number {
  return probe.deadlineMs ?? DEFAULT_PROBE_DEADLINE_MS;
}

/**
 * Polls inside the guest for at most the probe deadline. The loop runs in a
 * subshell so `exit` never reaches the login shell.
 */
export function renderProbeCommand(probe: ChallengeReadinessProbe): string {
  const problems = validateProbe(probe);
  if (problems.length) throw new Error(`Invalid readiness probe: ${problems.join("; ")}`);
  const seconds = Math.ceil(probeDeadlineMs(probe) / 1000);
  return (
    `( end=$(( $(date +%s) + ${seconds} )); ` +
    `while [ "$(date +%s)" -lt "$end" ]; do ${probeCheck(probe)} && exit 0; sleep 1; done; exit 1 )`
  );
}

export function describeProbe(probe: ChallengeReadinessProbe): string {
  return probe.kind === "tcp-listen" ? `port ${probe.port} listening` : `${probe.url} answering`;
}

// --- Image requirements ---------------------------------------------------------

const COMMAND_NAME = /^[a-z0-9][a-z0-9._+-]{0,31}$/;
/** Keeps positions well below the shell's own 126+ exit statuses. */
const MAX_REQUIRES = 32;

export function validateRequires(requires: unknown): string[] {
  if (!Array.isArray(requires) || requires.length === 0) return ["requires must be a non-empty array"];
  const problems: string[] = [];
  if (requires.length > MAX_REQUIRES) problems.push(`requires lists more than ${MAX_REQUIRES} commands`);
  for (const name of requires) {
    if (typeof name !== "string" || !COMMAND_NAME.test(name)) problems.push(`invalid command name ${String(name)}`);
  }
  return problems;
}

/**
 * Exits 0 when every command exists in the guest, otherwise with the 1-based
 * position of the first missing one. Runs in a subshell.
 */
export function renderRequireCommand(requires: readonly string[]): string {
  const problems = validateRequires(requires);
  if (problems.length) throw new Error(`Invalid requirements: ${problems.join("; ")}`);
  return `( i=1; for c in ${requires.join(" ")}; do command -v "$c" >/dev/null 2>&1 || exit $i; i=$((i+1)); done )`;
}

/** Interface bring-up for a challenge node, same renderer as the Sandbox. */
export function challengeInterfaceCommand(node: ChallengeNodeSpec): string {
  return renderInterfaceCommand({ iface: ifaceForVlan(node.vlanId), vlanId: node.vlanId, ip: node.ip });
}

// --- Run coordinator ------------------------------------------------------------

export interface Clock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface NodeChannel {
  /** Posts to the worker this run booted; false if it was torn down or replaced. */
  post(msg: VmNodeRequest, transfer?: Transferable[]): boolean;
  /** Stops delivering events to the run. */
  close(): void;
}

export interface NodeBootstrap {
  ackId: string;
  initCommands: string[];
  waitForUpload: boolean;
}

export interface ProvisionTransport {
  /**
   * Starts a worker for `node`. `listener` must be attached before the boot
   * request is posted and receives worker faults as `error` events.
   */
  boot(node: ChallengeNodeSpec, bootstrap: NodeBootstrap, listener: (ev: VmNodeEvent) => void): NodeChannel;
  fetchAsset(name: string, signal: AbortSignal): Promise<ArrayBuffer>;
}

export type ProvisionPhase = "boot" | "upload" | "setup" | "probe";

export interface ProvisionProgress {
  nodeId: string;
  phase: ProvisionPhase;
  detail: string;
}

export interface ProvisionTimeouts {
  bootMs: number;
  requireMs: number;
  uploadMs: number;
  setupMs: number;
  /** Added to a probe's own deadline for the coordinator's wait. */
  probeSlackMs: number;
}

export const DEFAULT_TIMEOUTS: ProvisionTimeouts = {
  bootMs: 180_000,
  requireMs: 30_000,
  uploadMs: 150_000,
  setupMs: 90_000,
  probeSlackMs: 20_000,
};

export interface ProvisionOptions {
  runId: number;
  nodes: ChallengeNodeSpec[];
  transport: ProvisionTransport;
  clock: Clock;
  signal: AbortSignal;
  onProgress?: (progress: ProvisionProgress) => void;
  timeouts?: Partial<ProvisionTimeouts>;
  /** Test hook: called once every node's work has returned or thrown. */
  onUnwound?: () => void;
}

export class ProvisionCanceled extends Error {
  constructor() {
    super("Challenge run canceled");
    this.name = "ProvisionCanceled";
  }
}

type Match<T> = (ev: VmNodeEvent) => T | undefined;

interface Waiter {
  nodeId: string;
  match: Match<unknown>;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: unknown;
}

/**
 * Boots every node, uploads assets, runs setup and readiness probes. Resolves
 * once every node has acknowledged; rejects exactly once with the first fault,
 * after which no further progress is reported and nothing more is posted
 * except releasing held terminal input.
 */
export function provisionRun(opts: ProvisionOptions): Promise<void> {
  const { runId, nodes, transport, clock, signal } = opts;
  const timeouts = { ...DEFAULT_TIMEOUTS, ...opts.timeouts };
  const local = new AbortController();
  const waiters = new Set<Waiter>();
  const channels = new Map<string, NodeChannel>();
  let settled = false;
  /** Rejects waits that outlive the run so every node chain unwinds. */
  let terminal: Error = new ProvisionCanceled();
  let seq = 0;

  return new Promise<void>((resolveRun, rejectRun) => {
    const cleanup = (clearScreen: boolean) => {
      for (const w of waiters) {
        clock.clearTimeout(w.timer);
        w.reject(terminal);
      }
      waiters.clear();
      signal.removeEventListener("abort", onAbort);
      for (const ch of channels.values()) {
        ch.post({ type: "release-input", clearScreen });
        ch.close();
      }
      channels.clear();
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      terminal = err instanceof Error ? err : new Error(String(err));
      local.abort(terminal);
      cleanup(false);
      rejectRun(terminal);
    };

    const onAbort = () => fail(new ProvisionCanceled());
    if (signal.aborted) {
      fail(new ProvisionCanceled());
      return;
    }
    signal.addEventListener("abort", onAbort);

    const progress = (nodeId: string, phase: ProvisionPhase, detail: string) => {
      if (!settled) opts.onProgress?.({ nodeId, phase, detail });
    };

    const dispatch = (nodeId: string, ev: VmNodeEvent) => {
      if (settled) return;
      if (ev.type === "error") {
        fail(new Error(`${nodeId}: ${ev.message}`));
        return;
      }
      for (const w of [...waiters]) {
        if (w.nodeId !== nodeId) continue;
        const value = w.match(ev);
        if (value === undefined) continue;
        waiters.delete(w);
        clock.clearTimeout(w.timer);
        w.resolve(value);
      }
    };

    /** Registers before the caller posts anything that could answer it. */
    const waitFor = <T>(nodeId: string, what: string, ms: number, match: Match<T>): Promise<T> => {
      const wait = new Promise<T>((resolve, reject) => {
        if (settled) {
          reject(terminal); // ignored by fail(); unwinds the caller
          return;
        }
        const waiter: Waiter = {
          nodeId,
          match,
          resolve: resolve as (v: unknown) => void,
          reject,
          // fail() rejects this waiter along with every other one.
          timer: clock.setTimeout(() => {
            fail(new Error(`${nodeId}: timed out after ${Math.round(ms / 1000)}s waiting for ${what}`));
          }, ms),
        };
        waiters.add(waiter);
      });
      // A wait whose request never got posted may be rejected unobserved.
      wait.catch(() => {});
      return wait;
    };

    const post = (nodeId: string, msg: VmNodeRequest, transfer?: Transferable[]) => {
      if (settled) return;
      const ch = channels.get(nodeId);
      if (!ch || !ch.post(msg, transfer)) {
        throw new Error(`${nodeId}: worker is no longer available`);
      }
    };

    /** Runs one marked guest command and returns its exit status. */
    const runForStatus = async (nodeId: string, phase: string, label: string, command: string, ms: number) => {
      const id = phaseId(runId, nodeId, phase, ++seq);
      const done = waitFor(nodeId, label, ms, (ev) => {
        if (ev.type === "phase-done" && ev.id === id) return { ok: true as const, status: ev.status };
        if (ev.type === "phase-error" && ev.id === id) return { ok: false as const, message: ev.message };
        return undefined;
      });
      post(nodeId, { type: "run-phase", id, command, timeoutMs: ms });
      const result = await done;
      if (!result.ok) throw new Error(`${nodeId}: ${label} failed: ${result.message}`);
      return result.status;
    };

    const runPhase = async (nodeId: string, phase: ProvisionPhase, label: string, command: string, ms: number) => {
      const status = await runForStatus(nodeId, phase, label, command, ms);
      if (status !== 0) throw new Error(`${nodeId}: ${label} exited with status ${status}`);
    };

    const provisionNode = async (node: ChallengeNodeSpec) => {
      const uploads = node.uploads ?? [];
      const ackId = phaseId(runId, node.id, "boot", ++seq);
      progress(node.id, "boot", `Booting ${node.id}...`);
      const acked = waitFor(node.id, "boot", timeouts.bootMs, (ev) => {
        if (ev.type === "phase-done" && ev.id === ackId) return { ok: true as const, status: ev.status };
        if (ev.type === "phase-error" && ev.id === ackId) return { ok: false as const, message: ev.message };
        return undefined;
      });
      const channel = transport.boot(
        node,
        { ackId, initCommands: [challengeInterfaceCommand(node)], waitForUpload: uploads.length > 0 },
        (ev) => dispatch(node.id, ev),
      );
      if (settled) {
        channel.close();
        return;
      }
      channels.set(node.id, channel);
      const boot = await acked;
      if (!boot.ok) throw new Error(`${node.id}: boot failed: ${boot.message}`);
      if (boot.status !== 0) throw new Error(`${node.id}: bootstrap exited with status ${boot.status}`);

      if (node.requires?.length) {
        const status = await runForStatus(
          node.id,
          "require",
          "image check",
          renderRequireCommand(node.requires),
          timeouts.requireMs,
        );
        if (status !== 0) {
          const missing = node.requires[status - 1] ?? "a required command";
          throw new Error(
            `${node.id}: this level needs "${missing}", which the cached VM image does not include. ` +
              "Reconnect and reload the page to update the image.",
          );
        }
      }

      for (const upload of uploads) {
        progress(node.id, "upload", `Uploading ${upload.asset} → ${node.id}...`);
        const data = await transport.fetchAsset(upload.asset, local.signal);
        if (settled) return; // canceled or failed while fetching: post nothing
        const transferId = `chg-${runId}-${node.id}-${++seq}`;
        const result = waitFor(node.id, `upload of ${upload.asset}`, timeouts.uploadMs, (ev) => {
          if (ev.type === "upload-done" && ev.transferId === transferId) return { ok: true as const };
          if (ev.type === "upload-error" && ev.transferId === transferId) return { ok: false as const, message: ev.message };
          return undefined;
        });
        post(node.id, { type: "upload-file", transferId, path: upload.destPath, data }, [data]);
        const r = await result;
        if (!r.ok) throw new Error(`${node.id}: upload of ${upload.asset} failed: ${r.message}`);
      }

      const setup = node.setupCommands ?? [];
      if (setup.length) {
        progress(node.id, "setup", `Configuring ${node.id}...`);
        await runPhase(node.id, "setup", "setup", setup.join(" && "), timeouts.setupMs);
      }

      if (node.readiness) {
        progress(node.id, "probe", `Waiting for ${describeProbe(node.readiness)} on ${node.id}...`);
        await runPhase(
          node.id,
          "probe",
          `readiness (${describeProbe(node.readiness)})`,
          renderProbeCommand(node.readiness),
          probeDeadlineMs(node.readiness) + timeouts.probeSlackMs,
        );
      }
    };

    const unwound = Promise.all(nodes.map((node) => provisionNode(node).catch(fail)));
    if (opts.onUnwound) void unwound.then(opts.onUnwound);
    unwound.then(() => {
      if (settled) return;
      settled = true;
      cleanup(true);
      resolveRun();
    });
  });
}
