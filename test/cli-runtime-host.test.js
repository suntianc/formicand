import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliProcess } from "../scripts/cli-runtime-host.mjs";

test("the headless shell bootstrap does not add flags to worker inheritance", async (t) => {
  const f = await fixture(
    t,
    "import {Worker} from 'node:worker_threads';import {writeFileSync} from 'node:fs';" +
      "const worker=new Worker(\"require('node:worker_threads').parentPort.postMessage(process.execArgv)\",{eval:true});" +
      "worker.once('message',args=>writeFileSync('worker-args.json',JSON.stringify(args)));"
  );
  const bootstrap = new URL("../scripts/cli-shell-boot.mjs", import.meta.url);
  assert.equal(await runCliProcess({ ...f, bootstrap: fileURLToPath(bootstrap) }), 0);
  assert.deepEqual(JSON.parse(await readFile(join(f.projectDirectory, "worker-args.json"), "utf8")), []);
});

async function fixture(t, source) {
  const root = await mkdtemp(join(tmpdir(), "formicand-cli-host-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, "child.mjs");
  await writeFile(executable, source);
  return { executable, projectDirectory: root, args: [], env: {} };
}
