import { blockDraftSave } from "./draft-save-failure.js";
import { test, expect } from "@playwright/test";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { developmentExecutable, launchDesktop } from "./desktop-runtime-helper.js";
import { dismissModelSetup } from "./model-provider-ui.js";

test("desktop draft migration and recovery survive restart", async () => {
  test.setTimeout(180_000);
  const root = await mkdtemp(join(process.env.P2_NATIVE_ROOT || tmpdir(), "draft-rework-"));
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
  const { stopBackend } = await import("../dist/src/cli/backend.js");
  let restoreDrafts;
  let native;
  let primary;
  let page;
  const errors = [];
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
    page = await native.firstWindow();
    page.on("pageerror", (error) => errors.push(error.message));
    await expect(page.locator("#composer-input")).toBeAttached();
    await closeModel();
    primary ??= JSON.parse(await readFile(join(profile, "runtime/backend-instance.json"), "utf8"));
    console.log(
      JSON.stringify({
        event: "started",
        root,
        candidate: process.env.P2_CANDIDATE_SHA,
        electron: native.process().pid,
        primary: primary.pid
      })
    );
  };
  try {
    await launch();
    await page.locator("#composer-input").fill("native draft A");

    // Exercise the production session in the real renderer and native profile.
    // Only the first project destination write is faulted; all other storage and
    // native save operations use the actual Chromium and Electron APIs.
    const migration = await page.evaluate(async () => {
      const { createComposerSession } = await import("/assets/controllers/composer-session.js");
      let fail = false;
      const target = "formicand.composer.v1:native-probe-a:new:p1";
      const storage = {
        get length() {
          return localStorage.length;
        },
        key: (index) => localStorage.key(index),
        getItem: (key) => localStorage.getItem(key),
        setItem(key, value) {
          if (fail && key === target) throw new DOMException("injected quota failure", "QuotaExceededError");
          localStorage.setItem(key, value);
        },
        removeItem: (key) => localStorage.removeItem(key)
      };
      const input = { value: "", addEventListener() {} };
      let attachments = [];
      const session = createComposerSession({
        input,
        storage,
        getAttachments: () => attachments,
        setAttachments: (next) => {
          attachments = next;
        },
        onPersist: () => window.formicandDesktop.saveComposerDrafts()
      });
      session.setBackend("native-probe-a");
      session.activate(null);
      input.value = "migrating source";
      attachments = [{ name: "fixture.txt", text: "attachment" }];
      session.save();
      fail = true;
      session.activate(null, { projectId: "p1" });
      const beforeRecovery = {
        source: JSON.parse(localStorage.getItem("formicand.composer.v1:native-probe-a:new")),
        destination: localStorage.getItem(target)
      };
      session.setBackend("native-probe-b");
      session.activate(null);
      fail = false;
      const recovered = session.prepareClose();
      session.setBackend("native-probe-a");
      session.activate(null, { projectId: "p1" });
      const restored = { text: input.value, attachments };
      input.value = "";
      attachments = [];
      session.save();
      const deleted = session.prepareClose();
      return {
        beforeRecovery,
        recovered,
        restored,
        deleted,
        source: localStorage.getItem("formicand.composer.v1:native-probe-a:new"),
        destination: localStorage.getItem(target)
      };
    });
    expect(migration.beforeRecovery.source.text).toBe("migrating source");
    expect(migration.beforeRecovery.destination).toBeNull();
    expect(migration.recovered).toBe(true);
    expect(migration.restored).toEqual({
      text: "migrating source",
      attachments: [{ name: "fixture.txt", text: "attachment" }]
    });
    expect(migration.deleted).toBe(true);
    expect(migration.source).toBeNull();
    expect(migration.destination).toBeNull();
    console.log(JSON.stringify({ event: "migration-recovered-and-deleted", ...migration }));

    await native.close();
    native = undefined;
    await launch();
    await expect(page.locator("#composer-input")).toHaveValue("native draft A");
    const afterRestart = await page.evaluate(async () => {
      const { createComposerSession } = await import("/assets/controllers/composer-session.js");
      const input = { value: "", addEventListener() {} };
      let attachments = [];
      const session = createComposerSession({
        input,
        storage: localStorage,
        getAttachments: () => attachments,
        setAttachments: (next) => {
          attachments = next;
        }
      });
      session.setBackend("native-probe-a");
      session.activate(null, { projectId: "p1" });
      const project = { text: input.value, attachments };
      session.activate(null);
      const global = { text: input.value, attachments };
      session.activate(null, { projectId: "p2" });
      return { project, global, otherProject: { text: input.value, attachments } };
    });
    for (const draft of Object.values(afterRestart)) expect(draft).toEqual({ text: "", attachments: [] });
    console.log(JSON.stringify({ event: "migration-after-restart", ...afterRestart }));
    await page.locator("#composer-input").fill("");
    await native.close();
    native = undefined;
    await launch();
    await expect(page.locator("#composer-input")).toHaveValue("");
    await native.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => {
        globalThis.fixtureSaveFailureShown = true;
        return { response: 0 };
      };
    });
    restoreDrafts = await blockDraftSave(profile);
    await page.locator("#composer-input").fill("native save failure recovery");
    await native.evaluate(({ app }) => app.quit());
    await expect.poll(() => native.evaluate(() => globalThis.fixtureSaveFailureShown || false)).toBe(true);
    await expect(page.locator("#composer-input")).toHaveValue("native save failure recovery");
    await restoreDrafts();
    restoreDrafts = undefined;
    await native.close();
    native = undefined;
    await launch();
    await expect(page.locator("#composer-input")).toHaveValue("native save failure recovery");
    expect(errors).toEqual([]);
    console.log(JSON.stringify({ event: "native-save-recovered", text: "native save failure recovery" }));
  } finally {
    await restoreDrafts?.();
    await native?.close();
    if (primary)
      console.log(
        JSON.stringify({
          event: "primary-stop",
          ...(await stopBackend({ ...env, FORMICAND_HOME: profile }, primary)),
          pid: primary.pid
        })
      );
  }
});
