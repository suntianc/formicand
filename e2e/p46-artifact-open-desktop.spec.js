import { test, expect, _electron as electron } from "@playwright/test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dashboardWindow, developmentExecutable } from "./desktop-runtime-helper.js";
import { stopNativeBackend } from "../test/native-backend-fixture.mjs";
import { dismissModelSetup } from "./model-provider-ui.js";

function pdfFixture() {
  const stream = "BT /F1 18 Tf 72 720 Td (Fixture PDF) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
  ];
  let content = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, value] of objects.entries()) {
    offsets.push(Buffer.byteLength(content));
    content += `${index + 1} 0 obj\n${value}\nendobj\n`;
  }
  const xref = Buffer.byteLength(content);
  content += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) content += `${String(offset).padStart(10, "0")} 00000 n \n`;
  return Buffer.from(
    `${content}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  );
}

test("桌面版用本机应用打开产物，并且只接受后端解析到的本地文件和列出的应用", async () => {
  test.skip(process.platform !== "darwin", "Native desktop acceptance requires macOS");
  test.setTimeout(180_000);
  const root = await mkdtemp(join(tmpdir(), "formicand-p46-artifact-desktop-"));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(?:FORMICAND_|FORMICAND_|PI_|EXA_|ELECTRON_RUN_AS_NODE$|NODE_OPTIONS$)/.test(name)
    )
  );
  Object.assign(env, {
    FORMICAND_DESKTOP_DATA: root,
    FORMICAND_HOME: join(root, "home"),
    PI_CODING_AGENT_DIR: join(root, "pi"),
    FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
    FORMICAND_DISABLE_SESSION_TITLES: "1",
    PI_OFFLINE: "1"
  });
  let native;
  try {
    native = await electron.launch({
      executablePath: await developmentExecutable(),
      args: ["--use-mock-keychain", resolve(".")],
      env,
      timeout: 90_000
    });
    const page = await dashboardWindow(native);
    await expect(page.locator("#composer-input")).toBeAttached();
    await dismissModelSetup(page, { wait: 5_000 });

    // The host authorizes the renderer's requests once the selected backend is up.
    const created = await page.evaluate(async () => {
      const headers = { "content-type": "application/json" };
      const nonce = window.formicandDesktop?.transportNonce;
      if (nonce) headers["x-formicand-desktop-nonce"] = nonce;
      let response;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        response = await fetch("/api/tasks", {
          method: "POST",
          headers,
          body: JSON.stringify({ taskId: "desktop-artifact", goal: "桌面产物验收" })
        });
        if (response.status !== 401) break;
        await new Promise((done) => setTimeout(done, 100));
      }
      const text = await response.text();
      const detail = await fetch("/api/tasks/desktop-artifact", {
        headers: nonce ? { "x-formicand-desktop-nonce": nonce } : {}
      });
      return {
        status: response.status,
        body: text,
        detailStatus: detail.status,
        detail: await detail.text()
      };
    });
    expect(created.status, created.body).toBeLessThan(300);
    expect(created.detailStatus, created.detail).toBe(200);
    const storageRoot = JSON.parse(created.detail).storageRoot;
    const artifacts = join(storageRoot, "desktop-artifact", "artifacts");
    await mkdir(artifacts, { recursive: true });
    await writeFile(join(artifacts, "报告.md"), "# 桌面产物\n");

    const pdf = pdfFixture();
    await writeFile(join(artifacts, "document.pdf"), pdf);
    await writeFile(
      join(artifacts, "picture.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><script>localStorage.setItem("svg-preview-probe", "ran")</script><rect width="20" height="20" fill="red"/></svg>'
    );
    // Record what the host hands to the system instead of launching an application.
    await native.evaluate(({ shell }) => {
      globalThis.openedPaths = [];
      globalThis.revealedPaths = [];
      shell.openPath = async (target) => {
        globalThis.openedPaths.push(target);
        return "";
      };
      shell.showItemInFolder = (target) => {
        globalThis.revealedPaths.push(target);
      };
    });

    // The sidebar picks the new conversation up on its next catalog poll.
    await page.locator('button[data-task="desktop-artifact"]').click({ timeout: 20_000 });
    await page.locator("#output-pane-toggle").click();
    const panel = page.locator("[data-requirement-panel]");
    await expect(panel.locator('[data-artifact="报告.md"]')).toBeVisible();
    await panel.locator('[data-artifact="报告.md"]').click();
    const drawer = page.locator("#artifact-drawer");
    await expect(drawer).toBeVisible();
    const openMain = drawer.locator("[data-open-main]");
    await expect(openMain).toBeVisible();
    // A long name on a narrow drawer shortens the title; the actions stay on one row.
    const rows = await drawer.evaluate((node) => {
      node.style.width = "520px";
      node.querySelector(".artifact-drawer-title strong").textContent = "名".repeat(80);
      const top = (selector) => Math.round(node.querySelector(selector).getBoundingClientRect().top);
      return { open: top("[data-open-main]"), close: top("[data-close-drawer]") };
    });
    expect(Math.abs(rows.open - rows.close)).toBeLessThan(12);
    await drawer.evaluate((node) => node.style.removeProperty("width"));
    await openMain.click();
    // The main button stays fixed to Finder; the backend resolves the real path.
    const expectedFile = await realpath(join(artifacts, "报告.md"));
    await expect
      .poll(async () => (await native.evaluate(() => globalThis.revealedPaths)).map((path) => path))
      .toEqual([expectedFile]);

    // The arrow lists this Mac's applications for the file; the default one
    // goes through the system as well.
    const more = drawer.locator("[data-open-more]");
    await expect(more).toBeEnabled({ timeout: 15_000 });
    await more.click();
    const menu = page.locator(".open-with-menu");
    await expect(menu).toBeVisible({ timeout: 15_000 });
    await expect(menu.getByRole("menuitem", { name: "默认应用" })).toBeVisible();
    await menu.getByRole("menuitem", { name: "默认应用" }).click();
    await expect.poll(async () => (await native.evaluate(() => globalThis.openedPaths)).length).toBe(1);

    // A path the backend cannot resolve, or an application the host did not
    // list for the file, is refused, not opened.
    const refused = await page.evaluate(async () => {
      const attempt = async (target, appId) => {
        try {
          await window.formicandDesktop.files.open("desktop-artifact", target, appId);
          return "opened";
        } catch (error) {
          return error.message;
        }
      };
      return [
        await attempt({ source: "artifact", path: "../../config.json" }),
        await attempt({ source: "artifact", path: "报告.md" }, "/System/Applications/Calculator.app"),
        await attempt({ source: "elsewhere", path: "报告.md" })
      ];
    });
    for (const outcome of refused) expect(outcome).not.toBe("opened");
    expect(await native.evaluate(() => globalThis.openedPaths)).toHaveLength(1);

    await drawer.locator("[data-close-drawer]").click();
    await page.evaluate(() => localStorage.setItem("svg-preview-probe", "untouched"));
    await panel.locator('[data-artifact="picture.svg"]').click();
    const image = drawer.locator(".artifact-image img");
    await expect(image).toBeVisible();
    await expect.poll(() => image.evaluate((element) => element.naturalWidth)).toBe(20);
    expect(await page.evaluate(() => localStorage.getItem("svg-preview-probe"))).toBe("untouched");
    await page.keyboard.press("Escape");
    await expect(image).toBeHidden();

    await panel.locator('[data-artifact="document.pdf"]').click();
    await expect(
      drawer.locator(".drawer-pdf-page img").or(drawer.getByText("无法预览这个 PDF。", { exact: true }))
    ).toBeVisible();
    const link = drawer.getByRole("link", { name: "下载", exact: true });
    await expect(link).toHaveAttribute("href", /artifact\?.*download=1/);
    const file = join(root, "downloaded.pdf");
    await native.evaluate(({ BrowserWindow }, target) => {
      const window = BrowserWindow.getAllWindows().find((win) =>
        win.webContents.getURL().startsWith("http://127.0.0.1:")
      );
      window.webContents.session.once("will-download", (_event, item) => {
        item.setSavePath(target);
        item.once("done", (_event, state) => {
          globalThis.fixturePdfDownload = { state, type: item.getMimeType() };
        });
      });
    }, file);
    await link.click();
    await expect
      .poll(() => native.evaluate(() => globalThis.fixturePdfDownload))
      .toEqual({ state: "completed", type: "application/pdf" });
    expect(await readFile(file)).toEqual(pdf);
  } finally {
    await native?.close();
    await stopNativeBackend(root);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
