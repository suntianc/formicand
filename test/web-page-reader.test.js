import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";
import { createWebTools } from "../dist/src/kit/web/web-tools.js";
import { charsetOf, readableAddress, withoutTrailingLinks } from "../dist/src/kit/web/page-reader.js";

const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];
const ARTICLE = `<p>${"Formicand reads the main text of this article on this computer. ".repeat(12)}</p>`;

/** A local site and a local Firecrawl; pages are read from the site as if it were public. */
async function site(t, pages) {
  const saved = PROXY_KEYS.map((key) => [key, process.env[key]]);
  for (const key of PROXY_KEYS) delete process.env[key];
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const hits = [];
  const scrapes = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.url === "/firecrawl/v2/scrape") {
      const { url } = JSON.parse(raw);
      scrapes.push(url);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          success: true,
          data: {
            markdown: "# Rendered\n\nRendered by the service.",
            metadata: { title: "Rendered", statusCode: 200 }
          }
        })
      );
    }
    hits.push({ url: req.url, headers: req.headers });
    const page = pages[req.url];
    if (!page) {
      res.writeHead(404, { "content-type": "text/html" });
      return res.end("<h1>Not found</h1>");
    }
    const { status = 200, type = "text/html; charset=utf-8", body = "", headers = {} } = page(req);
    res.writeHead(status, { "content-type": type, ...headers });
    res.end(body);
  });
  const port = await listenOnFixtureHttpPort(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    hits,
    scrapes,
    tools: (options = {}) =>
      createWebTools({
        services: [{ id: "firecrawl", endpoint: `${base}/firecrawl` }],
        allowPrivateAddresses: true,
        ...options
      })
  };
}

test("an article is read on this computer as Markdown, with a browser's headers", async (t) => {
  const fixture = await site(t, {
    "/article": () => ({
      body: `<!doctype html><html><head><title>Local article</title></head><body>
        <nav><a href="/">Home</a> <a href="/about">About</a></nav>
        <article><h1>Local article</h1>${ARTICLE}
          <img src="/loading.gif" data-src="https://cdn.example.org/real.jpg" alt="figure">
        </article>
        <footer>Copyright footer</footer></body></html>`
    })
  });
  const page = await fixture
    .tools()
    .get("visit")
    .execute({ url: `${fixture.base}/article` });
  assert.equal(page.details.reader, "local");
  assert.equal(page.details.title, "Local article");
  assert.equal(page.details.status, 200);
  assert.match(
    page.text,
    /^Title: Local article\nURL: http:\/\/127\.0\.0\.1:\d+\/article\nRead by: this computer\n\n/
  );
  assert.match(page.text, /Formicand reads the main text/);
  assert.match(
    page.text,
    /https:\/\/cdn\.example\.org\/real\.jpg/,
    "a lazily loaded image keeps its real address"
  );
  assert.doesNotMatch(page.text, /<article>|<p>/);
  const headers = fixture.hits[0].headers;
  assert.match(headers.accept, /^text\/markdown/);
  assert.match(headers["user-agent"], /Chrome\//);
  assert.match(headers["accept-language"], /zh-CN/);
  assert.equal(fixture.scrapes.length, 0, "no service is asked for a page read here");

  // Read again within minutes: answered from memory.
  await fixture
    .tools()
    .get("visit")
    .execute({ url: `${fixture.base}/article` });
  const tools = fixture.tools();
  await tools.get("visit").execute({ url: `${fixture.base}/article` });
  await tools.get("visit").execute({ url: `${fixture.base}/article` });
  assert.equal(fixture.hits.length, 3);
});

test("a site that answers in Markdown is returned as it is, title from its front matter", async (t) => {
  const fixture = await site(t, {
    "/md": () => ({
      type: "text/markdown; charset=utf-8",
      body: `---\ntitle: "Markdown page"\n---\n\n# Heading\n\n${"Plain markdown body. ".repeat(20)}`
    })
  });
  const page = await fixture
    .tools()
    .get("visit")
    .execute({ url: `${fixture.base}/md` });
  assert.equal(page.details.title, "Markdown page");
  assert.equal(page.details.contentType, "text/markdown");
  assert.match(page.text, /# Heading\n\nPlain markdown body/);
});

test("a GBK page declared in its meta tag is decoded, and redirects are followed", async (t) => {
  const gbk = Buffer.from("d6d0cec4d5fdcec4a3bacbb3c0fbb6c1c8a1b1beb5d8cdf8d2b3a1a3".repeat(20), "hex");
  const fixture = await site(t, {
    "/old": () => ({ status: 301, headers: { location: "/gbk" } }),
    "/gbk": () => ({
      type: "text/html",
      body: Buffer.concat([
        Buffer.from('<html><head><meta charset="gb2312"><title>GBK</title></head><body><article><p>'),
        gbk,
        Buffer.from("</p></article></body></html>")
      ])
    })
  });
  const page = await fixture
    .tools()
    .get("visit")
    .execute({ url: `${fixture.base}/old` });
  assert.match(page.text, /中文正文：顺利读取本地网页。/);
  assert.equal(page.details.url, `${fixture.base}/gbk`);
});

test("the site's 404 is the answer; a short scripted page and a PDF go to a service", async (t) => {
  const fixture = await site(t, {
    "/app": () => ({
      body: '<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>'
    }),
    "/paper.pdf": () => ({ type: "application/pdf", body: "%PDF-1.7" }),
    "/gone": () => ({ status: 410, body: "gone" }),
    "/blocked": () => ({ status: 403, body: "forbidden" })
  });
  const tools = fixture.tools();
  await assert.rejects(tools.get("visit").execute({ url: `${fixture.base}/missing` }), /HTTP 404/);
  await assert.rejects(tools.get("visit").execute({ url: `${fixture.base}/gone` }), /HTTP 410/);
  assert.equal(fixture.scrapes.length, 0, "a page the site says is gone costs no service request");
  for (const path of ["/app", "/paper.pdf", "/blocked"]) {
    const page = await tools.get("visit").execute({ url: `${fixture.base}${path}` });
    assert.equal(page.details.reader, "firecrawl", path);
    assert.match(page.text, /Rendered by the service/);
  }
  assert.equal(fixture.scrapes.length, 3);
  // With no service left to ask, the short page read here is still returned, with a note.
  const alone = createWebTools({
    services: [{ id: "firecrawl", endpoint: "http://127.0.0.1:9/firecrawl" }],
    allowPrivateAddresses: true
  });
  const short = await alone.get("visit").execute({ url: `${fixture.base}/app` });
  assert.equal(short.details.reader, "local");
  assert.match(short.text, /Note: 本机读到的正文很短/);
  assert.match(short.text, /Note: Firecrawl 网络连接失败/);
});

test("without the test switch, a private address is refused before anything is fetched", async (t) => {
  const fixture = await site(t, { "/article": () => ({ body: ARTICLE }) });
  await assert.rejects(
    fixture
      .tools({ allowPrivateAddresses: false })
      .get("visit")
      .execute({ url: `${fixture.base}/article` }),
    /private-network/
  );
  assert.equal(fixture.hits.length, 0);
});

test("link lists after the article go, the article's own links stay", () => {
  const article = "Body with [one link](https://example.org/a) in a sentence that carries real text. "
    .repeat(4)
    .trim();
  const related =
    "- [Related one](https://example.org/1)\n- [Related two](https://example.org/2)\n- [Related three](https://example.org/3)";
  const footer = "[About](https://example.org/about) | [Contact](https://example.org/contact)";
  assert.equal(withoutTrailingLinks([article, related, footer].join("\n\n")), article);
  assert.equal(withoutTrailingLinks(related), related, "a page of only links is kept");
  assert.equal(withoutTrailingLinks(`${article}\n\nClosing words.`), `${article}\n\nClosing words.`);
});

test("charset: header first, then a byte order mark, then the meta tag", () => {
  const meta = Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=gbk">');
  assert.equal(charsetOf("text/html; charset=big5", meta, true), "big5");
  assert.equal(charsetOf("text/html", meta, true), "gbk");
  assert.equal(charsetOf("text/html; charset=nonsense", meta, true), "gbk");
  assert.equal(charsetOf(null, Buffer.from([0xef, 0xbb, 0xbf, 0x41]), true), "utf-8");
  assert.equal(charsetOf("text/plain", meta, false), "utf-8");
});

test("GitHub file pages are read as raw text", () => {
  assert.equal(
    readableAddress("https://github.com/nodejs/node/blob/main/README.md#usage"),
    "https://raw.githubusercontent.com/nodejs/node/main/README.md"
  );
  assert.equal(readableAddress("https://github.com/nodejs/node"), "https://github.com/nodejs/node");
});
