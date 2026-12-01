import assert from "node:assert/strict";
import { test } from "node:test";
import { WindowsComputerTransport } from "../dist/src/gui/windows-transport.js";
import { ComputerUse } from "../dist/src/gui/computer-use.js";

function fixture() {
  const source = `const rl=require("node:readline").createInterface({input:process.stdin});
  let count=0;
  function send(value){process.stdout.write(JSON.stringify(value)+"\\n")}
  rl.on("line", line=>{const q=JSON.parse(line);
    if(q.operation==="bind"){setTimeout(()=>send({id:q.id,result:true}),80);return}
    if(q.operation==="observe"){setTimeout(()=>send({id:q.id,result:"frame"}),80);return}
    if(q.behavior==="disconnect")process.exit(1);
    if(q.behavior==="close"){
      send({event:"target_closed",sessionId:q.sessionId});
      setTimeout(()=>send(q.delivery==="sent" ? {id:q.id,result:null} : {id:q.id,errorCode:"target_changed",dispatchStatus:q.delivery}),20);
      return;
    }
    if(q.behavior==="user_stop"){send({event:"user_stop",sessionId:q.sessionId});send({id:q.id,result:null});return}
    if(q.behavior==="pause"){
      send({id:q.id,errorCode:"desktop_unavailable",eventId:1,dispatchStatus:"unknown"});
      send({event:"desktop_interrupted",reason:"desktop_unavailable"});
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
test("an unavailable desktop interrupts once; an uncertain dispatch never runs again in a new generation", async (context) => {
  const transport = fixture();
  context.after(() => transport.reset());
  const received = [];
  transport.onInterruption = (reason) => {
    received.push(reason);
    transport.reset();
  };
  await assert.rejects(transport.request({ operation: "act", behavior: "pause" }), {
    errorCode: "desktop_unavailable",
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
test("a stop pressed on the desktop indicator reaches the listener with its session", async (t) => {
  const transport = fixture();
  t.after(() => transport.reset());
  const stopped = Promise.withResolvers();
  transport.onUserStop = stopped.resolve;
  await transport.request({ operation: "act", behavior: "user_stop", sessionId: "session-1" });
  assert.equal(await stopped.promise, "session-1");
});
