/** Max upload size accepted by host UI/worker and guest upload-recv. */
export const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32Ieee(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff]! ^ (crc >>> 8);
  }
  return (~crc) >>> 0;
}

/** Build UPLD framed payload for ttyS3 upload-recv. */
export function buildUploadFrame(path: string, data: Uint8Array): Uint8Array {
  const pathBytes = new TextEncoder().encode(path);
  if (pathBytes.length === 0 || pathBytes.length >= 4096) {
    throw new Error("Invalid upload path length");
  }
  if (!path.startsWith("/")) {
    throw new Error("Upload path must be absolute");
  }
  if (path.includes("..")) {
    throw new Error("Upload path must not contain ..");
  }
  if (data.byteLength > MAX_UPLOAD_BYTES) {
    throw new Error(`File exceeds ${MAX_UPLOAD_BYTES} byte limit`);
  }

  const frame = new Uint8Array(8 + pathBytes.length + 4 + data.byteLength + 4);
  let o = 0;
  frame[o++] = 0x55; // U
  frame[o++] = 0x50; // P
  frame[o++] = 0x4c; // L
  frame[o++] = 0x44; // D
  frame[o++] = 1; // version
  frame[o++] = 0; // flags
  frame[o++] = (pathBytes.length >> 8) & 0xff;
  frame[o++] = pathBytes.length & 0xff;
  frame.set(pathBytes, o);
  o += pathBytes.length;
  const len = data.byteLength;
  frame[o++] = (len >>> 24) & 0xff;
  frame[o++] = (len >>> 16) & 0xff;
  frame[o++] = (len >>> 8) & 0xff;
  frame[o++] = len & 0xff;
  frame.set(data, o);
  o += data.byteLength;
  const crc = crc32Ieee(data);
  frame[o++] = (crc >>> 24) & 0xff;
  frame[o++] = (crc >>> 16) & 0xff;
  frame[o++] = (crc >>> 8) & 0xff;
  frame[o++] = crc & 0xff;
  return frame;
}
