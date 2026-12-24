import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { chromium } from "@playwright/test";
import { readUiIcons } from "../../scripts/ui-icons.mjs";

// Everything in the READMEs around the banner: the download button, role
// portraits and feature cards. Raw app captures passed as arguments, named
// like workspace-zh-light.png, also become the framed screenshots.
const assets = new URL("../assets/", import.meta.url);
const brand = new URL("../../web/assets/brand/", import.meta.url);
const icons = await readUiIcons();
function glyph(name, attributes) {
  const symbol = icons.get(name);
  if (!symbol) throw new Error(`Missing icon: ${name}`);
  return symbol
    .replace(/^<symbol\s+id="[^"]+"/, `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}`)
    .replace(/<\/symbol>$/, "</svg>");
}

// The alt text in each README repeats these words; change both together. Chinese
// lines break at the comma so that no single character is left on its own.
const features = {
  delivery: {
    icon: "git-branch",
    zh: ["从试改到交付", "同一条会话里试改、看差异、做审查，<br>满意再合入。"],
    en: ["From a draft to delivery", "Try a change, inspect the diff and get a review in one conversation."]
  },
  files: {
    icon: "file-text",
    zh: ["边看文件边聊", "报告、文档和代码在右侧打开，<br>左边接着追问。"],
    en: ["Read files as you chat", "Open reports and code on the right. Keep asking on the left."]
  },
  computers: {
    icon: "crown",
    zh: ["跨电脑派活", "让 Queen 把任务交给另一台电脑，<br>也可以自己切过去。"],
    en: ["Work across computers", "Ask Queen to send a task to another computer, or switch to it."]
  },
  browser: {
    icon: "browser-tabs",
    zh: ["在浏览器里提问", "选几个网页一起问，<br>点引用编号就能核对原文。"],
    en: ["Ask about web pages", "Ask about several pages, then follow citations to the source."]
  }
};

const roles = {
  maestro: "overview.webp",
  executor: "agents/02-cobalt.webp",
  reviewer: "agents/07-brass.webp",
  queen: "queen-icon.png"
};
const labels = { zh: "下载 Formicand", en: "Download Formicand" };

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
  // A page on disk may load the images next to it.
  await page.goto(new URL("index.html", import.meta.url).href);

  async function capture(file, html, scale = 2) {
    await page.setContent(`<style>*{box-sizing:border-box}body{margin:0}</style>${html}`);
    await page.evaluate(async () => {
      await Promise.all(Array.from(document.images, (image) => image.decode()));
      await document.fonts.ready;
    });
    const box = await page.locator("body > :last-child").boundingBox();
    const width = Math.ceil(box.width),
      height = Math.ceil(box.height);
    const { data } = await session.send("Page.captureScreenshot", {
      format: "webp",
      quality: 94,
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width, height, scale }
    });
    await writeFile(new URL(file, assets), Buffer.from(data, "base64"));
  }

  for (const [language, text] of Object.entries(labels))
    for (const [scheme, ink, paper] of [
      ["light", "#1a1b1d", "#fff"],
      ["dark", "#fafafa", "#151618"]
    ])
      await capture(
        `readme/download-${language}-${scheme}.webp`,
        `<style>
          .button{display:inline-flex;align-items:center;gap:10px;height:52px;padding:0 24px 0 20px;border-radius:26px;background:${ink};color:${paper};font:600 18px/1 -apple-system,"PingFang SC",sans-serif;white-space:nowrap}
          svg{width:22px;height:22px;flex:none}
          i{width:1px;height:20px;margin:0 4px;background:currentColor;opacity:.25}
          .os{width:18px;height:18px;opacity:.8}
        </style>
        <div class="button">${glyph("download", 'color="#fa570e"')}${text}<i></i>${[
          "macos",
          "windows",
          "linux"
        ]
          .map((os) => glyph(`os-${os}`, 'class="os"'))
          .join("")}</div>`
      );

  // Text, border and spacing are all drawn into the card, so it looks the same in
  // every Markdown reader. The clear edge keeps neighbouring cards apart.
  for (const [name, { icon, ...copy }] of Object.entries(features))
    for (const [language, [title, detail]] of Object.entries(copy))
      for (const [scheme, ink, muted, paper, line, tile] of [
        ["light", "#1a1b1d", "#5d6066", "#fafafa", "#1a1b1d1a", "#fa570e17"],
        ["dark", "#fafafa", "#a5a8ae", "#1a1b1e", "#ffffff1f", "#fa570e2b"]
      ])
        await capture(
          `readme/card-${name}-${language}-${scheme}.webp`,
          `<style>
            .edge{width:408px;padding:6px}
            .card{display:flex;align-items:center;gap:16px;height:108px;padding:20px;border:1px solid ${line};border-radius:18px;background:${paper};color:${ink};font:15px/22px -apple-system,"PingFang SC",sans-serif}
            .tile{display:grid;place-items:center;flex:none;width:44px;height:44px;border-radius:13px;background:${tile}}
            svg{width:24px;height:24px}
            b{display:block;margin-bottom:3px;font-size:17px;font-weight:600}
            span{color:${muted};text-wrap:pretty}
          </style>
          <div class="edge"><div class="card"><div class="tile">${glyph(icon, 'color="#fa570e"')}</div><div><b>${title}</b><span>${detail}</span></div></div></div>`
        );

  for (const [role, file] of Object.entries(roles)) {
    const src = new URL(file, brand).href;
    // Maestro and Queen are cut-out objects; the ants already have a backdrop.
    const object = role === "maestro" || role === "queen";
    await capture(
      `readme/role-${role}.webp`,
      `<style>
        .role{display:grid;place-items:center;width:72px;height:72px;border-radius:20px;overflow:hidden;background:linear-gradient(#e4e6ea,#c9ccd2)}
        img{width:${object ? 58 : 74}px}
      </style>
      <div class="role"><img src="${src}"></div>`
    );
  }

  for (const input of process.argv.slice(2)) {
    const name = basename(input).replace(/\.\w+$/, "");
    const scheme = name.match(/-(light|dark)$/)?.[1];
    if (!scheme) throw new Error(`Name the capture <page>-<language>-light or -dark: ${input}`);
    const image = `data:image/${input.split(".").at(-1)};base64,${await readFile(input, "base64")}`;
    await page.setContent(`<img src="${image}">`);
    const width = await page.evaluate(async () => {
      await document.images[0].decode();
      return document.images[0].naturalWidth;
    });
    // The frame is drawn at the size the app was captured from, 1440 points wide.
    await capture(
      `screenshots/${name}.webp`,
      `<style>
        .frame{position:relative;width:1440px;border-radius:20px;overflow:hidden}
        .frame::after{content:"";position:absolute;inset:0;border-radius:inherit;border:1.5px solid ${scheme === "light" ? "#1a1b1d24" : "#ffffff2e"}}
        img{display:block;width:100%}
      </style>
      <div class="frame"><img src="${image}"></div>`,
      width / 1440
    );
  }
} finally {
  await browser.close();
}
