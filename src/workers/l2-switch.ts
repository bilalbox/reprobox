import { dissectFrame, type PacketSummary } from "../lib/packet-dissector.ts";
import { encodePcapng, type CapturedPacket } from "../lib/pcapng.ts";
import { ethernetPayloadLength, evaluateTraversal } from "../lib/link-policy.ts";

export interface LinkImpairment {
  linkUp: boolean;
  latencyMs: number;
  jitterMs: number;
  dropPct: number;
  mtuClamp: number; // 0 = no clamp
}

export type SwitchRequest =
  | {
      type: "attach-port";
      portId: string;
      port: MessagePort;
      impairment?: Partial<LinkImpairment>;
    }
  | { type: "detach-port"; portId: string }
  | {
      type: "set-impairment";
      portId: string;
      vlanId?: number;
      /** Canvas edge that owns this port+VLAN membership. Both ends of a direct link share it. */
      edgeId?: string;
      config: Partial<LinkImpairment>;
    }
  | {
      /** Releases a port+VLAN membership: its settings, edge identity, learned MACs and in-flight frames. */
      type: "remove-link";
      portId: string;
      vlanId: number;
    }
  | { type: "add-keylog"; lines: string[] }
  | { type: "clear-capture" }
  | { type: "export-pcapng" };

export type SwitchEvent =
  | { type: "packets"; packets: PacketSummary[]; keylogCount: number }
  | { type: "capture-cleared" }
  | { type: "pcapng-ready"; buffer: ArrayBuffer; packetCount: number; keylogCount: number };

const DEFAULT_IMPAIRMENT: LinkImpairment = {
  linkUp: true,
  latencyMs: 0,
  jitterMs: 0,
  dropPct: 0,
  mtuClamp: 0,
};

const MAX_CAPTURE_PACKETS = 10_000;
const ports = new Map<string, MessagePort>();
const impairments = new Map<string, LinkImpairment>();
const linkImpairments = new Map<string, LinkImpairment>(); // `${portId}:${vlanId}` -> LinkImpairment
const linkEdges = new Map<string, string>(); // `${portId}:${vlanId}` -> edgeId
const macTable = new Map<string, string>(); // `${vlanId}:${mac}` -> portId
// Generations invalidate delayed deliveries when a membership or port goes away,
// even if the same port ID and VLAN are reused afterwards.
const linkGens = new Map<string, number>(); // `${portId}:${vlanId}` -> generation
const portGens = new Map<string, number>(); // portId -> generation
let genCounter = 0;
const captureBuffer: CapturedPacket[] = [];
const keylogSet = new Set<string>();
const pendingSummaries: PacketSummary[] = [];

let nextPacketId = 1;
const baseTimeUs = Date.now() * 1000;
const basePerfUs = performance.now() * 1000;

function nowUs(): number {
  return Math.floor(baseTimeUs + (performance.now() * 1000 - basePerfUs));
}

function macKey(vlanId: number, buf: Uint8Array, offset: number): string {
  return (
    vlanId +
    ":" +
    buf[offset].toString(16).padStart(2, "0") +
    buf[offset + 1].toString(16).padStart(2, "0") +
    buf[offset + 2].toString(16).padStart(2, "0") +
    buf[offset + 3].toString(16).padStart(2, "0") +
    buf[offset + 4].toString(16).padStart(2, "0") +
    buf[offset + 5].toString(16).padStart(2, "0")
  );
}

function extractVlanId(frame: Uint8Array): number {
  if (frame.length >= 18 && frame[12] === 0x81 && frame[13] === 0x00) {
    return ((frame[14] << 8) | frame[15]) & 0x0fff;
  }
  return 1;
}

function isBroadcastOrMulticast(frame: Uint8Array): boolean {
  return frame.length >= 1 && (frame[0] & 0x01) === 1;
}

function linkKey(portId: string, vlanId: number): string {
  return `${portId}:${vlanId}`;
}

function purgeLearned(portId: string, vlanId?: number): void {
  const prefix = vlanId === undefined ? null : `${vlanId}:`;
  for (const [key, owner] of macTable) {
    if (owner === portId && (prefix === null || key.startsWith(prefix))) {
      macTable.delete(key);
    }
  }
}

interface DeliveryToken {
  srcPortGen: number;
  dstPortGen: number;
  srcLinkGen: number;
  dstLinkGen: number;
}

function deliveryToken(srcPortId: string, dstPortId: string, vlanId: number): DeliveryToken {
  return {
    srcPortGen: portGens.get(srcPortId) ?? 0,
    dstPortGen: portGens.get(dstPortId) ?? 0,
    srcLinkGen: linkGens.get(linkKey(srcPortId, vlanId)) ?? 0,
    dstLinkGen: linkGens.get(linkKey(dstPortId, vlanId)) ?? 0,
  };
}

function tokenStillValid(
  token: DeliveryToken,
  srcPortId: string,
  dstPortId: string,
  vlanId: number,
): boolean {
  const now = deliveryToken(srcPortId, dstPortId, vlanId);
  return (
    now.srcPortGen === token.srcPortGen &&
    now.dstPortGen === token.dstPortGen &&
    now.srcLinkGen === token.srcLinkGen &&
    now.dstLinkGen === token.dstLinkGen
  );
}

function getImpairment(portId: string, vlanId: number): LinkImpairment {
  return (
    linkImpairments.get(`${portId}:${vlanId}`) ??
    impairments.get(portId) ??
    DEFAULT_IMPAIRMENT
  );
}

/**
 * Admits a frame toward one destination port. The source edge's policy was
 * already applied once by the caller; the destination edge adds its own policy
 * only when it is a different edge. Both ends must still be reachable.
 * Returns whether the frame was accepted for immediate or delayed delivery,
 * and the destination edge it traversed.
 */
function deliverFrame(
  srcPortId: string,
  srcEdgeId: string | undefined,
  srcDelayMs: number,
  targetPortId: string,
  vlanId: number,
  frame: Uint8Array,
  payloadBytes: number,
): { admitted: boolean; edgeId?: string } {
  const port = ports.get(targetPortId);
  if (!port) return { admitted: false };
  const dstCfg = getImpairment(targetPortId, vlanId);
  const dstEdgeId = linkEdges.get(linkKey(targetPortId, vlanId));
  // Two missing edge IDs (default challenge ports) are independent edges.
  const sameEdge = srcEdgeId !== undefined && dstEdgeId === srcEdgeId;

  let delay = srcDelayMs;
  if (sameEdge) {
    if (!dstCfg.linkUp) return { admitted: false };
  } else {
    const verdict = evaluateTraversal(dstCfg, payloadBytes, Math.random);
    if (!verdict.admitted) return { admitted: false };
    delay += verdict.delayMs;
  }

  const sendCopy = () => {
    const copy = new Uint8Array(frame);
    port.postMessage({ type: "frame", frame: copy }, [copy.buffer]);
  };

  if (delay > 0) {
    const token = deliveryToken(srcPortId, targetPortId, vlanId);
    setTimeout(() => {
      // Drop frames whose source or destination membership was removed meanwhile.
      if (!tokenStillValid(token, srcPortId, targetPortId, vlanId)) return;
      if (ports.get(targetPortId) !== port) return;
      sendCopy();
    }, delay);
  } else {
    sendCopy();
  }
  return { admitted: true, edgeId: dstEdgeId };
}

function handleFrameFromPort(srcPortId: string, frame: Uint8Array): void {
  const payloadBytes = ethernetPayloadLength(frame);
  if (payloadBytes === null) return;
  const vlanId = extractVlanId(frame);
  const srcCfg = getImpairment(srcPortId, vlanId);
  const srcEdgeId = linkEdges.get(linkKey(srcPortId, vlanId));
  // Source edge policy: applied once per frame, reused for every flood recipient.
  const srcVerdict = evaluateTraversal(srcCfg, payloadBytes, Math.random);
  if (!srcVerdict.admitted) return;

  const tsUs = nowUs();
  macTable.set(macKey(vlanId, frame, 6), srcPortId);

  // Capture point: after source admission, before destination policy.
  if (captureBuffer.length >= MAX_CAPTURE_PACKETS) {
    captureBuffer.shift();
  }
  captureBuffer.push({ tsUs, data: new Uint8Array(frame) });

  const summary = dissectFrame(nextPacketId++, tsUs, srcPortId, frame);
  pendingSummaries.push(summary);
  // Edge identities are fixed here, at admission, so later reconnections
  // cannot relabel history. A frame dropped on egress keeps only its source edge.
  const traversed = new Set<string>();
  if (srcEdgeId !== undefined) traversed.add(srcEdgeId);

  // Forward via L2 learning table
  const dstKey = macKey(vlanId, frame, 0);
  const learnedPort = !isBroadcastOrMulticast(frame) ? macTable.get(dstKey) : undefined;
  const targets =
    learnedPort && learnedPort !== srcPortId
      ? [learnedPort]
      : [...ports.keys()].filter((portId) => portId !== srcPortId);
  for (const portId of targets) {
    const result = deliverFrame(
      srcPortId,
      srcEdgeId,
      srcVerdict.delayMs,
      portId,
      vlanId,
      frame,
      payloadBytes,
    );
    if (result.admitted && result.edgeId !== undefined) traversed.add(result.edgeId);
  }
  summary.edgeIds = [...traversed];
}

// Flush packet summaries to UI every 100ms
setInterval(() => {
  if (pendingSummaries.length === 0) return;
  const batch = pendingSummaries.splice(0, pendingSummaries.length);
  postMessage({
    type: "packets",
    packets: batch,
    keylogCount: keylogSet.size,
  } satisfies SwitchEvent);
}, 100);

self.onmessage = (event: MessageEvent<SwitchRequest>) => {
  const msg = event.data;
  if (msg.type === "attach-port") {
    const port = msg.port;
    ports.set(msg.portId, port);
    impairments.set(msg.portId, { ...DEFAULT_IMPAIRMENT, ...msg.impairment });
    port.onmessage = (ev: MessageEvent<{ type: "frame"; frame: Uint8Array }>) => {
      if (ev.data?.type === "frame") {
        handleFrameFromPort(msg.portId, ev.data.frame);
      }
    };
  } else if (msg.type === "detach-port") {
    const port = ports.get(msg.portId);
    port?.close();
    ports.delete(msg.portId);
    impairments.delete(msg.portId);
    portGens.set(msg.portId, ++genCounter);
    for (const key of [...linkImpairments.keys(), ...linkEdges.keys()]) {
      if (key.startsWith(`${msg.portId}:`)) {
        linkImpairments.delete(key);
        linkEdges.delete(key);
        linkGens.set(key, ++genCounter);
      }
    }
    purgeLearned(msg.portId);
  } else if (msg.type === "remove-link") {
    const key = linkKey(msg.portId, msg.vlanId);
    linkImpairments.delete(key);
    linkEdges.delete(key);
    linkGens.set(key, ++genCounter);
    purgeLearned(msg.portId, msg.vlanId);
  } else if (msg.type === "set-impairment") {
    if (msg.vlanId !== undefined) {
      const key = linkKey(msg.portId, msg.vlanId);
      // A new membership starts from canonical defaults; an existing one takes a partial patch.
      const prev = linkImpairments.get(key) ?? { ...DEFAULT_IMPAIRMENT };
      linkImpairments.set(key, { ...prev, ...msg.config });
      if (msg.edgeId !== undefined) linkEdges.set(key, msg.edgeId);
    } else {
      const prev = impairments.get(msg.portId) ?? { ...DEFAULT_IMPAIRMENT };
      impairments.set(msg.portId, { ...prev, ...msg.config });
    }
  } else if (msg.type === "add-keylog") {
    for (const line of msg.lines) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) {
        keylogSet.add(trimmed);
      }
    }
  } else if (msg.type === "clear-capture") {
    // Clear starts a fresh capture, including its TLS secrets: an export after
    // Clear must never carry keys from an earlier lab or session.
    captureBuffer.length = 0;
    pendingSummaries.length = 0;
    keylogSet.clear();
    nextPacketId = 1;
    postMessage({ type: "capture-cleared" } satisfies SwitchEvent);
  } else if (msg.type === "export-pcapng") {
    const buffer = encodePcapng(captureBuffer, Array.from(keylogSet));
    postMessage(
      {
        type: "pcapng-ready",
        buffer,
        packetCount: captureBuffer.length,
        keylogCount: keylogSet.size,
      } satisfies SwitchEvent,
      { transfer: [buffer] },
    );
  }
};
