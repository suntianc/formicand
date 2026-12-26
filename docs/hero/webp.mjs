// Packs an animated WebP. A second browser page compares each frame with what the
// viewer already sees and encodes the 16-pixel blocks that differ; the container is
// written here. img2webp is not used: it skips small differences, and a slow fade
// is nothing but small differences, so every fade left a ghost behind.

/** Runs in the page. Returns undefined when the frame shows nothing new. */
async function encodeChanges({ png, quality, tolerance }) {
  const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
  const { width, height } = bitmap;
  const BLOCK = 16;
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(bitmap, 0, 0);
  const now = context.getImageData(0, 0, width, height);
  const first = !window.shown;
  window.shown ??= new Uint8ClampedArray(now.data.length);
  const changed = [];
  const kept = [];
  let [left, top, right, bottom] = [width, height, 0, 0];
  for (let y = 0; y < height; y += BLOCK)
    for (let x = 0; x < width; x += BLOCK) {
      const [endX, endY] = [Math.min(x + BLOCK, width), Math.min(y + BLOCK, height)];
      let differs = first;
      for (let row = y; row < endY && !differs; row++)
        for (let at = (row * width + x) * 4, end = (row * width + endX) * 4; at < end; at++)
          if (Math.abs(now.data[at] - window.shown[at]) > tolerance) {
            differs = true;
            break;
          }
      (differs ? changed : kept).push([x, y, endX, endY]);
      if (!differs) continue;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, endX);
      bottom = Math.max(bottom, endY);
    }
  if (!changed.length) return undefined;
  for (const [x, y, endX, endY] of changed)
    for (let row = y; row < endY; row++) {
      const from = (row * width + x) * 4;
      window.shown.set(now.data.subarray(from, (row * width + endX) * 4), from);
    }

  // Blocks that stay as they are remain transparent, and the picture below shows through.
  const mask = new OffscreenCanvas(right - left, bottom - top);
  const stencil = mask.getContext("2d");
  for (const [x, y, endX, endY] of changed) stencil.putImageData(now, -left, -top, x, y, endX - x, endY - y);

  // The colours are encoded apart, without transparency. There the kept blocks and the clear
  // corners get their average colour: left black, they would bleed into the blocks beside them.
  const fill = ([x, y, endX, endY], every) => {
    const sum = [0, 0, 0, 0];
    for (let row = y; row < endY; row++)
      for (let at = (row * width + x) * 4, end = (row * width + endX) * 4; at < end; at += 4)
        if (now.data[at + 3]) for (let k = 0; k < 4; k++) sum[k] += k === 3 ? 1 : now.data[at + k];
    const mean = sum.slice(0, 3).map((value) => value / (sum[3] || 1));
    for (let row = y; row < endY; row++)
      for (let at = (row * width + x) * 4, end = (row * width + endX) * 4; at < end; at += 4) {
        if (every || !now.data[at + 3]) for (let k = 0; k < 3; k++) now.data[at + k] = mean[k];
        now.data[at + 3] = 255;
      }
  };
  for (const block of changed) fill(block, false);
  for (const block of kept) fill(block, true);
  const colours = new OffscreenCanvas(right - left, bottom - top);
  colours.getContext("2d", { alpha: false }).putImageData(now, -left, -top);

  const encode = async (part) => {
    const bytes = new Uint8Array(
      await (await part.convertToBlob({ type: "image/webp", quality })).arrayBuffer()
    );
    let text = "";
    for (let at = 0; at < bytes.length; at += 32768)
      text += String.fromCharCode(...bytes.subarray(at, at + 32768));
    return btoa(text);
  };
  return {
    x: left,
    y: top,
    width: right - left,
    height: bottom - top,
    canvas: [width, height],
    colours: await encode(colours),
    mask: await encode(mask)
  };
}

const uint24 = (value) => Buffer.from([value & 255, (value >> 8) & 255, (value >> 16) & 255]);
function chunk(name, body) {
  const head = Buffer.alloc(8);
  head.write(name, "latin1");
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body, Buffer.alloc(body.length % 2)]);
}
/** One chunk of a still WebP, whole; empty when the picture has none. */
function part(still, name) {
  const webp = Buffer.from(still, "base64");
  for (let at = 12; at < webp.length;) {
    const size = webp.readUInt32LE(at + 4);
    const end = at + 8 + size + (size % 2);
    if (webp.toString("latin1", at, at + 4) === name) return webp.subarray(at, end);
    at = end;
  }
  return Buffer.alloc(0);
}

/** Collects frames in `page`, a blank page of the same browser. */
export function animation(page, quality) {
  const frames = [];
  let size;
  const add = async (png, time, tolerance) => {
    const changes = await page.evaluate(encodeChanges, { png, quality, tolerance });
    if (!changes) return false;
    size = changes.canvas;
    frames.push({ ...changes, time });
    return true;
  };
  let settled = true;
  let last;
  return {
    async frame(png, time) {
      // Differences up to the tolerance wait for the next frame, or for the first moment of rest.
      const still = png === last;
      last = png;
      if (still && settled) {
        frames.at(-1).time += time;
        return;
      }
      settled = still;
      if (!(await add(png, time, still ? 0 : 2))) frames.at(-1).time += time;
    },
    get length() {
      return frames.length;
    },
    file() {
      const [width, height] = size;
      const body = Buffer.concat([
        Buffer.from("WEBP"),
        chunk("VP8X", Buffer.concat([Buffer.from([0x12, 0, 0, 0]), uint24(width - 1), uint24(height - 1)])),
        chunk("ANIM", Buffer.alloc(6)),
        ...frames.map(({ x, y, width: wide, height: high, time, colours, mask }) =>
          chunk(
            "ANMF",
            Buffer.concat([
              ...[x / 2, y / 2, wide - 1, high - 1, time].map(uint24),
              Buffer.from([0]),
              part(mask, "ALPH"),
              part(colours, "VP8 ")
            ])
          )
        )
      ]);
      const head = Buffer.alloc(8);
      head.write("RIFF", "latin1");
      head.writeUInt32LE(body.length, 4);
      return Buffer.concat([head, body]);
    }
  };
}
