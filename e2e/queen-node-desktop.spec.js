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

/** A real Queen in a folder of her own, and the settings of any app that joins her. */
async function startQueen() {
  // Short: a Unix socket path is capped near 104 bytes.
  const root = await mkdtemp("/tmp/fqn-");
  const home = join(root, "queen");
  const shared = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(?:FORMICAND_|PI_|ELECTRON_RUN_AS_NODE$|NODE_OPTIONS$)/.test(name)
    )
  );
  const env = {
    ...shared,
    FORMICAND_AGENT_HOME: home,
    PI_CODING_AGENT_DIR: join(root, "pi"),
    FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
    FORMICAND_DISABLE_SESSION_TITLES: "1",
    // Two apps on one machine, beside the owner's own: any free port each.
    FORMICAND_COMPUTER_PORT: "0",
    PI_OFFLINE: "1"
  };
  const queen = spawn(process.execPath, [resolve("dist/agent/cli.js"), "serve"], {
    env: {
      ...env,
      FORMICAND_AGENT_SECRET_STORE: "file",
      FORMICAND_AGENT_MODEL_CATALOG_URL: "",
      FORMICAND_AGENT_LINK_PORT: String(await availableLocalHttpPort())
    },
    stdio: ["ignore", "pipe", "inherit"]
  });
  const exited = new Promise((done) => queen.once("exit", done));
  const profiles = new Set();
  /** She goes away; the apps stay. */
  const leave = async () => {
    queen.kill("SIGTERM");
    await exited;
  };
  const stop = async () => {
    for (const profile of profiles) await stopNativeBackend(profile);
    await leave();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  try {
    await new Promise((done, fail) => {
      queen.stdout.setEncoding("utf8").on("data", (text) => text.includes("已启动") && done());
      queen.once("exit", (code) => fail(new Error(`Queen exited with ${code}`)));
    });
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    root,
    home,
    /** The desktop app of one computer; the same name opens the same one again. */
    launch(name) {
      const profile = join(root, name, "profile");
      profiles.add(profile);
      return launchDesktop({
        executablePath: createRequire(import.meta.url)("electron"),
        args: ["--use-mock-keychain", resolve(".")],
        env: { ...env, FORMICAND_DESKTOP_DATA: profile, FORMICAND_HOME: join(root, name, "home") },
        timeout: 60000
      });
    },
    leave,
    stop
  };
}

/** The app's own page: one that starts slowly shows a page of its own first, which goes away. */
async function appPage(app) {
  const own = () => app.windows().find((page) => !/^(?:data:|about:|$)/.test(page.url()));
  await expect.poll(() => Boolean(own()), { timeout: 30000 }).toBe(true);
  return own();
}

async function addProject(page, name, directory) {
  await mkdir(directory, { recursive: true });
  // Without a project the page turns into the welcome once it has loaded, which has its own button.
  await page.getByRole("button", { name: "添加项目", exact: true }).filter({ visible: true }).first().click();
  await page.locator("#add-project-name").fill(name);
  await page.locator("#add-project-directory").fill(directory);
  // The dialog opens before the page has reached the backend, and says to try again until it has.
  await expect(async () => {
    await page.locator("#add-project-submit").click({ timeout: 1000 });
    await expect(page.locator("#add-project-modal")).toBeHidden({ timeout: 1000 });
  }).toPass({ timeout: 30000 });
}

test("desktop app is a node of the Queen it joined, and comes back when it opens again", async () => {
  test.skip(process.platform === "win32", "the control socket fixture uses Unix sockets");
  test.setTimeout(120000);
  const queen = await startQueen();
  let native;
  try {
    native = await queen.launch("one");
    const page = await appPage(native);
    await addProject(page, "节点验收项目", join(queen.root, "project"));
    await page.evaluate(() => window.formicandDesktop.personalAgent.pairLocal());
    await expect
      .poll(async () => (await nodes(queen.home)).map((node) => node.projects?.map(({ name }) => name)))
      .toEqual([["节点验收项目"]]);
    const version = await native.evaluate(({ app }) => app.getVersion());
    expect((await nodes(queen.home))[0].version).toBe(version);

    await quitDesktop(native);
    await expect.poll(async () => (await nodes(queen.home))[0].online).toBe(false);

    native = await queen.launch("one");
    await expect.poll(async () => (await nodes(queen.home))[0].projects?.length, { timeout: 30000 }).toBe(1);
  } finally {
    await quitDesktop(native);
    await queen.stop();
  }
});

test("one desktop app works in another that joined the same Queen, also once she is gone", async () => {
  test.skip(process.platform === "win32", "the control socket fixture uses Unix sockets");
  test.setTimeout(120000);
  const queen = await startQueen();
  const apps = [];
  try {
    apps.push(...(await Promise.all([queen.launch("one"), queen.launch("two")])));
    const [here, there] = await Promise.all(apps.map(appPage));
    await Promise.all([
      addProject(here, "本机项目", join(queen.root, "here")),
      addProject(there, "另一台的项目", join(queen.root, "there"))
    ]);
    for (const page of [here, there])
      await page.evaluate(() => window.formicandDesktop.personalAgent.pairLocal());
    // Pairing from the page reads the status at once; here it was called beside it, so the poll finds it.
    const tabs = here.getByRole("tab").and(here.locator(".computer-tab"));
    await expect(tabs).toHaveCount(2, { timeout: 30000 });
    await expect(tabs.nth(1)).not.toHaveClass(/is-offline/, { timeout: 30000 });
    await tabs.nth(1).click();
    await expect(here.locator(".project-name", { hasText: "另一台的项目" })).toBeVisible();
    await expect(here.locator(".project-name", { hasText: "本机项目" })).toHaveCount(0);

    // A change made here is made there, and shows there.
    await addProject(here, "从这边加的项目", join(queen.root, "from-here"));
    await expect(there.locator(".project-name", { hasText: "从这边加的项目" })).toBeVisible({
      timeout: 15000
    });
    // Its live events come back the same way.
    await addProject(there, "那边加的项目", join(queen.root, "from-there"));
    await expect(here.locator(".project-name", { hasText: "那边加的项目" })).toBeVisible({
      timeout: 15000
    });

    // The two are linked to each other: without her the work goes on.
    await queen.leave();
    await expect
      .poll(() =>
        here.evaluate(async () => (await window.formicandDesktop.personalAgent.status()).agent.connected)
      )
      .toBe(false);
    await addProject(here, "Queen 不在时加的项目", join(queen.root, "without-her"));
    await expect(there.locator(".project-name", { hasText: "Queen 不在时加的项目" })).toBeVisible({
      timeout: 15000
    });

    // It closes: the page says so, and the way home is open.
    await quitDesktop(apps.pop());
    await expect(tabs.nth(1)).toHaveClass(/is-offline/, { timeout: 30000 });
    await tabs.nth(0).click();
    await expect(here.locator(".project-name", { hasText: "本机项目" })).toBeVisible();
  } finally {
    for (const app of apps) await quitDesktop(app);
    await queen.stop();
  }
});
