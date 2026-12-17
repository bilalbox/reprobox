// Spike (plan 016): a single timed outage on one Sandbox link.
// Test-only. Not imported by production code.
//
// The scheduler owns one immutable run definition and one captured baseline.
// It compares the injected clock against absolute deadlines on every wake and
// whenever `reconcile()` is called (the switch would call it before policy
// evaluation for each frame). Late wakes shorten the outage; they never
// extend it, and a wake after the whole outage records it as missed.

export const OBSERVATION_MS = 5_000;
const MAX_MS = 3_600_000;
const BASELINE_FIELDS = ["linkUp", "latencyMs", "jitterMs", "dropPct", "mtuClamp"];

/** Problems with a requested outage; empty when valid. */
export function validateOutage({ delayMs, downMs, startedUs, baseline }) {
  const problems = [];
  if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > MAX_MS) {
    problems.push("delay must be a whole number of milliseconds, 0 or more");
  }
  if (!Number.isInteger(downMs) || downMs <= 0 || downMs > MAX_MS) {
    problems.push("duration must be a whole number of milliseconds, more than 0");
  }
  if (!Number.isSafeInteger(startedUs) || startedUs < 0) {
    problems.push("start time must be a safe whole number of microseconds");
  } else if (!problems.length && !Number.isSafeInteger(startedUs + (delayMs + downMs + OBSERVATION_MS) * 1000)) {
    problems.push("deadline arithmetic is unsafe");
  }
  if (!baseline || BASELINE_FIELDS.some((f) => !(f in baseline))) {
    problems.push("baseline must include all five link settings");
  } else if (!baseline.linkUp) {
    problems.push("link is already down");
  }
  return problems;
}

/** Frozen run definition with absolute deadlines (microseconds). */
export function defineRun({ runId, edgeId, generation, startedUs, delayMs, downMs, baseline }) {
  const problems = validateOutage({ delayMs, downMs, startedUs, baseline });
  if (problems.length) throw new RangeError(problems.join("; "));
  const downAtUs = startedUs + delayMs * 1000;
  const upAtUs = downAtUs + downMs * 1000;
  return Object.freeze({
    runId,
    edgeId,
    generation,
    startedUs,
    delayMs,
    downMs,
    downAtUs,
    upAtUs,
    endAtUs: upAtUs + OBSERVATION_MS * 1000,
    baseline: Object.freeze(Object.fromEntries(BASELINE_FIELDS.map((f) => [f, baseline[f]]))),
  });
}

/**
 * Drives one run. Callbacks:
 *   nowUs()                       → current switch time
 *   wakeAt(atUs, fn) / cancelWake → timer service
 *   isLive(edgeId, generation)    → edge still exists as the same generation
 *   apply(edgeId, config)         → set-impairment on every endpoint, same turn
 *   emit(event)                   → { runId, edgeId, kind, scheduledUs, observedUs }
 */
export class OutageRun {
  constructor(def, io) {
    this.def = def;
    this.io = io;
    this.state = "pending"; // pending → down → recovering → done | stopped | invalidated
    this.wake = null;
    this.wakeToken = 0;
    this.record("started", def.startedUs);
    this.reconcile();
  }

  get finished() {
    return this.state === "done" || this.state === "stopped" || this.state === "invalidated";
  }

  record(kind, scheduledUs) {
    const { runId, edgeId } = this.def;
    this.io.emit({ runId, edgeId, kind, scheduledUs, observedUs: this.io.nowUs() });
  }

  clearWake() {
    if (this.wake !== null) this.io.cancelWake(this.wake);
    this.wake = null;
    this.wakeToken++;
  }

  schedule(atUs) {
    this.clearWake();
    const token = this.wakeToken;
    this.wake = this.io.wakeAt(atUs, () => {
      if (token !== this.wakeToken) return; // stale callback
      this.wake = null;
      this.reconcile();
    });
  }

  finish(state) {
    this.clearWake();
    this.state = state;
  }

  /** Applies every transition that is due now. Safe to call at any time. */
  reconcile() {
    if (this.finished) return;
    const { edgeId, generation, downAtUs, upAtUs, endAtUs, baseline } = this.def;
    if (!this.io.isLive(edgeId, generation)) {
      // Never restore into a recreated edge, even on a reused VLAN.
      this.record("invalidated", this.state === "down" ? upAtUs : downAtUs);
      this.finish("invalidated");
      return;
    }
    const now = this.io.nowUs();
    if (this.state === "pending" && now >= downAtUs) {
      if (now >= upAtUs) {
        this.record("missed", downAtUs); // never force a late outage
      } else {
        this.io.apply(edgeId, { linkUp: false });
        this.record("down", downAtUs);
        this.state = "down";
      }
      if (now >= upAtUs) this.state = "recovering";
    }
    if (this.state === "down" && now >= upAtUs) {
      this.io.apply(edgeId, { ...baseline });
      this.record("restored", upAtUs);
      this.state = "recovering";
    }
    if (this.state === "recovering" && now >= endAtUs) {
      this.record("window-ended", endAtUs);
      this.finish("done");
      return;
    }
    this.schedule(this.state === "pending" ? downAtUs : this.state === "down" ? upAtUs : endAtUs);
  }

  /** Before the fault: cancel. During: restore the baseline once. */
  stop() {
    if (this.finished) return;
    const { edgeId, generation, upAtUs, downAtUs, baseline } = this.def;
    // A user stop is unscheduled: scheduled time equals observed time.
    if (this.state === "down" && this.io.isLive(edgeId, generation)) {
      this.io.apply(edgeId, { ...baseline });
      this.record("restored", this.io.nowUs());
    }
    this.record("stopped", this.io.nowUs());
    this.finish("stopped");
  }
}
