import assert from "node:assert/strict";
import { test } from "node:test";
import { WindowsComputerTransport } from "../dist/src/gui/windows-transport.js";
import { ComputerApproval } from "../dist/src/dashboard/computer-approval.js";
import { ComputerUse } from "../dist/src/gui/computer-use.js";

function fixture() {
  const source = `const rl=require("node:readline").createInterface({input:process.stdin});
  let count=0;
  function send(value){process.stdout.write(JSON.stringify(value)+"\\n")}
  rl.on("line", line=>{const q=JSON.parse(line);
    if(q.operation==="approve"){setTimeout(()=>send({id:q.id,result:"verified"}),80);return}
    if(q.operation==="bind"){setTimeout(()=>send({id:q.id,result:true}),80);return}
    if(q.operation==="observe"){setTimeout(()=>send({id:q.id,result:"frame"}),80);return}
    if(q.behavior==="disconnect")process.exit(1);
    if(q.behavior==="close"){
      send({event:"target_closed",sessionId:q.sessionId});
      setTimeout(()=>send(q.delivery==="sent" ? {id:q.id,result:null} : {id:q.id,errorCode:"target_changed",dispatchStatus:q.delivery}),20);
      return;
    }
    if(q.behavior==="pause"){
      send({id:q.id,errorCode:"human_takeover",eventId:1,dispatchStatus:"unknown"});
      send({event:"human_takeover",eventId:1,reason:"user_pause"});
      return;
    }
    if(q.operation==="act")count++;
    send({id:q.id,result:{pid:process.pid,count}});
  })`;
  return new WindowsComputerTransport(process.execPath, ["-e", source]);
}
test("closing a target during dispatch releases the owner and preserves the native receipt", async (t) => {
  const transport = fixture();
  t.after(() => transport.reset());
  const target = {
    pid: 2,
    windowId: 3,
    bundleId: "fixture",
    application: "Editor",
    title: "",
    minimized: true
  };
  let sessionId, delivery;
  const computer = new ComputerUse({
    exclusiveDesktop: true,
    status: async () => ({ available: true, screenRecording: true, accessibility: true, windows: [target] }),
    approveSelection: async () => target,
    onTargetClosed(fn) {
      transport.onTargetClosed = fn;
    },
    onInterruption(fn) {
      transport.onInterruption = fn;
    },
    async prepare(_target, id) {
      sessionId = id;
    },
    async restore(_target, signal) {
      await transport.request({ operation: "act", sessionId, behavior: "close", delivery }, signal);
    }
  });
  computer.configurePolicy({ enabled: true, mode: "control" });
  const before = await transport.request({ operation: "status" });
  for (delivery of ["not_sent", "unknown", "sent"]) {
    const task = "task-" + delivery;
    const selected = await computer.select(task, 2, 3, "control");
    await assert.rejects(
      computer.act(task, selected.sessionId, undefined, { type: "restore", restoreId: selected.restoreId }),
      { dispatchStatus: delivery }
    );
    assert.equal(computer.access().paused, false);
    assert.equal(computer.access().owner, null);
  }
  assert.equal((await transport.request({ operation: "status" })).pid, before.pid);
});
test("cancelling read-only polling discards only its result and keeps the helper generation", async (context) => {
  const transport = fixture();
  context.after(() => transport.reset());
  const before = await transport.request({ operation: "status" });
  for (const operation of ["bind", "observe"]) {
    const cancel = new AbortController();
    const reading = transport.request({ operation }, cancel.signal);
    cancel.abort();
    await assert.rejects(reading, { name: "AbortError" });
  }
  const after = await transport.request({ operation: "act" });
  assert.equal(after.count, 1);
  assert.equal(after.pid, before.pid);
  await new Promise((resolve) => setTimeout(resolve, 110));
  assert.deepEqual(await transport.request({ operation: "status" }), after);
});
test("polling cannot enter the serial native worker during local authentication", async (t) => {
  const transport = fixture();
  t.after(() => transport.reset());
  const approval = transport.request({ operation: "approve" });
  await assert.rejects(transport.request({ operation: "status" }), { errorCode: "approval_pending" });
  assert.equal(await approval, "verified");
  assert.equal((await transport.request({ operation: "status" })).count, 0);
});
test("discarded reads leave capacity for a live request before the late replies arrive", async (t) => {
  const transport = fixture();
  t.after(() => transport.reset());
  const before = await transport.request({ operation: "status" });
  for (let i = 0; i < 8; i++) {
    const cancel = new AbortController();
    const reading = transport.request({ operation: "observe" }, cancel.signal);
    cancel.abort();
    await assert.rejects(reading, { name: "AbortError" });
  }
  assert.deepEqual(await transport.request({ operation: "status" }), before);
});
test("checking an old receipt during reauthentication cannot revoke the new native grant", async () => {
  const next = Promise.withResolvers();
  let first = true;
  let valid = true;
  let revoked = false;
  const approval = new ComputerApproval(
    async () => {
      if (first) {
        first = false;
        return true;
      }
      valid = false;
      await next.promise;
      valid = true;
      return true;
    },
    Date.now,
    5000,
    {
      approvalValid: () => valid,
      revokeApproval: () => {
        revoked = true;
      }
    }
  );
  const identity = { pid: 1, backendId: "fixture", startedAt: "fixture" };
  const signal = new AbortController().signal;
  const old = await approval.approve(identity, signal);
  const pending = approval.approve(identity, signal);
  const staleValid = approval.valid(old.token);
  next.resolve();
  const fresh = await pending;
  assert.equal(staleValid, false);
  assert.equal(revoked, false);
  assert.equal(approval.valid(fresh.token), true);
});
test("takeover error and event pause once; an uncertain dispatch never runs again in a new generation", async (context) => {
  const transport = fixture();
  context.after(() => transport.reset());
  const received = [];
  transport.onInterruption = (reason) => {
    received.push(reason);
    transport.reset();
  };
  await assert.rejects(transport.request({ operation: "act", behavior: "pause" }), {
    errorCode: "human_takeover",
    dispatchStatus: "unknown",
    requiresObservation: true
  });
  assert.equal((await transport.request({ operation: "status" })).count, 0);
  assert.equal(received.length, 1);
  await assert.rejects(transport.request({ operation: "act", behavior: "disconnect" }), {
    errorCode: "driver_disconnected",
    dispatchStatus: "unknown",
    requiresObservation: true
  });
  assert.equal((await transport.request({ operation: "status" })).count, 0);
  assert.equal(received.length, 2);
});
test("a host receipt cannot outlive the native process grant or survive explicit revocation", async () => {
  let valid = true,
    revokes = 0,
    outcome = true;
  const approval = new ComputerApproval(
    async () => outcome,
    () => 1,
    5000,
    {
      approvalValid: () => valid,
      revokeApproval: () => {
        revokes++;
        valid = false;
      }
    }
  );
  const identity = { pid: 1, backendId: "fixture", startedAt: "fixture" };
  const signal = new AbortController().signal;
  const receipt = await approval.approve(identity, signal);
  assert.equal(approval.valid(receipt.token), true);
  valid = false;
  assert.equal(approval.valid(receipt.token), false);
  assert.equal(revokes, 1);
  for (const [answer, code] of [
    ["cancelled", "approval_cancelled"],
    ["not_configured", "approval_not_configured"],
    [false, "approval_denied"]
  ]) {
    outcome = answer;
    await assert.rejects(approval.approve(identity, signal), { code });
    assert.equal(approval.valid(receipt.token), false);
  }
});
