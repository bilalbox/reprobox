// Pure per-edge impairment policy. Each physical traversal of an edge applies
// link state, MTU, loss and delay exactly once.

export interface LinkPolicyConfig {
  linkUp: boolean;
  latencyMs: number;
  jitterMs: number;
  dropPct: number;
  /** Maximum Ethernet payload (L3) bytes; 0 disables the clamp. */
  mtuClamp: number;
}

export type TraversalVerdict =
  | { admitted: true; delayMs: number }
  | { admitted: false; reason: "down" | "mtu" | "loss" };

/**
 * Ethernet payload length: frame minus the 14-byte header, or 18 bytes when
 * an 802.1Q tag is present. Returns null for runt frames and truncated tags.
 */
export function ethernetPayloadLength(frame: Uint8Array): number | null {
  if (frame.byteLength < 14) return null;
  const tagged = frame[12] === 0x81 && frame[13] === 0x00;
  if (!tagged) return frame.byteLength - 14;
  if (frame.byteLength < 18) return null;
  return frame.byteLength - 18;
}

/** Applies one edge's policy to one traversal. Draws randomness only when needed. */
export function evaluateTraversal(
  cfg: LinkPolicyConfig,
  payloadBytes: number,
  random: () => number,
): TraversalVerdict {
  if (!cfg.linkUp) return { admitted: false, reason: "down" };
  if (cfg.mtuClamp > 0 && payloadBytes > cfg.mtuClamp) return { admitted: false, reason: "mtu" };
  if (cfg.dropPct > 0 && random() * 100 < cfg.dropPct) return { admitted: false, reason: "loss" };
  const jitter = cfg.jitterMs > 0 ? random() * cfg.jitterMs : 0;
  return { admitted: true, delayMs: cfg.latencyMs + jitter };
}
