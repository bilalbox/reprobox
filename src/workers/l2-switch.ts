import { dissectFrame, type PacketSummary } from "../lib/packet-dissector.ts";
import { encodePcapng, type CapturedPacket } from "../lib/pcapng.ts";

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
      config: Partial<LinkImpairment>;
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
const macTable = new Map<string, string>(); // `${vlanId}:${mac}` -> portId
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

function getImpairment(portId: string, vlanId: number): LinkImpairment {
  return (
    linkImpairments.get(`${portId}:${vlanId}`) ??
    impairments.get(portId) ??
    DEFAULT_IMPAIRMENT
  );
}

function deliverFrame(targetPortId: string, vlanId: number, frame: Uint8Array): void {
  const port = ports.get(targetPortId);
  if (!port) return;
  const cfg = getImpairment(targetPortId, vlanId);
  if (!cfg.linkUp) return;
  if (cfg.dropPct > 0 && Math.random() * 100 < cfg.dropPct) return;
  if (cfg.mtuClamp > 0 && frame.byteLength - 14 > cfg.mtuClamp) return;

  const delay =
    cfg.latencyMs + (cfg.jitterMs > 0 ? Math.random() * cfg.jitterMs : 0);

  const sendCopy = () => {
    const copy = new Uint8Array(frame);
    port.postMessage({ type: "frame", frame: copy }, [copy.buffer]);
  };

  if (delay > 0) {
    setTimeout(sendCopy, delay);
  } else {
    sendCopy();
  }
}

function handleFrameFromPort(srcPortId: string, frame: Uint8Array): void {
  if (frame.byteLength < 14) return;
  const vlanId = extractVlanId(frame);
  const srcCfg = getImpairment(srcPortId, vlanId);
  if (!srcCfg.linkUp) return;
  if (srcCfg.dropPct > 0 && Math.random() * 100 < srcCfg.dropPct) return;
  if (srcCfg.mtuClamp > 0 && frame.byteLength - 14 > srcCfg.mtuClamp) return;

  const tsUs = nowUs();
  macTable.set(macKey(vlanId, frame, 6), srcPortId);

  // Record in PCAPNG ring buffer
  if (captureBuffer.length >= MAX_CAPTURE_PACKETS) {
    captureBuffer.shift();
  }
  captureBuffer.push({ tsUs, data: new Uint8Array(frame) });

  pendingSummaries.push(dissectFrame(nextPacketId++, tsUs, srcPortId, frame));

  // Forward via L2 learning table
  const dstKey = macKey(vlanId, frame, 0);
  const learnedPort = !isBroadcastOrMulticast(frame) ? macTable.get(dstKey) : undefined;

  if (learnedPort && learnedPort !== srcPortId) {
    deliverFrame(learnedPort, vlanId, frame);
  } else {
    for (const [portId] of ports) {
      if (portId !== srcPortId) {
        deliverFrame(portId, vlanId, frame);
      }
    }
  }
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
    for (const key of linkImpairments.keys()) {
      if (key.startsWith(`${msg.portId}:`)) {
        linkImpairments.delete(key);
      }
    }
  } else if (msg.type === "set-impairment") {
    if (msg.vlanId !== undefined) {
      const key = `${msg.portId}:${msg.vlanId}`;
      const prev = linkImpairments.get(key) ?? impairments.get(msg.portId) ?? { ...DEFAULT_IMPAIRMENT };
      linkImpairments.set(key, { ...prev, ...msg.config });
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
    captureBuffer.length = 0;
    pendingSummaries.length = 0;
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
