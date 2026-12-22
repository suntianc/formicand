import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { availableLocalHttpPort } from "../dist/src/platform/local-http-port.js";
import { stopNativeBackend } from "../test/native-backend-fixture.mjs";
import { launchDesktop, quitDesktop } from "./desktop-runtime-helper.js";

/** What Queen's own tools get from her local channel. */
function nodes(home) {
  return new Promise((done, fail) => {
    const outgoing = request({ socketPath: join(home, "agent.sock"), path: "/nodes" }, (response) => {
      let text = "";
      response.setEncoding("utf8").on("data", (chunk) => (text += chunk));
      response.on("end", () => done(JSON.parse(text).nodes));
    });
    outgoing.once("error", fail);
    outgoing.end();
  });
}

test("desktop app is a node of the Queen it joined, and comes back when it opens again", async () => {
  test.skip(process.platform === "win32", "the control socket fixture uses Unix sockets");
  test.setTimeout(120000);
  // Short: a Unix socket path is capped near 104 bytes.
  const root = await mkdtemp("/tmp/fqn-");
  const project = join(root, "project");
  const queenHome = join(root, "queen");
  await mkdir(project);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(?:FORMICAND_|PI_|ELECTRON_RUN_AS_NODE$|NODE_OPTIONS$)/.test(name)
    )
  );
  Object.assign(env, {
    FORMICAND_DESKTOP_DATA: join(root, "profile"),
    FORMICAND_HOME: join(root, "home"),
    FORMICAND_AGENT_HOME: queenHome,
    PI_CODING_AGENT_DIR: join(root, "pi"),
    FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
    FORMICAND_DISABLE_SESSION_TITLES: "1",
    PI_OFFLINE: "1"
  });
  const queen = spawn(process.execPath, [resolve("dist/agent/cli.js"), "serve"], {
    env: {
      ...env,
      FORMICAND_AGENT_SECRET_STORE: "file",
      FORMICAND_AGENT_MODEL_CATALOG_URL: "",
      FORMICAND_AGENT_LINK_PORT: String(await availableLocalHttpPort())
    },
    stdio: ["ignore", "pipe", "inherit"]
  });
  const queenExited = new Promise((done) => queen.once("exit", done));
  const launch = () =>
    launchDesktop({
      executablePath: createRequire(import.meta.url)("electron"),
      args: ["--use-mock-keychain", resolve(".")],
      env,
      timeout: 60000
    });
  let native;
  try {
    await new Promise((done, fail) => {
      queen.stdout.setEncoding("utf8").on("data", (text) => text.includes("已启动") && done());
      queen.once("exit", (code) => fail(new Error(`Queen exited with ${code}`)));
    });
    native = await launch();
    const page = await native.firstWindow();
    await page.locator("#new-project").click();
    await page.locator("#add-project-name").fill("节点验收项目");
    await page.locator("#add-project-directory").fill(project);
    // The dialog opens before the page has reached the backend, and says to try again until it has.
    await expect(async () => {
      await page.locator("#add-project-submit").click({ timeout: 1000 });
      await expect(page.locator("#add-project-modal")).toBeHidden({ timeout: 1000 });
    }).toPass({ timeout: 30000 });
    await page.evaluate(() => window.formicandDesktop.personalAgent.pairLocal());
    await expect
      .poll(async () => (await nodes(queenHome)).map((node) => node.projects?.map(({ name }) => name)))
      .toEqual([["节点验收项目"]]);
    const version = await native.evaluate(({ app }) => app.getVersion());
    expect((await nodes(queenHome))[0].version).toBe(version);

    await quitDesktop(native);
    await expect.poll(async () => (await nodes(queenHome))[0].online).toBe(false);

    native = await launch();
    await expect.poll(async () => (await nodes(queenHome))[0].projects?.length, { timeout: 30000 }).toBe(1);
  } finally {
    await quitDesktop(native);
    await stopNativeBackend(join(root, "profile"));
    queen.kill("SIGTERM");
    await queenExited;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
