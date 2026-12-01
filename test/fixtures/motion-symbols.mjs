import { expect } from "@playwright/test";
import { sampleScreen } from "./motion-screen.mjs";

export async function sampleOccludedGlyph({ app, page, probe }, selector) {
  await page
    .locator(selector)
    .first()
    .evaluate((el) => {
      const b = el.getBoundingClientRect();
      const cover = document.createElement("div");
      cover.id = "motion-symbol-cover";
      Object.assign(cover.style, {
        position: "fixed",
        left: b.left - 6 + "px",
        top: b.top - 6 + "px",
        width: b.width + 12 + "px",
        height: b.height + 12 + "px",
        zIndex: "2147483647",
        pointerEvents: "none",
        background: "var(--color-bg)"
      });
      document.body.append(cover);
    });
  try {
    await expect(page.locator(selector).first()).not.toHaveAttribute("data-native-motion", /.+/);
    const [shot] = await sampleScreen(app, page, probe, [selector], 3);
    expect(
      shot.frames.every((f) => f.ink === 0),
      "the cover hides both web and native ink"
    ).toBe(true);
    return { physicalFrames: shot.frames.length, background: shot.frames[0].background };
  } finally {
    await page.locator("#motion-symbol-cover").evaluate((el) => el.remove());
  }
}

// Rasterize the SVG that the production UI references, off screen, and compare
// its silhouette with the physical pixels over the scale/opacity keyframes.
async function matchCheckGlyph(glyph, shot, kind, info) {
  const { masks, color } = await glyph.evaluate(
    (svg, layout) => {
      const use = svg.querySelector("use");
      const symbol = document.querySelector(layout.kind === "checked" ? "#i-circle-check" : "#i-check");
      const css = getComputedStyle(use);
      const size = parseFloat(getComputedStyle(svg).width) * devicePixelRatio;
      const canvas = document.createElement("canvas");
      canvas.width = layout.width;
      canvas.height = layout.height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const masks = [];
      // The capture is asynchronous to WAAPI. A 0.15 scale gap on a 19px
      // circle moves its thin stroke by more than one physical pixel.
      for (let step = 0; step <= 26; step++) {
        const zoom = 0.5 + step * 0.025;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.save();
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.scale((size * zoom) / 24, (size * zoom) / 24);
        ctx.translate(-12, -12);
        ctx.strokeStyle = "white";
        ctx.lineWidth = parseFloat(css.strokeWidth);
        ctx.lineJoin = css.strokeLinejoin;
        ctx.lineCap = css.strokeLinecap;
        for (const part of symbol.children) {
          const path = new Path2D(part.getAttribute("d") || "");
          if (part.localName === "circle")
            path.arc(
              Number(part.getAttribute("cx")),
              Number(part.getAttribute("cy")),
              Number(part.getAttribute("r")),
              0,
              Math.PI * 2
            );
          ctx.stroke(path);
        }
        ctx.restore();
        masks.push(
          Array.from(
            ctx.getImageData(0, 0, canvas.width, canvas.height).data.filter((_, n) => n % 4 === 3),
            (a) => a / 255
          )
        );
      }
      return {
        masks,
        color: css.color
          .match(/[\d.]+/g)
          .slice(0, 3)
          .map(Number)
      };
    },
    { width: shot.width, height: shot.height, kind }
  );
  const matches = [],
    errors = [];
  for (const f of shot.frames) {
    const bg = [f.background >> 16, (f.background >> 8) & 255, f.background & 255];
    const d = color.map((v, i) => v - bg[i]);
    const energy = d.reduce((sum, v) => sum + v * v, 0);
    const pixels = Buffer.from(f.bgra, "base64");
    const signal = [];
    for (let i = 0; i < pixels.length; i += 4) {
      const rgb = [pixels[i + 2], pixels[i + 1], pixels[i]];
      const a = Math.max(0, Math.min(1, rgb.reduce((s, v, c) => s + (v - bg[c]) * d[c], 0) / energy));
      signal.push(a);
      if (a > 0.15) errors.push(Math.max(...rgb.map((v, c) => Math.abs(v - bg[c] - a * d[c]))));
    }
    let best = 0;
    for (const mask of masks)
      for (const dx of [-1, 0, 1])
        for (const dy of [-1, 0, 1]) {
          let dot = 0,
            aa = 0,
            bb = 0;
          for (let y = 2; y < shot.height - 2; y++)
            for (let x = 2; x < shot.width - 2; x++) {
              const a = signal[y * shot.width + x],
                b = mask[(y + dy) * shot.width + x + dx] || 0;
              aa += a * a;
              bb += b * b;
              dot += a * b;
            }
          if (aa && bb) best = Math.max(best, dot / Math.sqrt(aa * bb));
        }
    matches.push(best);
    delete f.bgra;
  }
  const result = { matches, minSimilarity: Math.min(...matches), maxHueError: Math.max(...errors) };
  await info.attach(kind + "-shape-and-ink", {
    body: JSON.stringify(result),
    contentType: "application/json"
  });
  expect(result.minSimilarity, kind + " matches its original SVG geometry").toBeGreaterThan(0.72);
  expect(result.maxHueError, kind + " uses the theme foreground").toBeLessThan(12);
  return result;
}

export async function sampleCopyFeedback({ app, page, probe, info, native }) {
  const message = page.locator(".chat-message.user").last();
  await message.hover();
  const button = message.locator("[data-user-copy]");
  const glyph = button.locator("svg");
  await page.evaluate(() => {
    // Leave the user's clipboard alone while running the product copy action.
    Object.defineProperty(navigator.clipboard, "writeText", { configurable: true, value: async () => {} });
    document.documentElement.style.setProperty("--motion-copy", "1200ms");
    const animate = Element.prototype.animate;
    const records = [];
    window.motionCopy = {
      records,
      restore: () => {
        Element.prototype.animate = animate;
      }
    };
    Element.prototype.animate = function (...args) {
      const animation = animate.apply(this, args);
      if (this.closest("[data-user-copy] svg")) {
        const record = { animation, state: "playing" };
        records.push(record);
        animation.finished.then(
          () => {
            record.state = "finished";
          },
          () => {
            record.state = "cancelled";
          }
        );
      }
      return animation;
    };
  });
  async function visibleCheck() {
    await expect(glyph.locator("use")).toHaveAttribute("href", "#i-check");
    if (native) await expect(glyph).toHaveAttribute("data-native-motion", "copied");
    else {
      await expect(glyph).not.toHaveAttribute("data-native-motion", /.+/);
      expect(
        await glyph.evaluate((el) =>
          el.getAnimations({ subtree: true }).some((a) => a.playState === "running")
        )
      ).toBe(true);
    }
  }
  const state = (index) => page.evaluate((index) => window.motionCopy.records[index]?.state, index);
  try {
    await button.click();
    await visibleCheck();
    const [shot] = await sampleScreen(
      app,
      page,
      probe,
      ["[data-user-copy] svg"],
      8,
      info.outputPath("message-copied.png"),
      { pixels: true }
    );
    shot.svg = await matchCheckGlyph(glyph, shot, "copied", info);
    expect(shot.frames.every((f) => f.ink > 0)).toBe(true);
    expect(new Set(shot.frames.map((f) => f.hash)).size).toBeGreaterThan(2);
    // The native layer and web timeline must close together without hiding the
    // persistent check or the copy icon which returns after the feedback timeout.
    await expect.poll(() => state(0)).toBe("finished");
    await expect(glyph).not.toHaveAttribute("data-native-motion", /.+/);
    await expect(glyph.locator("use")).toHaveAttribute("href", "#i-copy");
    await button.click();
    await visibleCheck();
    await page.evaluate(() => window.motionCopy.records.at(-1).animation.cancel());
    await expect.poll(() => state(1)).toBe("cancelled");
    await expect(glyph).not.toHaveAttribute("data-native-motion", /.+/);
    await button.click();
    await visibleCheck();
    await button.click();
    await visibleCheck();
    expect(await page.evaluate(() => window.motionCopy.records.length)).toBe(4);
    await expect.poll(() => state(3)).toBe("finished");
    await expect(glyph).not.toHaveAttribute("data-native-motion", /.+/);
    await expect(glyph.locator("use")).toHaveAttribute("href", "#i-copy");
    await page.evaluate(() => document.documentElement.style.setProperty("--motion-copy", "3000ms"));
    await button.click();
    await visibleCheck();
    shot.occluded = await sampleOccludedGlyph({ app, page, probe }, "[data-user-copy] svg");
    await expect(glyph.locator("use")).toHaveAttribute("href", "#i-copy");
    await expect(glyph).not.toHaveAttribute("data-native-motion", /.+/);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await button.click();
    await expect(glyph.locator("use")).toHaveAttribute("href", "#i-check");
    await expect(glyph).not.toHaveAttribute("data-native-motion", /.+/);
    expect(await page.evaluate(() => window.motionCopy.records.length)).toBe(5);
    return shot;
  } finally {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.evaluate(() => window.motionCopy.restore());
  }
}

export async function sampleWalkingAnt({ app, page, probe, info, native }) {
  const host = ".thinking-spinner.ant-mark";
  const ant = page.locator(host).first();
  if (native) {
    await expect(ant).toHaveAttribute("data-native-motion", "ant");
    await expect(ant.locator(".ant-frames")).toHaveCSS("opacity", "0");
  } else {
    await expect(ant).not.toHaveAttribute("data-native-motion", /.+/);
    await expect(ant.locator(".ant-frames")).toHaveCSS("opacity", "1");
  }
  await expect(ant.locator(".ant-mark-svg")).toHaveCSS("opacity", "1");
  await expect(ant.locator(".ant-feeler").first()).toHaveCSS("opacity", "0.45");
  const [s] = await sampleScreen(
    app,
    page,
    probe,
    [host],
    32,
    info.outputPath(native ? "ant-native.png" : "ant-web.png"),
    { pixels: true }
  );
  const reference = await ant.evaluate(
    async (el, layout) => {
      const box = el.getBoundingClientRect();
      const strip = new Image();
      strip.src = new URL(
        "../brand/working-ant-20fps.png",
        new URL("/assets/ui/native-motion.js", location.href)
      ).href;
      await strip.decode();
      const px = devicePixelRatio;
      const x = box.x * px - Math.round((box.x - 3) * px);
      const y = box.y * px - Math.round((box.y - 3) * px);
      const w = box.width * px,
        h = box.height * px;
      const canvas = document.createElement("canvas");
      canvas.width = layout.width;
      canvas.height = layout.height;
      const pen = canvas.getContext("2d", { willReadFrequently: true });
      const frames = strip.naturalWidth / strip.naturalHeight;
      const masks = [];
      for (let i = 0; i < frames; i++) {
        pen.clearRect(0, 0, canvas.width, canvas.height);
        pen.drawImage(
          strip,
          i * strip.naturalHeight,
          0,
          strip.naturalHeight,
          strip.naturalHeight,
          x,
          y,
          w,
          h
        );
        const rgba = pen.getImageData(0, 0, canvas.width, canvas.height).data;
        masks.push(
          Array.from(
            rgba.filter((_, n) => n % 4 === 3),
            (alpha) => alpha / 255
          )
        );
      }
      return {
        x,
        y,
        w,
        h,
        masks,
        color: getComputedStyle(el)
          .color.match(/[\d.]+/g)
          .slice(0, 3)
          .map(Number)
      };
    },
    { width: s.width, height: s.height }
  );
  expect(reference.masks).toHaveLength(24);
  const { x, y, w, h, color } = reference;
  const tint = [],
    similarity = [],
    matches = [],
    feelers = [];
  for (const f of s.frames) {
    const bg = [f.background >> 16, (f.background >> 8) & 255, f.background & 255];
    const delta = color.map((v, i) => v - bg[i]);
    const energy = delta.reduce((sum, v) => sum + v * v, 0);
    const bytes = Buffer.from(f.bgra, "base64");
    expect(bytes.length).toBe(s.width * s.height * 4);
    const coverage = [];
    for (let i = 0; i < s.width * s.height; i++) {
      const rgb = [bytes[4 * i + 2], bytes[4 * i + 1], bytes[4 * i]];
      const a = Math.max(0, Math.min(1, rgb.reduce((sum, v, c) => sum + (v - bg[c]) * delta[c], 0) / energy));
      coverage.push(a);
      const col = (i % s.width) + 0.5,
        row = Math.floor(i / s.width) + 0.5;
      if (col >= x && col < x + w && row >= y && row < y + h && a > 0.12)
        tint.push(Math.max(...rgb.map((v, c) => Math.abs(v - bg[c] - a * delta[c]))));
    }
    // The separated bulb tips are stationary SVG circles. The walking atlas contains neither.
    feelers.push(
      ...[
        [0.66, 0.14],
        [0.14, 0.66]
      ].map(([u, v]) => {
        const col = Math.floor(x + w * u),
          row = Math.floor(y + h * v);
        return Math.max(
          ...[-1, 0, 1].flatMap((dy) => [-1, 0, 1].map((dx) => coverage[(row + dy) * s.width + col + dx]))
        );
      })
    );
    // Compare the central body against every original alpha mask. A one-pixel
    // registration search accommodates compositing and Chromium's independent rounding.
    let best = -1,
      frame = -1;
    for (const [index, mask] of reference.masks.entries()) {
      for (const dx of [-1, 0, 1])
        for (const dy of [-1, 0, 1]) {
          let union = 0,
            overlap = 0;
          for (let row = Math.ceil(y + 0.22 * h); row < y + 0.97 * h; row++)
            for (let col = Math.ceil(x + 0.22 * w); col < x + 0.97 * w; col++) {
              const a = coverage[row * s.width + col],
                b = mask[(row + dy) * s.width + col + dx] || 0;
              union += Math.max(a, b);
              overlap += Math.min(a, b);
            }
          const score = overlap / union;
          if (score > best) {
            best = score;
            frame = index;
          }
        }
    }
    similarity.push(best);
    matches.push(frame);
    delete f.bgra;
  }
  const result = {
    shot: s,
    atlasMatches: matches,
    minimumBodyOverlap: Math.min(...similarity),
    maxHueError: Math.max(...tint),
    minimumFeeler: Math.min(...feelers)
  };
  await info.attach(native ? "ant-native-atlas" : "ant-web-atlas", {
    body: JSON.stringify(result),
    contentType: "application/json"
  });
  expect(
    result.minimumBodyOverlap,
    "screen silhouette overlaps an original walking-ant frame"
  ).toBeGreaterThan(0.55);
  expect(new Set(matches).size, "different original atlas poses reach the screen").toBeGreaterThan(3);
  expect(result.minimumFeeler, "stationary web feelers remain visible").toBeGreaterThan(0.12);
  expect(result.maxHueError, "only theme-colored ant ink").toBeLessThan(12);
  return result;
}

// Let the actual requirement controller receive consecutive review snapshots.
// The check's graphic, transition, re-rendering and viewport come from the application.
export async function sampleRequirementCheck({ app, page, probe, info, native }) {
  const id = await page.locator(".conversation-item.active[data-task]").getAttribute("data-task");
  // The desktop transport binds fetch at startup, before the dashboard module loads.
  await page.addInitScript((taskId) => {
    const realFetch = window.fetch.bind(window);
    window.motionReviewPassed = false;
    window.fetch = (input, options) => {
      const path = new URL(
        typeof input === "string" || input instanceof URL ? input : input.url,
        location.href
      ).pathname;
      let body;
      if (/^\/api\/projects\/[^/]+\/main-sessions$/.test(path))
        body = { sessions: [{ taskId, currentRequirementId: "motion-requirement" }] };
      else if (path.endsWith("/ledger/motion-requirement"))
        body = { requirement: { requirementId: "motion-requirement", title: "Motion acceptance" } };
      else if (/^\/api\/projects\/[^/]+\/deliveries$/.test(path))
        body = {
          view: {
            development: { status: "active", completionCriteria: ["Motion complete", "Second criterion"] },
            reviews: [
              { reviewId: "motion-review", state: window.motionReviewPassed ? "passed" : "in_review" }
            ]
          }
        };
      if (body) return Promise.resolve(Response.json(body));
      return realFetch(input, options);
    };
  }, id);
  // The currently open task may have already cached its absence of a requirement.
  await page.reload();
  await expect(page.locator(".conversation-item.active")).toHaveAttribute("data-task", id);
  const toggle = page.locator("#output-pane-toggle");
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const selector = "[data-requirement-panel] .rp-check .ui-icon";
  const row = page.locator("[data-requirement-panel] .rp-check").first();
  const glyph = page.locator(selector).first();
  try {
    await expect(row).toHaveAttribute("data-checked", "false", { timeout: 20_000 });
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--motion-check", "4000ms");
      document.documentElement.style.setProperty("--motion-stagger", "500ms");
    });
    await page.evaluate(() => {
      window.motionReviewPassed = true;
    });
    await expect(row).toHaveAttribute("data-checked", "true", { timeout: 20_000 });
    await expect(glyph.locator("use")).toHaveAttribute("href", "#i-circle-check");
    if (native) await expect(glyph).toHaveAttribute("data-native-motion", "checked-circle");
    else {
      await expect(glyph).not.toHaveAttribute("data-native-motion", /.+/);
      expect(
        await glyph.evaluate((el) =>
          el.getAnimations({ subtree: true }).some((a) => a.playState === "running")
        )
      ).toBe(true);
    }
    const [shot] = await sampleScreen(
      app,
      page,
      probe,
      [selector],
      12,
      info.outputPath("requirement-check.png"),
      { pixels: true }
    );
    shot.svg = await matchCheckGlyph(glyph, shot, "checked", info);
    expect(
      new Set(shot.frames.map((f) => f.hash)).size,
      "the checked criterion animates on screen"
    ).toBeGreaterThan(2);
    if (native)
      await expect(page.locator(selector).nth(1)).toHaveAttribute("data-native-motion", "checked-circle");
    shot.occluded = await sampleOccludedGlyph({ app, page, probe }, selector);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(glyph).not.toHaveAttribute("data-native-motion", /.+/);
    await expect(glyph.locator("use")).toHaveAttribute("href", "#i-circle-check");
    const [still] = await sampleScreen(app, page, probe, [selector], 5, undefined, {
      settle: true,
      pixels: true
    });
    expect(still.frames.every((f) => f.maxDelta === 0 && f.ink > 0)).toBe(true);
    shot.reduced = await matchCheckGlyph(glyph, still, "checked", info);
    return shot;
  } finally {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    if ((await toggle.getAttribute("aria-expanded")) === "true")
      await page.locator("[data-panel-collapse]").click();
  }
}
