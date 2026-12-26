import { createReadStream } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { animation } from "./webp.mjs";

// The README animations: every page in motion/ is drawn frame by frame and packed as an animated WebP.
//   node docs/hero/motion.mjs                  render everything
//   node docs/hero/motion.mjs build queen      render some scenes
//   node docs/hero/motion.mjs --preview        serve the pages for a browser
//   node docs/hero/motion.mjs --sheet=dir ...  save a contact sheet per scene instead
const root = fileURLToPath(new URL("../../", import.meta.url));
const output = join(root, "docs/assets/motion");

const languages = ["zh", "en"];
const schemes = ["light", "dark"];
// What each scene is rendered for. Scenes without words are shared by both READMEs.
const scenes = {
  hero: { schemes, quality: 58, frame: 50 },
  themes: { languages, scale: 1 },
  build: { languages, schemes },
  queen: { languages, schemes },
  reply: { languages, schemes },
  browser: { languages, schemes },
  models: { schemes },
  fonts: { schemes },
  icons: { schemes, frame: 50 }
};
const FRAME = 40;
const QUALITY = 66;
const WORKERS = 7;

const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".png": "image/png",
  ".woff2": "font/woff2"
};
const server = createServer(async (request, response) => {
  const path = join(root, normalize(decodeURIComponent(new URL(request.url, "http://localhost").pathname)));
  const file = await stat(path).catch(() => undefined);
  if (!file?.isFile()) return response.writeHead(404).end();
  response.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" });
  createReadStream(path).pipe(response);
});
const flags = process.argv.slice(2);
const preview = flags.includes("--preview");
await new Promise((done) => server.listen(preview ? 4173 : 0, "127.0.0.1", done));
const base = `http://127.0.0.1:${server.address().port}/docs/hero/motion/`;

const only = (name) => flags.find((flag) => flag.startsWith(`--${name}=`))?.slice(name.length + 3);
const wanted = flags.filter((flag) => !flag.startsWith("--"));
for (const name of wanted) if (!scenes[name]) throw new Error(`No such scene: ${name}`);

const jobs = Object.entries(scenes)
  .filter(([name]) => !wanted.length || wanted.includes(name))
  .flatMap(([name, options]) =>
    (options.languages ?? [""]).flatMap((lang) =>
      (options.schemes ?? [""]).map((scheme) => ({
        name,
        lang,
        scheme,
        options,
        file: [name, lang, scheme].filter(Boolean).join("-")
      }))
    )
  )
  .filter(
    ({ lang, scheme }) =>
      (!only("lang") || !lang || lang === only("lang")) &&
      (!only("scheme") || !scheme || scheme === only("scheme"))
  );

async function open(browser, { name, lang, scheme, options }) {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: options.scale ?? 1.25
  });
  page.on("pageerror", (error) => console.error(`${name}: ${error.message}`));
  await page.goto(`${base}${name}.html?render&lang=${lang || "en"}&scheme=${scheme || "light"}`);
  await page.waitForFunction(() => window.ready && window.scene);
  await page.evaluate(() => window.ready());
  return page;
}

async function render(job) {
  const began = Date.now();
  // One browser each: pages of one browser wait for each other to be drawn.
  const browser = await chromium.launch({ args: ["--use-angle=metal"] });
  try {
    await capture(browser, job, began);
  } finally {
    await browser.close();
  }
}

async function capture(browser, job, began) {
  const page = await open(browser, job);
  const { duration, poster } = await page.evaluate(() => window.scene);
  const stage = page.locator(".stage");
  const clip = await stage.boundingBox();
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
  const shot = async (at) => {
    await page.evaluate((now) => window.seek(now), at);
    const { data } = await session.send("Page.captureScreenshot", {
      format: "png",
      optimizeForSpeed: true,
      clip: { ...clip, scale: 1 }
    });
    return data;
  };
  const frame = job.options.frame ?? FRAME;

  if (only("sheet")) {
    const count = Number(only("count") ?? 12);
    const shots = [];
    const moments =
      only("at")?.split(",").map(Number) ??
      Array.from({ length: count }, (_, index) => Math.round((duration * index) / count));
    for (const at of moments) {
      shots.push([at, await shot(at)]);
    }
    await page.setViewportSize({ width: 1500, height: 900 });
    await page.setContent(
      `<body style="margin:0;display:grid;grid-template-columns:repeat(${only("columns") ?? 3},1fr);gap:8px;background:${job.scheme === "dark" ? "#0d1117" : "#fff"};font:12px sans-serif;color:#888">` +
        shots
          .map(
            ([at, data]) =>
              `<div>${at}<img style="width:100%;display:block" src="data:image/png;base64,${data}"></div>`
          )
          .join("")
    );
    await page.screenshot({ path: join(only("sheet"), `${job.file}.png`), fullPage: true, scale: "css" });
    return page.close();
  }

  // The loop starts at its poster: that is the only picture a viewer without animation shows.
  const movie = animation(await browser.newPage(), (job.options.quality ?? QUALITY) / 100);
  for (let at = 0; at < duration; at += frame) await movie.frame(await shot((poster + at) % duration), frame);
  const file = movie.file();
  await writeFile(join(output, `${job.file}.webp`), file);
  const seconds = ((Date.now() - began) / 1000).toFixed(0);
  console.log(`${job.file}  ${(file.length / 1024).toFixed(0)} KB  ${movie.length} frames  ${seconds} s`);
}

if (preview)
  for (const { name, lang, scheme } of jobs) console.log(`${base}${name}.html?lang=${lang}&scheme=${scheme}`);
else {
  await mkdir(output, { recursive: true });
  const queue = [...jobs];
  await Promise.all(
    Array.from({ length: Math.min(WORKERS, queue.length) }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) await render(job);
    })
  );
  server.close();
}
