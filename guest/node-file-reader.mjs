// The emulator reads File-backed disks through the browser's FileReader, which
// Node lacks. This supplies the part it uses, so that the snapshot builder and
// the guest tests run the same on-demand disk backend as the app.
import { openAsBlob } from "node:fs";
import { basename } from "node:path";

class NodeFileReader {
  onload = null;
  onerror = null;
  error = null;

  readAsArrayBuffer(blob) {
    blob.arrayBuffer().then(
      (result) => this.onload?.({ target: { result } }),
      (error) => {
        this.error = error;
        this.onerror?.({ target: this });
      },
    );
  }
}

globalThis.FileReader ??= NodeFileReader;

/** A File over `path` whose contents are read on demand, never held in memory. */
export async function openDiskFile(path) {
  return new File([await openAsBlob(path)], basename(path));
}
