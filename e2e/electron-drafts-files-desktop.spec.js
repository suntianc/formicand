import { blockDraftSave } from "./draft-save-failure.js";
import { test, expect } from "@playwright/test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { developmentExecutable, launchDesktop } from "./desktop-runtime-helper.js";
import { dismissModelSetup } from "./model-provider-ui.js";

test("desktop keeps drafts, selected file bytes and downloads intact across restarts", async () => {
  test.setTimeout(180_000);
  const root = await mkdtemp(join(tmpdir(), "formicand-native-drafts-"));
  const profile = join(root, "profile");
  const evidence = process.env.P2_NATIVE_EVIDENCE;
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
  const { stopBackend } = await import("../dist/src/cli/backend.js");
  await mkdir(env.HOME, { recursive: true });
  let restoreDrafts;
  let native;
  let primary;
  let page;
  const pids = {};
  const errors = [];
  const installDownloadCapture = () =>
    native.evaluate(({ session }, directory) => {
      globalThis.fixtureDownloads = [];
      session.defaultSession.on("will-download", (_event, item) => {
        const target = `${directory}/download-${globalThis.fixtureDownloads.length}.txt`;
        const record = { target, state: "started" };
        globalThis.fixtureDownloads.push(record);
        item.setSavePath(target);
        item.once("done", (_event, state) => {
          record.state = state;
        });
      });
    }, root);
  const downloadedFile = async (index) => {
    await expect
      .poll(() => native.evaluate((_electron, number) => globalThis.fixtureDownloads[number]?.state, index))
      .toBe("completed");
    const record = await native.evaluate((_electron, number) => globalThis.fixtureDownloads[number], index);
    return readFile(record.target);
  };
  const closeModel = async () => {
    // First use opens model setup once the window is connected and learns there
    // is no model; make sure nothing covers the page before the next click.
    await dismissModelSetup(page, { wait: 30_000 });
  };
  const launch = async () => {
    native = await launchDesktop({
      executablePath: await developmentExecutable(),
      args: ["--use-mock-keychain", resolve(".")],
      env,
      timeout: 60_000
    });
    pids.electron = native.process().pid;
    page = await native.firstWindow();
    page.on("pageerror", (error) => errors.push(error.message));
    await expect(page.locator("#composer-input")).toBeAttached();
    await expect(page.locator(".mic-button, #i-mic")).toHaveCount(0);
    expect(await page.evaluate(() => "voiceInput" in window.formicandDesktop)).toBe(false);
    await closeModel();
    primary ??= JSON.parse(await readFile(join(profile, "runtime/backend-instance.json"), "utf8"));
    pids.primary = primary.pid;
    console.log(
      JSON.stringify({ event: "native-started", root, pids, candidate: process.env.P2_CANDIDATE_SHA })
    );
    return page;
  };
  const seed = async (instance, workspace, label) => {
    const projectDir = join(root, `project-${label}`);
    await mkdir(projectDir, { recursive: true });
    const post = async (path, body) => {
      const response = await fetch(instance.url + path, {
        method: "POST",
        headers: { "content-type": "application/json", "x-formicand-token": instance.token },
        body: JSON.stringify(body)
      });
      expect(response.status).toBe(201);
      return response.json();
    };
    const { project } = await post("/api/projects", {
      projectName: `Project ${label}`,
      projectDirectory: projectDir
    });
    await post("/api/tasks", { taskId: "shared-task", goal: `Task ${label}`, projectId: project.projectId });
    const artifacts = join(workspace, "shared-task", "artifacts");
    await mkdir(artifacts, { recursive: true });
    await writeFile(join(artifacts, "report.txt"), `artifact ${label}`);
  };
  try {
    await launch();
    await installDownloadCapture();
    await seed(primary, join(profile, "workspace"), "A");
    await page.reload();
    await dismissModelSetup(page);
    await page.locator('.conversation-item[data-task="shared-task"]').click();
    await page.locator("#composer-input").fill("draft A survives restart");
    const firstFile = join(root, "first", "same.txt");
    const secondFile = join(root, "second", "same.txt");
    await mkdir(join(root, "first"), { recursive: true });
    await mkdir(join(root, "second"), { recursive: true });
    await writeFile(firstFile, "native file A1");
    await writeFile(secondFile, "native file A2");
    if (evidence) {
      await writeFile(join(evidence, "input-a1.txt"), "native file A1");
      await writeFile(join(evidence, "input-a2.txt"), "native file A2");
    }
    const selection = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "添加文件" }).click();
    await page.getByRole("menuitem", { name: "上传副本" }).click();
    await (await selection).setFiles([firstFile, secondFile]);
    await expect(page.locator("#attachment-strip [data-upload-preview]")).toHaveCount(2);
    const ids = await page
      .locator("#attachment-strip [data-upload-preview]")
      .evaluateAll((nodes) => nodes.map((node) => node.dataset.uploadPreview));
    expect(ids[0]).not.toBe(ids[1]);
    for (const [index, id] of ids.entries()) {
      const response = await fetch(`${primary.url}/api/uploads/${id}`, {
        headers: { "x-formicand-token": primary.token }
      });
      expect(await response.text()).toBe(`native file A${index + 1}`);
    }
    const cancelled = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "添加文件" }).click();
    await page.getByRole("menuitem", { name: "上传副本" }).click();
    await (await cancelled).setFiles([]);
    await expect(page.locator("#attachment-strip [data-upload-preview]")).toHaveCount(2);
    await page.locator("#attachment-strip [data-upload-preview]").first().click();
    await expect(page.locator("#artifact-drawer .drawer-content")).toContainText("native file A1");
    await page.locator("#artifact-drawer [data-close-drawer]").click();
    if (evidence) await page.screenshot({ path: join(evidence, "draft-a.png") });

    await page.locator("#output-pane-toggle").click();
    await page.locator('[data-artifact="report.txt"]').click();
    const drawer = page.locator("#artifact-drawer");
    await expect(drawer).toContainText("artifact A");
    await drawer.getByRole("link", { name: "下载", exact: true }).click();
    const bytes = await downloadedFile(0);
    expect(bytes.toString()).toBe("artifact A");
    if (evidence) await writeFile(join(evidence, "download-artifact-a.txt"), bytes);
    console.log(
      JSON.stringify({ event: "download", sha256: createHash("sha256").update(bytes).digest("hex") })
    );
    for (const [index, kind] of ["blob", "data"].entries()) {
      await page.evaluate((scheme) => {
        const link = document.createElement("a");
        link.download = `${scheme}.txt`;
        link.href =
          scheme === "blob"
            ? URL.createObjectURL(new Blob(["local blob export"], { type: "text/plain" }))
            : "data:text/plain,local%20data%20export";
        document.body.append(link);
        link.click();
        link.remove();
      }, kind);
      const local = await downloadedFile(index + 1);
      expect(local.toString()).toBe(`local ${kind} export`);
      if (evidence) await writeFile(join(evidence, `download-${kind}.txt`), local);
    }
    if (evidence) await page.screenshot({ path: join(evidence, "artifact-a.png") });

    await drawer.getByRole("button", { name: "关闭预览" }).click();
    await expect(page.locator("#composer-input")).toHaveValue("draft A survives restart");
    await expect(page.locator("#attachment-strip [data-upload-preview]")).toHaveCount(2);
    await native.close();
    native = undefined;
    await launch();
    await expect(page.locator("#composer-input")).toHaveValue("draft A survives restart");
    await expect(page.locator("#attachment-strip [data-upload-preview]")).toHaveCount(2);
    await page.locator("#composer-input").fill("");
    // Clearing the composer re-renders the attachment strip; the remove buttons only
    // exist in their final form once that render and the restored draft have settled.
    await expect(page.locator("#composer-input")).toHaveValue("");
    await expect(page.locator("#attachment-strip [data-upload-preview]")).toHaveCount(2);
    await page.getByRole("button", { name: "移除 same.txt" }).first().click();
    await page.getByRole("button", { name: "移除 same.txt" }).click();
    await native.close();
    native = undefined;
    await launch();
    await expect(page.locator("#composer-input")).toHaveValue("");
    await expect(page.locator("#attachment-strip [data-upload-preview]")).toHaveCount(0);

    await native.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => {
        globalThis.fixtureSaveFailureShown = true;
        return { response: 0 };
      };
    });
    restoreDrafts = await blockDraftSave(profile);
    await page.locator("#composer-input").fill("recover after native save failure");
    await native.evaluate(({ app }) => app.quit());
    await expect.poll(() => native.evaluate(() => globalThis.fixtureSaveFailureShown || false)).toBe(true);
    await expect(page.locator("#composer-input")).toHaveValue("recover after native save failure");
    await restoreDrafts();
    restoreDrafts = undefined;
    await native.close();
    native = undefined;
    await launch();
    await expect(page.locator("#composer-input")).toHaveValue("recover after native save failure");
    expect(errors).toEqual([]);
  } finally {
    await restoreDrafts?.();
    await native?.close();
    if (primary) {
      const result = await stopBackend({ ...env, FORMICAND_HOME: profile }, primary);
      console.log(JSON.stringify({ event: "primary-stop", state: result.state, pid: primary.pid }));
    }
  }
});
