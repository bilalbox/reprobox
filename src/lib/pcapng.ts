export interface CapturedPacket {
  tsUs: number;
  data: Uint8Array;
}

const SHB_TYPE = 0x0a0d0d0a;
const IDB_TYPE = 0x00000001;
const EPB_TYPE = 0x00000006;
const DSB_TYPE = 0x0000000a;
const BYTE_ORDER_MAGIC = 0x1a2b3c4d;
const SECRETS_TYPE_TLS = 0x544c534b; // "TLSK"

function pad4(n: number): number {
  return (n + 3) & ~3;
}

/**
 * Encodes captured Ethernet frames and optional SSLKEYLOGFILE lines into a
 * PCAPNG buffer with an embedded Decryption Secrets Block (DSB) for Wireshark.
 */
export function encodePcapng(
  packets: CapturedPacket[],
  keylogLines: string[],
): ArrayBuffer {
  const keylogText = keylogLines.length > 0 ? keylogLines.join("\n") + "\n" : "";
  const keylogBytes = new TextEncoder().encode(keylogText);

  const shbLen = 28;
  const idbLen = 20;
  const dsbLen = keylogBytes.byteLength > 0 ? 20 + pad4(keylogBytes.byteLength) : 0;

  let epbTotalLen = 0;
  for (const pkt of packets) {
    epbTotalLen += 32 + pad4(pkt.data.byteLength);
  }

  const totalBytes = shbLen + idbLen + dsbLen + epbTotalLen;
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  let offset = 0;

  // 1. Section Header Block (SHB)
  view.setUint32(offset, SHB_TYPE, true);
  view.setUint32(offset + 4, shbLen, true);
  view.setUint32(offset + 8, BYTE_ORDER_MAGIC, true);
  view.setUint16(offset + 12, 1, true); // Major version 1
  view.setUint16(offset + 14, 0, true); // Minor version 0
  view.setBigInt64(offset + 16, -1n, true); // Unspecified section length
  view.setUint32(offset + 24, shbLen, true);
  offset += shbLen;

  // 2. Interface Description Block (IDB) - LinkType 1 (Ethernet)
  view.setUint32(offset, IDB_TYPE, true);
  view.setUint32(offset + 4, idbLen, true);
  view.setUint16(offset + 8, 1, true); // LINKTYPE_ETHERNET
  view.setUint16(offset + 10, 0, true); // Reserved
  view.setUint32(offset + 12, 65535, true); // SnapLen
  view.setUint32(offset + 16, idbLen, true);
  offset += idbLen;

  // 3. Decryption Secrets Block (DSB) if TLS keys are present
  if (dsbLen > 0) {
    view.setUint32(offset, DSB_TYPE, true);
    view.setUint32(offset + 4, dsbLen, true);
    view.setUint32(offset + 8, SECRETS_TYPE_TLS, true);
    view.setUint32(offset + 12, keylogBytes.byteLength, true);
    out.set(keylogBytes, offset + 16);
    view.setUint32(offset + dsbLen - 4, dsbLen, true);
    offset += dsbLen;
  }

  // 4. Enhanced Packet Blocks (EPB)
  for (const pkt of packets) {
    const capLen = pkt.data.byteLength;
    const blockLen = 32 + pad4(capLen);
    const tsBig = BigInt(Math.max(0, Math.floor(pkt.tsUs)));
    const tsHigh = Number((tsBig >> 32n) & 0xffffffffn);
    const tsLow = Number(tsBig & 0xffffffffn);

    view.setUint32(offset, EPB_TYPE, true);
    view.setUint32(offset + 4, blockLen, true);
    view.setUint32(offset + 8, 0, true); // Interface ID 0
    view.setUint32(offset + 12, tsHigh, true);
    view.setUint32(offset + 16, tsLow, true);
    view.setUint32(offset + 20, capLen, true);
    view.setUint32(offset + 24, capLen, true);
    out.set(pkt.data, offset + 28);
    view.setUint32(offset + blockLen - 4, blockLen, true);
    offset += blockLen;
  }

  return out.buffer;
}
