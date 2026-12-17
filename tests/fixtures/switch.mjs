// Thin transport adapter around the real l2-switch worker module.
// Each call imports a fresh module instance with synthetic worker globals,
// so forwarding assertions exercise the production switch code.

const SWITCH_URL = new URL("../../src/workers/l2-switch.ts", import.meta.url);
let instance = 0;

function frameCopy(frame) {
  return new Uint8Array(frame);
}

/**
 * @param {import("node:test").TestContext} t
 */
export async function openSwitch(t) {
  const saved = {
    self: Object.getOwnPropertyDescriptor(globalThis, "self"),
    postMessage: Object.getOwnPropertyDescriptor(globalThis, "postMessage"),
    setInterval: globalThis.setInterval,
  };

  const events = [];
  const delivered = [];
  const portsById = new Map();
  const workerSelf = { onmessage: null };
  let flushCallback = null;

  const restore = () => {
    globalThis.setInterval = saved.setInterval;
    for (const key of ["self", "postMessage"]) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else delete globalThis[key];
    }
    for (const port of portsById.values()) port.onmessage = null;
    portsById.clear();
  };
  t.after(restore);

  Object.defineProperty(globalThis, "self", {
    value: workerSelf,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "postMessage", {
    value: (message) => {
      events.push(message);
    },
    configurable: true,
    writable: true,
  });
  globalThis.setInterval = (callback) => {
    flushCallback = callback;
    return { unref() {}, ref() {}, [Symbol.toPrimitive]: () => 0 };
  };

  try {
    await import(`${SWITCH_URL.href}?instance=${++instance}`);
  } finally {
    globalThis.setInterval = saved.setInterval;
  }
  if (typeof workerSelf.onmessage !== "function") {
    throw new Error("switch worker did not install self.onmessage");
  }
  if (typeof flushCallback !== "function") {
    throw new Error("switch worker did not register its flush interval");
  }

  const request = (message) => {
    workerSelf.onmessage({ data: message });
  };

  const attach = (portId, impairment) => {
    const port = {
      onmessage: null,
      closed: false,
      postMessage(message) {
        if (this.closed) return;
        if (message?.type === "frame") {
          delivered.push({ to: portId, frame: frameCopy(message.frame) });
        }
      },
      close() {
        this.closed = true;
      },
    };
    portsById.set(portId, port);
    request({ type: "attach-port", portId, port, impairment });
    return port;
  };

  const inject = (portId, frame) => {
    const port = portsById.get(portId);
    if (!port) throw new Error(`port ${portId} is not attached`);
    if (typeof port.onmessage !== "function") {
      throw new Error(`port ${portId} has no switch listener`);
    }
    port.onmessage({ data: { type: "frame", frame: frameCopy(frame) } });
  };

  const flush = () => {
    flushCallback();
  };

  return { attach, request, inject, delivered, events, flush };
}

/** Builds a minimal Ethernet frame. Optional VLAN tag and payload. */
export function ethFrame({ dst, src, vlanId, etherType = 0x0800, payload = new Uint8Array(46) }) {
  const tagged = vlanId !== undefined;
  const header = tagged ? 18 : 14;
  const frame = new Uint8Array(header + payload.byteLength);
  frame.set(dst, 0);
  frame.set(src, 6);
  if (tagged) {
    frame[12] = 0x81;
    frame[13] = 0x00;
    frame[14] = (vlanId >> 8) & 0x0f;
    frame[15] = vlanId & 0xff;
    frame[16] = (etherType >> 8) & 0xff;
    frame[17] = etherType & 0xff;
  } else {
    frame[12] = (etherType >> 8) & 0xff;
    frame[13] = etherType & 0xff;
  }
  frame.set(payload, header);
  return frame;
}

export const BROADCAST = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff];

/** Synthetic locally administered unicast MAC ending in `n`. */
export function mac(n) {
  return [0x02, 0x00, 0x00, 0x00, 0x00, n & 0xff];
}

/** Recipients of delivered frames, in order. */
export function recipients(sw) {
  return sw.delivered.map((d) => d.to);
}
