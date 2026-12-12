import assert from "node:assert/strict";
import { test } from "node:test";
import { processKillRefusal } from "../dist/src/kit/process-kill.js";

test("killing by name is refused, stopping a started PID is not", () => {
  const refused = (command) => processKillRefusal("bash", { command })?.path;
  assert.equal(refused("pkill -f node"), "pkill");
  assert.equal(refused("npm test; killall Electron"), "killall");
  assert.equal(refused("sudo pkill node"), "pkill");
  assert.equal(refused("pgrep -f dashboard | xargs kill -9"), "pgrep");
  assert.equal(refused("kill $(pgrep node)"), "pgrep");
  assert.equal(refused("kill `pidof node`"), "pidof");
  assert.equal(refused("kill $SERVER_PID"), undefined);
  assert.equal(refused("kill 4242 && wait 4242"), undefined);
  assert.equal(refused("grep -n pkill docs/notes.md"), undefined, "a word in an argument is not a call");
  assert.equal(processKillRefusal("read", { path: "pkill" }), undefined);
});
