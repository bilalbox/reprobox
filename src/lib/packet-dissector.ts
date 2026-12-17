export interface TlsMetadata {
  handshakeType: "ClientHello" | "ServerHello" | "Handshake";
  version?: string;
  sni?: string;
  alpn?: string[];
  cipherSuite?: string;
}

export interface PacketSummary {
  id: number;
  tsUs: number;
  srcPortId: string;
  vlanId: number;
  /**
   * Sandbox edges this frame traversed, recorded by the switch at admission:
   * the admitted source edge plus each destination edge accepted for delivery.
   * Empty for ports without edge identity (challenge defaults).
   */
  edgeIds: string[];
  srcMac: string;
  dstMac: string;
  srcIp: string;
  dstIp: string;
  srcPort?: number;
  dstPort?: number;
  proto: string;
  length: number;
  info: string;
  tls?: TlsMetadata;
  hexPreview: string;
}

const CIPHER_NAMES: Record<number, string> = {
  0x1301: "TLS_AES_128_GCM_SHA256",
  0x1302: "TLS_AES_256_GCM_SHA384",
  0x1303: "TLS_CHACHA20_POLY1305_SHA256",
  0xc02f: "TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256",
  0xc030: "TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384",
  0xc02b: "TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256",
  0xc02c: "TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384",
  0x002f: "TLS_RSA_WITH_AES_128_CBC_SHA",
};

function formatMac(buf: Uint8Array, offset: number): string {
  const parts: string[] = [];
  for (let i = 0; i < 6; i++) {
    parts.push(buf[offset + i].toString(16).padStart(2, "0"));
  }
  return parts.join(":");
}

function formatIpv4(buf: Uint8Array, offset: number): string {
  return `${buf[offset]}.${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}`;
}

function formatIpv6(buf: Uint8Array, offset: number): string {
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) {
    groups.push(((buf[offset + i] << 8) | buf[offset + i + 1]).toString(16));
  }
  return groups.join(":");
}

function toHexPreview(buf: Uint8Array, maxBytes = 64): string {
  const len = Math.min(buf.length, maxBytes);
  const parts: string[] = [];
  for (let i = 0; i < len; i++) {
    parts.push(buf[i].toString(16).padStart(2, "0"));
  }
  return parts.join(" ") + (buf.length > maxBytes ? " ..." : "");
}

function parseTlsHandshake(payload: Uint8Array): TlsMetadata | undefined {
  if (payload.length < 10 || payload[0] !== 0x16) return undefined;
  const hsType = payload[5];
  if (hsType !== 1 && hsType !== 2) {
    return { handshakeType: "Handshake" };
  }

  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let pos = 9;
  if (pos + 34 > payload.length) return undefined;

  const legacyVer = view.getUint16(pos);
  pos += 2 + 32; // version + random
  if (pos >= payload.length) return undefined;

  const sessionIdLen = payload[pos++];
  pos += sessionIdLen;
  if (pos + 2 > payload.length) return undefined;

  let cipherSuite: string | undefined;
  if (hsType === 1) {
    // ClientHello: cipher_suites_len (2) + cipher_suites + comp_methods_len (1)
    const csLen = view.getUint16(pos);
    pos += 2 + csLen;
    if (pos >= payload.length) return { handshakeType: "ClientHello" };
    const compLen = payload[pos++];
    pos += compLen;
  } else {
    // ServerHello: cipher_suite (2) + comp_method (1)
    const cs = view.getUint16(pos);
    cipherSuite = CIPHER_NAMES[cs] ?? `0x${cs.toString(16).padStart(4, "0")}`;
    pos += 3;
  }

  let sni: string | undefined;
  const alpn: string[] = [];
  let version = legacyVer === 0x0303 ? "TLS 1.2" : `0x${legacyVer.toString(16)}`;

  if (pos + 2 <= payload.length) {
    const extTotalLen = view.getUint16(pos);
    pos += 2;
    const extEnd = Math.min(payload.length, pos + extTotalLen);

    while (pos + 4 <= extEnd) {
      const extType = view.getUint16(pos);
      const extLen = view.getUint16(pos + 2);
      pos += 4;
      if (pos + extLen > extEnd) break;

      if (extType === 0x0000 && hsType === 1 && extLen >= 5) {
        // SNI
        const nameType = payload[pos + 2];
        const nameLen = view.getUint16(pos + 3);
        if (nameType === 0 && pos + 5 + nameLen <= extEnd) {
          sni = new TextDecoder().decode(payload.subarray(pos + 5, pos + 5 + nameLen));
        }
      } else if (extType === 0x0010 && extLen >= 3) {
        // ALPN
        const listLen = view.getUint16(pos);
        let p = pos + 2;
        const pEnd = Math.min(pos + 2 + listLen, extEnd);
        while (p < pEnd) {
          const l = payload[p++];
          if (p + l <= pEnd) {
            alpn.push(new TextDecoder().decode(payload.subarray(p, p + l)));
          }
          p += l;
        }
      } else if (extType === 0x002b && extLen >= 2) {
        // supported_versions
        const v = hsType === 2 ? view.getUint16(pos) : view.getUint16(pos + 1);
        if (v === 0x0304) version = "TLS 1.3";
      }
      pos += extLen;
    }
  }

  return {
    handshakeType: hsType === 1 ? "ClientHello" : "ServerHello",
    version,
    sni,
    alpn: alpn.length > 0 ? alpn : undefined,
    cipherSuite,
  };
}

export function dissectFrame(
  id: number,
  tsUs: number,
  srcPortId: string,
  frame: Uint8Array,
): PacketSummary {
  const dstMac = frame.length >= 6 ? formatMac(frame, 0) : "??";
  const srcMac = frame.length >= 12 ? formatMac(frame, 6) : "??";
  const base: PacketSummary = {
    id,
    tsUs,
    srcPortId,
    vlanId: 1,
    edgeIds: [],
    srcMac,
    dstMac,
    srcIp: srcMac,
    dstIp: dstMac,
    proto: "ETH",
    length: frame.length,
    info: `Ethernet (${frame.length}B)`,
    hexPreview: toHexPreview(frame),
  };

  if (frame.length < 14) return base;
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  let l3Offset = 14;
  let etherType = view.getUint16(12);

  if (etherType === 0x8100 && frame.length >= 18) {
    base.vlanId = view.getUint16(14) & 0x0fff;
    etherType = view.getUint16(16);
    l3Offset = 18;
  }

  if (etherType === 0x0806 && frame.length >= l3Offset + 28) {
    const op = view.getUint16(l3Offset + 6);
    const spa = formatIpv4(frame, l3Offset + 14);
    const tpa = formatIpv4(frame, l3Offset + 24);
    return {
      ...base,
      srcIp: spa,
      dstIp: tpa,
      proto: "ARP",
      info: op === 1 ? `Who has ${tpa}? Tell ${spa}` : `${spa} is at ${srcMac}`,
    };
  }

  let l4Proto = 0;
  let l4Offset = 0;

  if (etherType === 0x0800 && frame.length >= l3Offset + 20) {
    const ihl = (frame[l3Offset] & 0x0f) * 4;
    l4Proto = frame[l3Offset + 9];
    l4Offset = l3Offset + ihl;
    base.srcIp = formatIpv4(frame, l3Offset + 12);
    base.dstIp = formatIpv4(frame, l3Offset + 16);
    base.proto = "IPv4";
  } else if (etherType === 0x86dd && frame.length >= l3Offset + 40) {
    l4Proto = frame[l3Offset + 6];
    l4Offset = l3Offset + 40;
    base.srcIp = formatIpv6(frame, l3Offset + 8);
    base.dstIp = formatIpv6(frame, l3Offset + 24);
    base.proto = "IPv6";
  } else {
    base.info = `EtherType 0x${etherType.toString(16).padStart(4, "0")}`;
    return base;
  }

  if (l4Proto === 1) {
    const icmpType = frame[l4Offset];
    base.proto = "ICMP";
    base.info = icmpType === 8 ? "Echo Request" : icmpType === 0 ? "Echo Reply" : `Type ${icmpType}`;
    return base;
  }

  if (l4Proto === 17 && frame.length >= l4Offset + 8) {
    base.srcPort = view.getUint16(l4Offset);
    base.dstPort = view.getUint16(l4Offset + 2);
    base.proto = base.dstPort === 53 || base.srcPort === 53 ? "DNS" : "UDP";
    base.info = `${base.srcPort} -> ${base.dstPort} Len=${view.getUint16(l4Offset + 4) - 8}`;
    return base;
  }

  if (l4Proto === 6 && frame.length >= l4Offset + 20) {
    base.srcPort = view.getUint16(l4Offset);
    base.dstPort = view.getUint16(l4Offset + 2);
    const dataOffset = ((frame[l4Offset + 12] >> 4) & 0x0f) * 4;
    const flags = frame[l4Offset + 13];
    const flagNames: string[] = [];
    if (flags & 0x02) flagNames.push("SYN");
    if (flags & 0x10) flagNames.push("ACK");
    if (flags & 0x01) flagNames.push("FIN");
    if (flags & 0x04) flagNames.push("RST");
    if (flags & 0x08) flagNames.push("PSH");

    const appOffset = l4Offset + dataOffset;
    const appPayload = frame.subarray(appOffset);
    base.proto = "TCP";
    base.info = `${base.srcPort} -> ${base.dstPort} [${flagNames.join(", ")}]`;

    if (appPayload.length >= 6 && appPayload[0] === 0x16) {
      const tls = parseTlsHandshake(appPayload);
      if (tls) {
        base.proto = tls.version ?? "TLS";
        base.tls = tls;
        const parts: string[] = [tls.handshakeType];
        if (tls.sni) parts.push(`SNI=${tls.sni}`);
        if (tls.alpn) parts.push(`ALPN=${tls.alpn.join(",")}`);
        if (tls.cipherSuite) parts.push(tls.cipherSuite);
        base.info = parts.join(" ");
      }
    } else if (appPayload.length >= 5 && appPayload[0] === 0x17) {
      base.proto = "TLS";
      base.info = `Application Data (${appPayload.length}B)`;
    } else if (appPayload.length >= 4) {
      const head = new TextDecoder().decode(appPayload.subarray(0, Math.min(80, appPayload.length)));
      if (/^(GET|POST|PUT|DELETE|HEAD|HTTP\/1\.)/.test(head)) {
        base.proto = "HTTP";
        base.info = head.split(/\r?\n/)[0];
      }
    }
  }

  return base;
}
