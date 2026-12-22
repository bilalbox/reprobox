import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";

interface TerminalPaneProps {
  nodeId: string;
  onRegisterWriter: (
    nodeId: string,
    writer: ((data: Uint8Array) => void) | null,
  ) => void;
  onInput: (nodeId: string, data: string) => void;
  /** Called with the size in character cells once fitted, then on every change. */
  onResize: (nodeId: string, rows: number, cols: number) => void;
}

export function TerminalPane({
  nodeId,
  onRegisterWriter,
  onInput,
  onResize,
}: TerminalPaneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onInputRef = useRef(onInput);
  onInputRef.current = onInput;
  const onResizeRef = useRef(onResize);
  onResizeRef.current = onResize;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      theme: {
        background: "#0d1117",
        foreground: "#e6edf3",
        cursor: "#58a6ff",
      },
      scrollback: 5000,
      // Never wrap pastes in ESC[200~ ... ESC[201~. Over a serial line the
      // markers leak as "^[[200~" text into whatever is reading at the time:
      // a running command, a challenge's setup, nc or openssl, vi.
      ignoreBracketedPasteMode: true,
    });

    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(el);
    fit.fit();

    const disposable = term.onData((data) => {
      onInputRef.current(nodeId, data);
    });
    const resizeDisposable = term.onResize(({ rows, cols }) => {
      onResizeRef.current(nodeId, rows, cols);
    });
    onResizeRef.current(nodeId, term.rows, term.cols);

    onRegisterWriter(nodeId, (chunk) => {
      term.write(chunk);
    });

    const observer = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        // Ignore resize during unmount
      }
    });
    observer.observe(el);

    return () => {
      onRegisterWriter(nodeId, null);
      observer.disconnect();
      disposable.dispose();
      resizeDisposable.dispose();
      term.dispose();
    };
  }, [nodeId, onRegisterWriter]);

  return <div ref={containerRef} className="terminal-host" />;
}
