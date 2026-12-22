import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import {
  createLinkPreviewService,
  LinkPreviewRefused,
  readHead
} from "../dist/src/dashboard/link-preview-service.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

test("the head gives the page title and declared icons, sharpest first", () => {
  const head = readHead(
    `<html><head><title> Old &amp; plain </title>
     <meta property="og:title" content="Modern Web Guidance">
     <link rel="icon" href="/favicon-16.png" sizes="16x16">
     <link rel="icon" type="image/svg+xml" href="/mark.svg">
     </head><body><title>not this</title></body></html>`
  );
  assert.deepEqual(head, { title: "Modern Web Guidance", icons: ["/mark.svg", "/favicon-16.png"] });
  assert.deepEqual(readHead("<title>A &#x4e2d; B</title>"), { title: "A 中 B", icons: [] });
});

test("only public http(s) addresses are read", async () => {
  const root = await mkdtemp(join(tmpdir(), "link-preview-"));
  try {
    const service = createLinkPreviewService({ cacheRoot: root });
    for (const address of [
      "http://localhost:8080/",
      "http://127.0.0.1/",
      "http://10.0.0.8/admin",
      "http://192.168.1.1/",
      "http://[::1]/",
      "ftp://example.com/file",
      "https://user:secret@example.com/",
      "not a url"
    ])
      await assert.rejects(service.preview(address), LinkPreviewRefused, address);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a page is read once: its title and icon are kept on disk for later reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "link-preview-"));
  let pageReads = 0;
  const server = createServer((request, response) => {
    if (request.url === "/moved") {
      response.writeHead(302, { location: "/guide" });
      response.end();
      return;
    }
    if (request.url === "/guide") {
      pageReads += 1;
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end('<head><title>指南</title><link rel="icon" href="/icon.png"></head><body></body>');
      return;
    }
    if (request.url === "/icon.png") {
      response.writeHead(200, { "content-type": "image/png" });
      response.end(PNG);
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await listenOnFixtureHttpPort(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const service = createLinkPreviewService({ cacheRoot: root, localAllowed: true });
    const [first, again] = await Promise.all([
      service.preview(`${base}/moved#part`),
      service.preview(`${base}/moved`)
    ]);
    assert.equal(first.title, "指南");
    assert.equal(first.icon, `data:image/png;base64,${PNG.toString("base64")}`);
    assert.deepEqual(again, first);
    assert.equal(pageReads, 1);
    assert.equal((await readdir(root)).length, 1);

    // A fresh service over the same cache reads the file, not the site.
    const restarted = createLinkPreviewService({ cacheRoot: root, localAllowed: true });
    assert.deepEqual(await restarted.preview(`${base}/moved`), first);
    assert.equal(pageReads, 1);

    // A site that does not answer keeps its address and no icon.
    const missing = await service.preview(`${base}/missing`);
    assert.deepEqual(missing, { url: `${base}/missing`, title: "", icon: "" });
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a generic binary favicon must contain an ICO directory and image data", async () => {
  const root = await mkdtemp(join(tmpdir(), "link-ico-"));
  const header = Buffer.from("00000100010001010000010020000000000016000000", "hex");
  header.writeUInt32LE(PNG.length, 14);
  const ico = Buffer.concat([header, PNG]);
  const server = createServer((request, response) => {
    if (request.url === "/") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<title>Site</title>");
      return;
    }
    if (request.url === "/invalid") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end('<link rel="icon" href="/broken.ico">');
      return;
    }
    response.writeHead(200, { "content-type": "application/octet-stream; charset=utf-8" });
    response.end(request.url === "/broken.ico" ? header : ico);
  });
  await listenOnFixtureHttpPort(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const service = createLinkPreviewService({ cacheRoot: root, localAllowed: true });
    const expected = "data:image/x-icon;base64," + ico.toString("base64");
    assert.equal((await service.preview(base)).icon, expected);
    assert.equal((await service.preview(base + "/invalid")).icon, expected);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

async function previewSite(t, respond) {
  const cacheRoot = await mkdtemp(join(tmpdir(), "link-icons-"));
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    respond(request.url, response);
  });
  t.after(async () => {
    await new Promise((done) => server.close(done));
    await rm(cacheRoot, { recursive: true, force: true });
  });
  await listenOnFixtureHttpPort(server);
  const base = `http://127.0.0.1:${server.address().port}/`;
  const service = () => createLinkPreviewService({ cacheRoot, localAllowed: true });
  return { base, requests, service, cacheRoot };
}

// A multi-resolution Windows icon, with a 32-bit DIB and mask for each square.
function iconFile(sizes) {
  const directory = Buffer.alloc(6 + sizes.length * 16);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(sizes.length, 4);
  let offset = directory.length;
  const frames = sizes.map((size, index) => {
    const image = Buffer.alloc(40 + size * (size * 4 + Math.ceil(size / 32) * 4));
    image.writeUInt32LE(40, 0);
    image.writeUInt32LE(size, 4);
    image.writeUInt32LE(2 * size, 8);
    image.writeUInt16LE(1, 12);
    image.writeUInt16LE(32, 14);
    const entry = 6 + 16 * index;
    directory[entry] = directory[entry + 1] = size;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(image.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += image.length;
    return image;
  });
  return Buffer.concat([directory, ...frames]);
}

test("a compressed multi-size ICO over 64 KiB keeps just the 32px frame on disk", async (t) => {
  const ico = iconFile([128, 64, 48, 32, 16]);
  const { base, service, requests, cacheRoot } = await previewSite(t, (path, res) => {
    if (path === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end('<title>Docs</title><link rel="icon" href="/images/site.ico">');
    }
    res.writeHead(200, { "content-type": "image/vnd.microsoft.icon", "content-encoding": "gzip" });
    res.end(gzipSync(ico));
  });
  const first = await service().preview(base);
  assert.equal(first.title, "Docs");
  assert.deepEqual(Buffer.from(first.icon.split(",")[1] ?? "", "base64"), iconFile([32]));
  const cached = JSON.parse(await readFile(join(cacheRoot, (await readdir(cacheRoot))[0]), "utf8"));
  assert.equal(cached.icon, first.icon);
  assert.deepEqual(await service().preview(base), first);
  assert.deepEqual(requests, ["/", "/images/site.ico"]);
});

test("a broken, oversize or repeated icon falls through to the next ranked declaration", async (t) => {
  const { base, service, requests } = await previewSite(t, (path, res) => {
    if (path === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(`<link rel="apple-touch-icon" href="/touch.png">
        <link rel="icon" href="/good.png">
        <link rel="icon" sizes="32x32" href="/too-big.png">
        <link rel="icon" href="/broken.svg">
        <link rel="icon" href="broken.svg#again">
        <link rel="icon" href="file:///local.svg">
        <link rel="icon" sizes="48x48" href="/bad.ico">`);
    }
    if (path === "/broken.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      return res.end("<html>broken</html>");
    }
    if (path === "/bad.ico") {
      const broken = iconFile([32]);
      broken.writeUInt32LE(0xffffffff, 18);
      res.writeHead(200, { "content-type": "image/x-icon" });
      return res.end(broken);
    }
    res.writeHead(200, { "content-type": "image/png" });
    res.end(path === "/too-big.png" ? Buffer.concat([PNG, Buffer.alloc(512 * 1024)]) : PNG);
  });
  assert.equal((await service().preview(base)).icon, `data:image/png;base64,${PNG.toString("base64")}`);
  assert.deepEqual(requests, ["/", "/broken.svg", "/too-big.png", "/bad.ico", "/good.png"]);
});

test("an old empty icon retries at once and subsequent misses back off independently of the title", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let title = "Guide";
  let available = false;
  const { base, service, requests, cacheRoot } = await previewSite(t, (path, res) => {
    if (path === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(`<title>${title}</title>`);
    }
    res.writeHead(available ? 200 : 404, { "content-type": "image/png" });
    res.end(available ? PNG : "");
  });
  const preview = await service().preview(base);
  const path = join(cacheRoot, (await readdir(cacheRoot))[0]);
  await writeFile(path, JSON.stringify({ ...preview, fetchedAt: Date.now() }));
  title = "";
  const restarted = service();
  assert.deepEqual(await restarted.preview(base), preview);
  assert.deepEqual(requests, ["/", "/favicon.ico", "/", "/favicon.ico"]);
  available = true;
  assert.deepEqual(await service().preview(base), preview);
  assert.equal(requests.length, 4);
  t.mock.timers.tick(5 * 60 * 1000);
  const repaired = await restarted.preview(base);
  assert.equal(repaired.title, "Guide");
  assert.equal(repaired.icon, `data:image/png;base64,${PNG.toString("base64")}`);
  assert.deepEqual(await service().preview(base), repaired);
  assert.equal(requests.length, 6);
  t.mock.timers.tick(7 * 24 * 60 * 60 * 1000 - 5 * 60 * 1000);
  title = "Revised guide";
  assert.deepEqual(await service().preview(base), { ...repaired, title });
  assert.deepEqual(requests.slice(6), ["/"]);
});
