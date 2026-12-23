import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { test } from "node:test";
import { createDashboardApplication } from "../dist/src/dashboard/application.js";
import { availableLocalHttpPort } from "../dist/src/platform/local-http-port.js";
import { shellExecutable } from "./fixtures/script-executable.mjs";

test("a clone under way keeps an update waiting", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-idle-"));
  const old = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^(?:FORMICAND_|PI_)/.test(key)) delete process.env[key];
  await mkdir(join(root, "bin"));
  const node = process.execPath.replaceAll("\\", "/");
  await shellExecutable(
    join(root, "bin/git"),
    `#!/bin/sh\nexec "${node}" -e 'setTimeout(() => {}, 60000)'\n`
  );
  Object.assign(process.env, {
    PATH: `${join(root, "bin")}${delimiter}${old.PATH}`,
    FORMICAND_HOME: root,
    FORMICAND_WORKSPACE: join(root, "workspace"),
    FORMICAND_CONFIG: join(root, "config.json"),
    FORMICAND_API_TOKEN: "idle-fixture-token",
    FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
    FORMICAND_DISABLE_SESSION_TITLES: "1",
    PI_OFFLINE: "1"
  });
  await writeFile(join(root, "config.json"), "{}\n");
  const port = await availableLocalHttpPort();
  let idle;
  const app = createDashboardApplication({
    projectRoot: resolve("."),
    port,
    selfUpdate: (asked) => {
      idle = asked;
    }
  });
  t.after(async () => {
    await app.stop();
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
    Object.assign(process.env, old);
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });
  app.server.listen(port, "127.0.0.1");
  await once(app.server, "listening");
  const ask = async (path, method, body) => {
    const response = await fetch(`${app.dashboardUrl}/api/project-clones${path}`, {
      method,
      headers: { "content-type": "application/json", "x-formicand-token": "idle-fixture-token" },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  };
  assert.equal(await idle(), true);
  const { clone } = await ask("", "POST", {
    remoteUrl: "https://example.test/slow.git",
    destination: join(root, "slow")
  });
  assert.equal(await idle(), false);
  await ask(`/${clone.cloneId}/cancel`, "POST", {});
  while (!(await idle())) await new Promise((done) => setTimeout(done, 50));
});
