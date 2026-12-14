import { fixtureRequest, test, expect } from "./renderer-test.js";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { configureMerge, seedArtifact, seedRequirement } from "./p45-requirement-fixture.js";

/** A small Word document: a red bold run, a bullet in the Symbol font, a table and an outside link. */
async function wordDocument() {
  const zip = new JSZip();
  const w = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const r = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
  );
  zip.file(
    "_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
  );
  zip.file(
    "word/_rels/document.xml.rels",
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/report" TargetMode="External"/><Relationship Id="rBad" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/></Relationships>'
  );
  const cell = (text) => `<w:tc><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8"?><w:document ${w} ${r}><w:body>` +
      '<w:p><w:r><w:t xml:space="preserve">活跃用户达到 </w:t></w:r><w:r><w:rPr><w:b/><w:color w:val="C0392B"/></w:rPr><w:t>128 万</w:t></w:r></w:p>' +
      '<w:p><w:hyperlink r:id="rLink"><w:r><w:t>完整报告</w:t></w:r></w:hyperlink><w:r><w:t xml:space="preserve"> </w:t></w:r><w:hyperlink r:id="rBad"><w:r><w:t>脚本链接</w:t></w:r></w:hyperlink></w:p>' +
      `<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:color="4472C4"/><w:bottom w:val="single" w:sz="4" w:color="4472C4"/><w:insideH w:val="single" w:sz="4" w:color="4472C4"/></w:tblBorders></w:tblPr><w:tr>${cell("渠道")}${cell("新增用户")}</w:tr><w:tr>${cell("应用商店")}${cell("52,300")}</w:tr></w:tbl>` +
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>'
  );
  return zip.generateAsync({ type: "nodebuffer" });
}

/** A workbook with a merged title, a filled header, currency and date formats, a formula and a second sheet. */
async function workbook() {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("销售明细");
  sheet.mergeCells("A1:C1");
  sheet.getCell("A1").value = "第三季度销售";
  sheet.getCell("A1").font = { bold: true, size: 14 };
  sheet.getCell("A1").alignment = { horizontal: "center" };
  sheet.getRow(2).values = ["日期", "数量", "金额"];
  for (const cell of ["A2", "B2", "C2"]) {
    sheet.getCell(cell).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF2F6FDE" } };
    sheet.getCell(cell).font = { bold: true, color: { argb: "FFFFFFFF" } };
  }
  sheet.getCell("A3").value = new Date(Date.UTC(2026, 6, 1));
  sheet.getCell("A3").numFmt = "yyyy-mm-dd";
  sheet.getCell("B3").value = 78;
  sheet.getCell("C3").value = { formula: "B3*199", result: 15522 };
  sheet.getCell("C3").numFmt = '"¥"#,##0';
  sheet.getColumn(1).width = 14;
  sheet.views = [{ state: "frozen", ySplit: 2 }];
  book.addWorksheet("区域汇总").addRow(["华东", 812000]);
  return Buffer.from(await book.xlsx.writeBuffer());
}

test("Word and Excel artifacts are drawn in the preview, and a damaged one falls back", async ({ page }) => {
  test.setTimeout(120_000);
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    const directory = join(dashboard.root, "project");
    await mkdir(directory, { recursive: true });
    const created = await fixtureRequest(page, "post", `${dashboard.base}/api/projects`, {
      data: { projectName: "文档预览", projectDirectory: directory }
    });
    expect(created.status()).toBeLessThan(300);
    const project = (await created.json()).project;
    await configureMerge(page, dashboard, project, directory);
    const records = await seedRequirement(page, dashboard, project, { phase: "review", title: "文档预览" });
    const taskId = records.session.taskId;
    await seedArtifact(page, dashboard, taskId, "报告.docx", await wordDocument());
    await seedArtifact(page, dashboard, taskId, "销售.xlsx", await workbook());
    await seedArtifact(page, dashboard, taskId, "损坏.docx", Buffer.from("not a zip"));

    await page.goto(`${dashboard.base}/?task=${encodeURIComponent(taskId)}`);
    await page.locator("#output-pane-toggle").click();
    const panel = page.locator("[data-requirement-panel]");
    const drawer = page.locator("#artifact-drawer");

    await panel.locator('[data-artifact="报告.docx"]').click();
    await expect(drawer.locator('.office-view[data-state="ready"]')).toBeVisible();
    const page1 = drawer.locator("section.docx").first();
    await expect(page1).toContainText("活跃用户达到");
    await drawer.locator("[data-find-file]").click();
    await drawer.getByRole("searchbox").fill("活跃用户");
    await expect(drawer.locator("[data-find-count]")).toHaveText("1 / 1");
    await page.keyboard.press("Escape");
    const highlight = page1.getByText("128 万");
    await expect(highlight).toHaveCSS("color", "rgb(192, 57, 43)");
    await expect(highlight).toHaveCSS("font-weight", "700");
    await expect(page1.locator("table td")).toHaveText(["渠道", "新增用户", "应用商店", "52,300"]);
    // The document reads in one column the drawer's width, without a sideways scroll.
    const content = drawer.locator(".drawer-content");
    expect(await content.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    // A web link opens outside; a script link is no link at all.
    await expect(page1.getByRole("link", { name: "完整报告" })).toHaveAttribute("target", "_blank");
    await expect(page1.getByText("脚本链接").locator("xpath=ancestor-or-self::a[@href]")).toHaveCount(0);
    // The extracted-text notice belongs to the text view only.
    await expect(drawer.locator(".artifact-preview-note")).toHaveCount(0);

    await drawer.locator("[data-reader-files]").click();
    await drawer.locator('[data-artifact="销售.xlsx"]').click();
    const sheet = drawer.locator(".office-sheet-grid");
    await expect(sheet.locator("td", { hasText: "第三季度销售" })).toHaveAttribute("colspan", "3");
    await expect(sheet.locator("td", { hasText: "日期" })).toHaveCSS("background-color", "rgb(47, 111, 222)");
    const used = (row) => sheet.locator("tbody tr").nth(row).locator("td:not(.office-sheet-pad)");
    await expect(used(2)).toHaveText(["2026-07-01", "78", "¥15,522"]);
    // Empty cells past the used range fill the drawer, without a sideways scroll.
    await expect(sheet.locator("thead th", { hasText: /^D$/ })).toBeVisible();
    expect(await sheet.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await expect(sheet.locator("td", { hasText: "¥15,522" })).toHaveCSS("text-align", "right");
    // The frozen header rows stay while the sheet scrolls.
    await expect(sheet.locator("td", { hasText: "日期" })).toHaveCSS("position", "sticky");
    const tabs = drawer.locator(".office-sheet-tabs [role=tab]");
    await expect(tabs).toHaveText(["销售明细", "区域汇总"]);
    await drawer.locator("[data-find-file]").click();
    await drawer.getByRole("searchbox").fill("华东");
    await expect(drawer.locator("[data-find-count]")).toHaveText("无匹配");
    await tabs.nth(1).click();
    await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(used(0)).toHaveText(["华东", "812000"]);
    await expect(drawer.locator("[data-find-count]")).toHaveText("1 / 1", { timeout: 2000 });
    await page.keyboard.press("Escape");

    // Switching back reuses the drawn document.
    await drawer.locator('[data-drawer-file="报告.docx"]').click();
    await expect(drawer.locator('.office-view[data-state="ready"] section.docx').first()).toContainText(
      "活跃用户达到"
    );

    await drawer.locator('[data-drawer-file="销售.xlsx"]').click();
    await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(used(0)).toHaveText(["华东", "812000"]);
    await drawer.locator("[data-reader-files]").click();
    await drawer.locator('[data-artifact="损坏.docx"]').click();
    await expect(drawer.locator("[data-office-view]")).toHaveCount(0);
    await expect(drawer.locator(".artifact-download-card")).toBeVisible();
  } finally {
    await dashboard.stop();
  }
});
