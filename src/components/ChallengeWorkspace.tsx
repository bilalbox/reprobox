import { Fragment, useEffect, useMemo, useState, type FormEvent } from "react";
import { sha256Hex } from "../challenges/loader.ts";
import type {
  ChallengeTrack,
  ResolvedChallengeScenario,
} from "../challenges/types.ts";
import type { PacketSummary } from "../lib/packet-dissector.ts";
import type { NodeTelemetry } from "../workers/vm-node.ts";
import { PacketInspector } from "./PacketInspector.tsx";
import { TerminalPane } from "./TerminalPane.tsx";

export interface ChallengeManagedNode {
  id: string;
  ip: string;
  status: "booting" | "ready" | "error";
  bootMs?: number;
  error?: string;
  telemetry?: NodeTelemetry;
}

interface ChallengeWorkspaceProps {
  challenges: ResolvedChallengeScenario[];
  activeChallenge: ResolvedChallengeScenario | null;
  solvedIds: Set<string>;
  opfsReady: boolean;
  nodes: ChallengeManagedNode[];
  activeNodeId: string | null;
  provisionState: "idle" | "booting" | "uploading" | "configuring" | "ready" | "error";
  provisionDetail: string;
  packets: PacketSummary[];
  keylogCount: number;
  onSelectChallenge: (challenge: ResolvedChallengeScenario) => void;
  onExitChallenge: () => void;
  onResetChallenge: () => void;
  onSelectNode: (nodeId: string) => void;
  onSolved: (challengeId: string) => void;
  onRegisterWriter: (
    nodeId: string,
    writer: ((data: Uint8Array) => void) | null,
  ) => void;
  onTerminalInput: (nodeId: string, data: string) => void;
  onTerminalResize: (nodeId: string, rows: number, cols: number) => void;
  onExportPcapng: () => void;
  onClearCapture: () => void;
}

const TRACK_LABELS: Record<ChallengeTrack, string> = {
  tls: "TLS",
  networking: "Networking",
  jvm: "JVM",
};

const TRACK_ORDER: ChallengeTrack[] = ["tls", "networking", "jvm"];

function renderInlineCode(text: string) {
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part, idx) =>
    part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
      <code key={idx} className="inline-code">
        {part.slice(1, -1)}
      </code>
    ) : (
      <Fragment key={idx}>{part}</Fragment>
    ),
  );
}

export function ChallengeWorkspace({
  challenges,
  activeChallenge,
  solvedIds,
  opfsReady,
  nodes,
  activeNodeId,
  provisionState,
  provisionDetail,
  packets,
  keylogCount,
  onSelectChallenge,
  onExitChallenge,
  onResetChallenge,
  onSelectNode,
  onSolved,
  onRegisterWriter,
  onTerminalInput,
  onTerminalResize,
  onExportPcapng,
  onClearCapture,
}: ChallengeWorkspaceProps) {
  const [flagInput, setFlagInput] = useState("");
  const [flagFeedback, setFlagFeedback] = useState<
    { kind: "idle" } | { kind: "ok" } | { kind: "err"; message: string }
  >({ kind: "idle" });
  const [drawer, setDrawer] = useState<"none" | "hints" | "packets">("none");
  const [revealedHints, setRevealedHints] = useState(0);
  const [showWalkthrough, setShowWalkthrough] = useState(false);

  useEffect(() => {
    setFlagInput("");
    setFlagFeedback({ kind: "idle" });
    setDrawer("none");
    setRevealedHints(0);
    setShowWalkthrough(false);
  }, [activeChallenge?.id]);

  const groupedByTrack = useMemo(() => {
    return TRACK_ORDER.map((track) => ({
      track,
      label: TRACK_LABELS[track],
      items: challenges.filter((c) => c.track === track),
    })).filter((g) => g.items.length > 0);
  }, [challenges]);

  const nextChallenge = useMemo(() => {
    if (!activeChallenge) return null;
    const idx = challenges.findIndex((c) => c.id === activeChallenge.id);
    if (idx < 0 || idx + 1 >= challenges.length) return null;
    return challenges[idx + 1];
  }, [activeChallenge, challenges]);

  const handleSubmitFlag = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeChallenge) return;
    const trimmed = flagInput.trim();
    if (!trimmed) return;

    const digest = await sha256Hex(trimmed);
    if (digest === activeChallenge.flagSha256.toLowerCase()) {
      setFlagFeedback({ kind: "ok" });
      onSolved(activeChallenge.id);
    } else {
      setFlagFeedback({ kind: "err", message: "Incorrect flag — keep probing." });
    }
  };

  if (!activeChallenge) {
    return (
      <div className="challenge-picker">
        <div className="challenge-picker-header">
          <div>
            <h2>Challenges</h2>
            <p className="muted">
              Boot a pre-wired lab, diagnose the failure with real Linux, TLS, and JVM
              tools, and submit the flag.
            </p>
          </div>
          <div className="challenge-progress-pill">
            {solvedIds.size} / {challenges.length} solved
          </div>
        </div>

        {!opfsReady && (
          <div className="challenge-sync-banner">
            Syncing VM images into browser cache (OPFS)... Levels unlock as soon as
            sync finishes.
          </div>
        )}

        <div className="challenge-tracks">
          {groupedByTrack.map((group) => (
            <section key={group.track} className="challenge-track-section">
              <div className="challenge-track-heading">
                <span className={`track-pill track-${group.track}`}>
                  {group.label}
                </span>
                <span className="muted">
                  {group.items.filter((c) => solvedIds.has(c.id)).length} /{" "}
                  {group.items.length} solved
                </span>
              </div>

              <div className="challenge-grid">
                {group.items.map((c) => {
                  const solved = solvedIds.has(c.id);
                  return (
                    <button
                      key={c.id}
                      type="button"
                      className={`challenge-card ${solved ? "solved" : ""}`}
                      disabled={!opfsReady}
                      onClick={() => onSelectChallenge(c)}
                    >
                      <div className="challenge-card-top">
                        <span className="challenge-order">
                          #{String(c.order).padStart(2, "0")}
                        </span>
                        <span className={`diff-pill diff-${c.difficulty}`}>
                          {c.difficulty}
                        </span>
                        {solved && <span className="solved-pill">SOLVED</span>}
                      </div>
                      <h3 className="challenge-card-title">{c.title}</h3>
                      <p className="challenge-card-teaser">{c.teaser}</p>
                      <div className="challenge-card-meta">
                        <span>
                          {c.nodes.length}{" "}
                          {c.nodes.length === 1 ? "node" : "nodes"}
                        </span>
                        <span className="challenge-start-cta">Launch →</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      </div>
    );
  }

  const isSolved = solvedIds.has(activeChallenge.id);
  const unlockedNodes = activeChallenge.nodes.filter((n) => !n.terminalLocked);

  return (
    <div className="challenge-workspace">
      <div className="challenge-header">
        <div className="challenge-header-left">
          <button
            type="button"
            className="btn-secondary btn-sm"
            onClick={onExitChallenge}
          >
            ← Levels
          </button>
          <span className={`track-pill track-${activeChallenge.track}`}>
            {TRACK_LABELS[activeChallenge.track]}
          </span>
          <strong className="challenge-title">
            #{String(activeChallenge.order).padStart(2, "0")}{" "}
            {activeChallenge.title}
          </strong>
          {isSolved && <span className="solved-pill">SOLVED</span>}
        </div>

        <div className="challenge-header-actions">
          <button
            type="button"
            className={`btn-secondary btn-sm ${drawer === "hints" ? "btn-active" : ""}`}
            onClick={() =>
              setDrawer((d) => (d === "hints" ? "none" : "hints"))
            }
          >
            Hints
          </button>
          <button
            type="button"
            className={`btn-secondary btn-sm ${drawer === "packets" ? "btn-active" : ""}`}
            onClick={() =>
              setDrawer((d) => (d === "packets" ? "none" : "packets"))
            }
          >
            Packets ({packets.length})
          </button>
          <button
            type="button"
            className="btn-secondary btn-sm"
            onClick={onResetChallenge}
          >
            Reset Level
          </button>
        </div>
      </div>

      <div className="challenge-mission-bar">
        <p className="challenge-mission-text">
          {renderInlineCode(activeChallenge.mission)}
        </p>

        <form className="flag-form" onSubmit={(e) => void handleSubmitFlag(e)}>
          <input
            type="text"
            className="flag-input"
            placeholder={activeChallenge.flagFormat}
            value={flagInput}
            onChange={(e) => {
              setFlagInput(e.target.value);
              if (flagFeedback.kind !== "idle") {
                setFlagFeedback({ kind: "idle" });
              }
            }}
            aria-label="Submit flag"
          />
          <button type="submit" className="btn-primary btn-sm">
            Submit
          </button>
          {flagFeedback.kind === "ok" && (
            <span className="flag-feedback flag-ok">
              ✓ Flag accepted!
              {nextChallenge && (
                <button
                  type="button"
                  className="btn-next-level"
                  onClick={() => onSelectChallenge(nextChallenge)}
                >
                  Next Level →
                </button>
              )}
            </span>
          )}
          {flagFeedback.kind === "err" && (
            <span className="flag-feedback flag-err">
              ✗ {flagFeedback.message}
            </span>
          )}
        </form>
      </div>

      <div className="challenge-topo-strip" aria-label="Lab topology">
        {activeChallenge.nodes.map((spec, idx) => {
          const runtime = nodes.find((n) => n.id === spec.id);
          const telemetry = runtime?.telemetry;
          const isActive = activeNodeId === spec.id;
          const memPct =
            telemetry && telemetry.memTotalMb > 0
              ? (telemetry.memUsedMb / telemetry.memTotalMb) * 100
              : 0;
          const cpuHot = (telemetry?.cpu ?? 0) >= 75;
          const memHot = memPct >= 70;
          const linkBetween =
            idx < activeChallenge.nodes.length - 1
              ? activeChallenge.links.find(
                  (l) =>
                    (l.from === spec.id &&
                      l.to === activeChallenge.nodes[idx + 1].id) ||
                    (l.to === spec.id &&
                      l.from === activeChallenge.nodes[idx + 1].id),
                )
              : undefined;

          return (
            <Fragment key={spec.id}>
              <button
                type="button"
                className={`topo-node-card ${isActive ? "active" : ""} ${spec.terminalLocked ? "locked" : ""}`}
                disabled={spec.terminalLocked}
                title={
                  spec.terminalLocked
                    ? "Shell access disabled on this node"
                    : `Focus ${spec.label} terminal`
                }
                onClick={() => !spec.terminalLocked && onSelectNode(spec.id)}
              >
                <div className="topo-node-head">
                  <span
                    className={`state-dot state-${runtime?.status ?? "booting"}`}
                  />
                  <strong>{spec.label}</strong>
                  <span className="topo-role-badge">{spec.role.toUpperCase()}</span>
                  {spec.terminalLocked && (
                    <span className="topo-lock-badge">LOCKED</span>
                  )}
                </div>
                <div className="topo-node-meta">
                  <span className="topo-ip">{spec.ip}</span>
                  {telemetry && (
                    <span className="topo-telemetry">
                      <span className={cpuHot ? "telemetry-hot" : ""}>
                        CPU {telemetry.cpu}%
                      </span>
                      {" · "}
                      <span className={memHot ? "telemetry-hot" : ""}>
                        {telemetry.memUsedMb}/{telemetry.memTotalMb}MB
                      </span>
                    </span>
                  )}
                </div>
              </button>

              {idx < activeChallenge.nodes.length - 1 && (
                <div className="topo-link-connector">
                  <span className="topo-link-line" />
                  <span className="topo-link-label">
                    {linkBetween?.label ?? `VLAN ${spec.vlanId}`}
                  </span>
                  <span className="topo-link-line" />
                </div>
              )}
            </Fragment>
          );
        })}
      </div>

      <div className="challenge-body">
        <div className="challenge-terminal-wrap">
          {provisionState !== "ready" && provisionState !== "idle" && (
            <div
              className={`provision-banner ${provisionState === "error" ? "provision-error" : ""}`}
            >
              {provisionState === "error"
                ? `Provisioning failed: ${provisionDetail}`
                : provisionDetail || "Preparing lab environment..."}
            </div>
          )}

          <div className="terminal-stack">
            {unlockedNodes.map((spec) => (
              <div
                key={spec.id}
                className="terminal-slot"
                style={{ display: spec.id === activeNodeId ? "block" : "none" }}
              >
                <TerminalPane
                  nodeId={spec.id}
                  onRegisterWriter={onRegisterWriter}
                  onInput={onTerminalInput}
                  onResize={onTerminalResize}
                />
              </div>
            ))}
          </div>
        </div>

        {drawer === "packets" && (
          <div className="challenge-drawer">
            <PacketInspector
              packets={packets}
              keylogCount={keylogCount}
              tapFilter={null}
              onClearTapFilter={() => {}}
              onExportPcapng={onExportPcapng}
              onClearCapture={onClearCapture}
            />
          </div>
        )}

        {drawer === "hints" && (
          <aside className="challenge-drawer hints-drawer">
            <div className="panel-header">
              <strong>Hints &amp; Walkthrough</strong>
              <button
                type="button"
                className="btn-secondary btn-sm"
                onClick={() => setDrawer("none")}
              >
                Close
              </button>
            </div>
            <div className="hints-body">
              {activeChallenge.hints.map((hint, idx) =>
                idx < revealedHints ? (
                  <div key={idx} className="hint-card">
                    <div className="hint-label">Hint {idx + 1}</div>
                    <p>{renderInlineCode(hint)}</p>
                  </div>
                ) : null,
              )}

              {revealedHints < activeChallenge.hints.length && (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setRevealedHints((n) => n + 1)}
                >
                  Reveal Hint {revealedHints + 1} of{" "}
                  {activeChallenge.hints.length}
                </button>
              )}

              {!showWalkthrough ? (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setShowWalkthrough(true)}
                >
                  Reveal Full Walkthrough
                </button>
              ) : (
                <div className="hint-card walkthrough-card">
                  <div className="hint-label">Walkthrough</div>
                  <p>{renderInlineCode(activeChallenge.walkthrough)}</p>
                </div>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
