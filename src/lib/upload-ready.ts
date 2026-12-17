// LAB_READY can be captured before upload-recv runs cfmakeraw on ttyS3.
// Probe from the shell so existing snapshots can signal readiness too.
export const uploadReadyCommand =
  "for i in {1..200}; do if stty -F /dev/ttyS3 -a | grep -q -- -icanon; then echo UPLOAD_READY >/dev/ttyS3; break; fi; sleep 0.1; done";

export function waitForUploadReceiver(vm: {
  add_listener(event: "serial3-output-byte", listener: (byte: number) => void): void;
  remove_listener(event: "serial3-output-byte", listener: (byte: number) => void): void;
}): Promise<boolean> {
  return new Promise((resolve) => {
    let line = "";
    const finish = (ready: boolean) => {
      clearTimeout(timeout);
      vm.remove_listener("serial3-output-byte", receive);
      resolve(ready);
    };
    const receive = (byte: number) => {
      if (byte === 10) {
        if (line.trim() === "UPLOAD_READY") finish(true);
        line = "";
      } else {
        line += String.fromCharCode(byte);
      }
    };
    const timeout = setTimeout(() => finish(false), 30_000);
    vm.add_listener("serial3-output-byte", receive);
  });
}
