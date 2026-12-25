import { test, expect } from "@playwright/test";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dashboardWindow, developmentExecutable, launchDesktop } from "./desktop-runtime-helper.js";
import { stopNativeBackend } from "../test/native-backend-fixture.mjs";
import { dismissModelSetup } from "./model-provider-ui.js";

test("host authorization recovery preserves drafts through restart", async () => {
  test.setTimeout(150_000);
  const root = await mkdtemp(join(process.env.P2_NATIVE_ROOT || tmpdir(), "merge-combination-"));
  const profile = join(root, "profile");
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(?:FORMICAND_|FORMICAND_|PI_|ELECTRON_|NODE_OPTIONS$)/.test(name)
    )
  );
  const env = {
    ...inherited,
    HOME: join(root, "user-home"),
    FORMICAND_DESKTOP_DATA: profile,
    PI_OFFLINE: "1",
    PI_TELEMETRY: "0",
    FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
    FORMICAND_DISABLE_SESSION_TITLES: "1"
  };
  await mkdir(env.HOME, { recursive: true });
  let native, page, primary;
  const errors = [];
  const closeModel = async () => {
    await dismissModelSetup(page, { wait: 30_000 });
  };
  const launch = async () => {
    native = await launchDesktop({
      executablePath: await developmentExecutable(),
      args: ["--use-mock-keychain", resolve(".")],
      env,
      timeout: 60_000
    });
    page = await dashboardWindow(native);
    page.on("pageerror", (error) => errors.push(error.message));
    await expect(page.locator("#composer-input")).toBeAttached();
    await closeModel();
    primary ??= JSON.parse(await readFile(join(profile, "runtime/backend-instance.json"), "utf8"));
    console.log(
      JSON.stringify({
        event: "started",
        candidate: process.env.P2_CANDIDATE_SHA,
        root,
        electron: native.process().pid,
        primary: primary.pid
      })
    );
  };
  try {
    await launch();
    const projectDir = join(root, "project-a");
    await mkdir(projectDir, { recursive: true });
    const post = async (path, body) => {
      const response = await fetch(primary.url + path, {
        method: "POST",
        headers: { "content-type": "application/json", "x-formicand-token": primary.token },
        body: JSON.stringify(body)
      });
      expect(response.status).toBe(201);
      return response.json();
    };
    const { project } = await post("/api/projects", {
      projectName: "Project A",
      projectDirectory: projectDir
    });
    await post("/api/tasks", { taskId: "recovery-task", goal: "Earlier task", projectId: project.projectId });
    await page.reload();
    // Model setup covers the sidebar with the settings page until it is closed.
    await closeModel();
    await expect(page.locator('.conversation-item[data-task="recovery-task"]')).toBeVisible();
    await page.locator('.conversation-item[data-task="recovery-task"]').click();
    await page.evaluate(() => {
      localStorage.setItem(
        "formicand.composer.v1:recovery-task",
        JSON.stringify({ text: "", attachments: [{ name: "held.txt", text: "held attachment" }] })
      );
      localStorage.setItem("formicand.composer.v1:active", JSON.stringify("recovery-task"));
      window.formicandDesktop.saveComposerDrafts();
    });
    await native.evaluate(({ ipcMain }) => {
      const channel = "formicand:authorize-backend";
      const original = ipcMain._invokeHandlers.get(channel);
      if (!original) throw new Error("authorization handler unavailable");
      ipcMain.removeHandler(channel);
      const gate = new Promise((resolve) => {
        globalThis.releaseFixtureAuthorization = resolve;
      });
      ipcMain.handle(channel, async (...args) => {
        globalThis.fixtureAuthorizationWaiting = true;
        await gate;
        return original(...args);
      });
    });
    await page.reload();
    await expect
      .poll(() => native.evaluate(() => globalThis.fixtureAuthorizationWaiting || false))
      .toBe(true);
    await expect(page.getByRole("button", { name: "移除 held.txt" })).toBeVisible();
    await page.locator("#composer-input").fill("typed before host session");
    await expect(page.locator("#composer-input")).toHaveValue("typed before host session");
    console.log(
      JSON.stringify({
        event: "connecting-input",
        text: await page.locator("#composer-input").inputValue(),
        attachment: "held.txt"
      })
    );
    await native.evaluate(() => globalThis.releaseFixtureAuthorization());
    await closeModel();
    await expect(page.locator("#composer-input")).toHaveValue("typed before host session");
    await expect(page.getByRole("button", { name: "移除 held.txt" })).toBeVisible();
    await native.close();
    native = undefined;
    await launch();
    await expect(page.locator("#composer-input")).toHaveValue("typed before host session");
    await expect(page.getByRole("button", { name: "移除 held.txt" })).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    await native?.close();
    await stopNativeBackend(profile);
  }
});
