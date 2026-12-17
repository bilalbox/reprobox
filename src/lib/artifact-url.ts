// Request identity for VM image downloads. R2 keys are stable (mutable), so
// the expected digest is added as a query parameter: a changed release gets a
// distinct URL in every HTTP cache, while the R2 pathname stays the same.

const SHA256_HEX = /^[0-9a-f]{64}$/;

export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}

export function artifactUrl(key: string, sha256: string): string {
  if (!key || key.includes("/") || key.includes("..")) {
    throw new Error(`Invalid artifact key: ${key}`);
  }
  if (!isSha256Hex(sha256)) {
    throw new Error(`Invalid SHA-256 for ${key}`);
  }
  return `/artifacts/${encodeURIComponent(key)}?sha256=${sha256}`;
}

export const MANIFEST_URL = "/artifacts/manifest.json";
