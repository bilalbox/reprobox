// Host side of the guest terminal: what goes onto the serial lines.
// ttyS0 carries the shell; ttyS1's input direction carries the terminal size,
// which a reader in guest/scripts/init applies to ttyS0 with stty.

const encoder = new TextEncoder();

/**
 * Terminal input as UTF-8 bytes. xterm.js hands over JS strings; sending them
 * per UTF-16 code unit would turn "✓" (U+2713) into 0x13, which is XOFF.
 */
export function encodeTerminalInput(data: string): Uint8Array {
  return encoder.encode(data);
}

export interface TerminalSize {
  rows: number;
  cols: number;
}

const MAX_DIMENSION = 999;

function validDimension(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= MAX_DIMENSION;
}

/** The `<rows> <cols>\n` line sent on ttyS1, or null for an unusable size. */
export function terminalSizeLine({ rows, cols }: TerminalSize): Uint8Array | null {
  if (!validDimension(rows) || !validDimension(cols)) return null;
  return encoder.encode(`${rows} ${cols}\n`);
}

// NSS key log format: `<LABEL> <client_random as 64 hex> <secret as hex>`.
const KEY_LOG_LINE = /^[A-Z][A-Z0-9_]* [0-9a-fA-F]{64} [0-9a-fA-F]+$/;

/**
 * True for lines worth keeping from the ttyS1 key log stream. Anything else is
 * dropped, e.g. an older guest image echoing a terminal size line back.
 */
export function isKeyLogLine(line: string): boolean {
  return KEY_LOG_LINE.test(line);
}
