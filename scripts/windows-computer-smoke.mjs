import assert from "node:assert/strict";
import { resolve } from "node:path";
import { WindowsComputerTransport } from "../dist/src/gui/windows-transport.js";

if (process.platform !== "win32") throw new Error("Windows required");
const transport = new WindowsComputerTransport(resolve("dist/src/gui/formicand-computer-use.exe"));
try {
  const result = await transport.request({ operation: "status", pid: process.pid });
  assert.deepEqual(result.windows, []);
  assert.notEqual(result.approval, "available", "a standalone process is not the packaged backend");
  for (const request of [
    { operation: "status", list: true },
    { operation: "identify" },
    { operation: "bind", mode: "control" },
    { operation: "observe" },
    { operation: "act", action: { type: "restore" } }
  ]) {
    await assert.rejects(transport.request(request), {
      errorCode: "host_approval_required",
      dispatchStatus: "not_sent"
    });
  }
  console.log("Passed: standalone Helper cannot enumerate windows, bind, observe or act without approval.");
} finally {
  transport.reset();
}
